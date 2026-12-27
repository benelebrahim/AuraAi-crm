import {
  AiError,
  type AiConfig,
  type AiUsage,
  type BookingInfo,
  type ChatMessage,
  type GenerateResult,
} from './types'
import {
  BOOKING_SENTINEL_PREFIX,
  HANDOFF_SENTINEL,
  aiRequestTimeoutMs,
} from './defaults'
import { generateOpenAi } from './providers/openai'
import { generateOpenAiCompatible } from './providers/openai-compatible'
import { generateAnthropic } from './providers/anthropic'
import { generateGemini } from './providers/gemini'

export interface GenerateArgs {
  config: AiConfig
  /** Fully-built system prompt (see `buildSystemPrompt`). */
  systemPrompt: string
  /** Recent conversation turns, oldest first. */
  messages: ChatMessage[]
}

/**
 * Generate the next reply from the account's configured provider.
 * Dispatches to the right adapter, then parses the handoff sentinel out
 * of the raw text. Throws `AiError` on any provider/network failure.
 */
export async function generateReply(args: GenerateArgs): Promise<GenerateResult> {
  const { config, systemPrompt, messages } = args
  const timeoutMs = aiRequestTimeoutMs()
  const providerArgs = {
    apiKey: config.apiKey,
    model: config.model,
    systemPrompt,
    messages,
    timeoutMs,
    baseUrl: config.baseUrl,
  }

  let result: { text: string; usage: AiUsage | null }
  switch (config.provider) {
    case 'openai':
      result = await generateOpenAi(providerArgs)
      break
    case 'openai_compatible':
      result = await generateOpenAiCompatible(providerArgs)
      break
    case 'anthropic':
      result = await generateAnthropic(providerArgs)
      break
    case 'gemini':
      result = await generateGemini(providerArgs)
      break
    default:
      throw new AiError(`Unsupported AI provider: ${config.provider}`, {
        code: 'unsupported_provider',
        status: 400,
      })
  }

  return parseGeneration(result.text, result.usage)
}

const BOOKING_TAG_RE = /\[\[BOOKING:([\s\S]*?)\]\]/g

function extractBooking(raw: string): {
  cleaned: string
  booking: BookingInfo | null
} {
  if (!raw.includes(BOOKING_SENTINEL_PREFIX)) {
    return { cleaned: raw, booking: null }
  }

  let booking: BookingInfo | null = null
  const cleaned = raw.replace(BOOKING_TAG_RE, (_match, inner: string) => {
    if (!booking) {
      try {
        const parsed = JSON.parse(inner.trim()) as Partial<BookingInfo>
        if (parsed && typeof parsed === 'object') {
          const patient =
            typeof parsed.patient === 'string' && parsed.patient.trim()
              ? parsed.patient.trim()
              : 'Patient'
          const service =
            typeof parsed.service === 'string' && parsed.service.trim()
              ? parsed.service.trim()
              : 'Consultation'
          const date =
            typeof parsed.date === 'string' ? parsed.date.trim() : ''
          const time =
            typeof parsed.time === 'string' ? parsed.time.trim() : ''
          const notes =
            typeof parsed.notes === 'string' && parsed.notes.trim()
              ? parsed.notes.trim()
              : undefined
          if (date || time) {
            booking = { patient, service, date, time, notes }
          }
        }
      } catch {
        // Malformed booking JSON — strip tag so it never reaches the patient.
      }
    }
    return ''
  })

  return { cleaned, booking }
}

/**
 * Split the raw model output into `{ text, handoff, usage, booking }`.
 * Sentinels can appear alone or trailing a reply; either way they are
 * stripped from the customer-facing text. `usage` is passed straight
 * through (null when the provider didn't report it).
 */
export function parseGeneration(
  raw: string,
  usage: AiUsage | null = null,
): GenerateResult {
  const handoff = raw.includes(HANDOFF_SENTINEL)
  const withoutHandoff = raw.split(HANDOFF_SENTINEL).join('')
  const { cleaned, booking } = extractBooking(withoutHandoff)
  const text = cleaned.trim()
  return booking ? { text, handoff, usage, booking } : { text, handoff, usage }
}
