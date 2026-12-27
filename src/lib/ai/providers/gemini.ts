import { AiError, type ChatMessage, type ProviderResult } from '../types'
import { MAX_OUTPUT_TOKENS } from '../defaults'
import {
  mergeConsecutive,
  normalizeUsage,
  toNetworkError,
  type ProviderArgs,
} from './shared'
import { getT } from '@/lib/i18n/translate'

const t = getT('LibErrors')

const PROVIDER_NAME = 'Google Gemini'
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models'

interface GeminiContent {
  role: 'user' | 'model'
  parts: { text: string }[]
}

interface GeminiResponse {
  candidates?: {
    content?: {
      parts?: { text?: string }[]
    }
  }[]
  usageMetadata?: {
    promptTokenCount?: number
    candidatesTokenCount?: number
    totalTokenCount?: number
  }
}

/**
 * Gemini expects alternating `user` / `model` content turns starting with
 * `user`. Merge consecutive same-role turns, drop any leading assistant
 * greeting so the transcript begins with the customer, and map roles to
 * Gemini's shape.
 */
function normalizeForGemini(messages: ChatMessage[]): GeminiContent[] {
  const merged = mergeConsecutive(messages)
  while (merged.length > 0 && merged[0].role === 'assistant') {
    merged.shift()
  }
  if (merged.length === 0) {
    return [
      {
        role: 'user',
        parts: [{ text: '(The customer has not sent a message yet.)' }],
      },
    ]
  }
  return merged.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }))
}

async function geminiHttpError(res: Response): Promise<AiError> {
  let detail = ''
  try {
    const body = (await res.json()) as { error?: { message?: string } | string }
    detail =
      typeof body?.error === 'string'
        ? body.error
        : (body?.error?.message ?? '')
  } catch {
    // Non-JSON error body — fall back to status line.
  }

  const { status } = res
  const isInvalidKey =
    status === 401 ||
    status === 403 ||
    (status === 400 && /API_KEY_INVALID|API key not valid/i.test(detail))

  const code = isInvalidKey
    ? 'invalid_key'
    : status === 429
      ? 'rate_limited'
      : 'provider_error'
  const base =
    code === 'invalid_key'
      ? t('ai.invalidKey', { provider: PROVIDER_NAME })
      : code === 'rate_limited'
        ? t('ai.rateLimited', { provider: PROVIDER_NAME })
        : t('ai.apiError', { provider: PROVIDER_NAME, status: String(status) })

  return new AiError(detail ? `${base}: ${detail}` : base, {
    code,
    status: code === 'invalid_key' ? 401 : 502,
  })
}

/**
 * Call the Gemini Developer API (`v1beta/models/{model}:generateContent`)
 * directly via `fetch` with the `x-goog-api-key` header. Avoids SDK
 * runtime quirks with `AQ.` authorization keys on serverless platforms
 * and matches the OpenAI/Anthropic provider adapters in this directory.
 */
export async function generateGemini(args: ProviderArgs): Promise<ProviderResult> {
  const { apiKey, model, systemPrompt, messages, timeoutMs } = args
  const cleanModel = model.trim().replace(/^models\//, '')
  const url = `${GEMINI_BASE_URL}/${encodeURIComponent(cleanModel)}:generateContent`

  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'x-goog-api-key': apiKey.trim(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: systemPrompt }],
        },
        contents: normalizeForGemini(messages),
        generationConfig: {
          maxOutputTokens: MAX_OUTPUT_TOKENS,
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) {
    if (
      (err instanceof DOMException &&
        (err.name === 'TimeoutError' || err.name === 'AbortError')) ||
      (err instanceof Error &&
        (err.name === 'TimeoutError' || err.name === 'AbortError'))
    ) {
      throw new AiError(t('ai.timeout'), {
        code: 'timeout',
        status: 504,
      })
    }
    throw toNetworkError(err)
  }

  if (!res.ok) {
    throw await geminiHttpError(res)
  }

  const data = (await res.json().catch(() => null)) as GeminiResponse | null
  const text = data?.candidates?.[0]?.content?.parts
    ?.map((p) => (typeof p.text === 'string' ? p.text : ''))
    .join('')
    .trim()

  if (!text) {
    throw new AiError(t('ai.emptyResponse', { provider: PROVIDER_NAME }), {
      code: 'empty_response',
    })
  }

  const usage = normalizeUsage({
    prompt: data?.usageMetadata?.promptTokenCount,
    completion: data?.usageMetadata?.candidatesTokenCount,
    total: data?.usageMetadata?.totalTokenCount,
  })

  return { text, usage }
}
