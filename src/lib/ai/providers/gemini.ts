import { ApiError, GoogleGenAI, type Content } from '@google/genai'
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

/**
 * Gemini expects alternating `user` / `model` content turns starting with
 * `user`. Merge consecutive same-role turns, drop any leading assistant
 * greeting so the transcript begins with the customer, and map roles to
 * Gemini's shape.
 */
function normalizeForGemini(messages: ChatMessage[]): Content[] {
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

function extractGeminiErrorDetail(err: ApiError): string {
  const msg = err.message?.trim() ?? ''
  if (!msg) return ''
  try {
    const parsed = JSON.parse(msg) as { error?: { message?: string } }
    if (typeof parsed?.error?.message === 'string' && parsed.error.message.trim()) {
      return parsed.error.message.trim()
    }
  } catch {
    // Plain-text error message.
  }
  return msg
}

function mapGeminiError(err: unknown): AiError {
  if (err instanceof AiError) return err

  if (
    (err instanceof DOMException &&
      (err.name === 'TimeoutError' || err.name === 'AbortError')) ||
    (err instanceof Error &&
      (err.name === 'TimeoutError' || err.name === 'AbortError'))
  ) {
    return new AiError(t('ai.timeout'), {
      code: 'timeout',
      status: 504,
    })
  }

  if (err instanceof ApiError) {
    const status = err.status
    const detail = extractGeminiErrorDetail(err)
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

  return toNetworkError(err)
}

/**
 * Call Google Gemini using the official `@google/genai` SDK with the
 * account's own API key. Returns raw assistant text + normalized token
 * usage (handoff parsing happens in `generateReply`).
 */
export async function generateGemini(args: ProviderArgs): Promise<ProviderResult> {
  const { apiKey, model, systemPrompt, messages, timeoutMs } = args
  const ai = new GoogleGenAI({ apiKey })

  let response
  try {
    response = await ai.models.generateContent({
      model,
      contents: normalizeForGemini(messages),
      config: {
        systemInstruction: systemPrompt,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        abortSignal: AbortSignal.timeout(timeoutMs),
      },
    })
  } catch (err) {
    throw mapGeminiError(err)
  }

  const text = response?.text?.trim()
  if (!text) {
    throw new AiError(t('ai.emptyResponse', { provider: PROVIDER_NAME }), {
      code: 'empty_response',
    })
  }

  const usage = normalizeUsage({
    prompt: response.usageMetadata?.promptTokenCount,
    completion: response.usageMetadata?.candidatesTokenCount,
    total: response.usageMetadata?.totalTokenCount,
  })

  return { text, usage }
}
