import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateReply } from '../generate'
import { AiError, type AiConfig } from '../types'

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'gemini',
    model: 'gemini-3.5-flash-lite',
    apiKey: 'AQ.test-key',
    baseUrl: null,
    systemPrompt: null,
    isActive: true,
    autoReplyEnabled: false,
    autoReplyMaxPerConversation: 3,
    handoffAgentId: null,
    embeddingsApiKey: null,
    ...overrides,
  }
}

function okResponse(json: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => json,
  } as unknown as Response
}

function errResponse(status: number, json: unknown): Response {
  return {
    ok: false,
    status,
    json: async () => json,
  } as unknown as Response
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('generateReply — Google Gemini', () => {
  it('calls the v1beta generateContent endpoint with x-goog-api-key and normalizes text + usage', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        candidates: [
          {
            content: {
              parts: [{ text: 'Bonjour, comment puis-je vous aider ?' }],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 25,
          candidatesTokenCount: 10,
          totalTokenCount: 35,
        },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await generateReply({
      config: config({ model: 'gemini-3.5-flash-lite' }),
      systemPrompt: 'sys prompt',
      messages: [
        { role: 'assistant', content: 'Leading greeting to drop' },
        { role: 'user', content: 'Bonjour' },
        { role: 'user', content: 'Je veux un rendez-vous' },
        { role: 'assistant', content: 'Bien sûr' },
        { role: 'user', content: 'Demain matin ?' },
      ],
    })

    expect(res).toEqual({
      text: 'Bonjour, comment puis-je vous aider ?',
      handoff: false,
      usage: { promptTokens: 25, completionTokens: 10, totalTokens: 35 },
    })

    const [url, opts] = fetchMock.mock.calls[0]
    expect(url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
    )
    expect(opts.headers['x-goog-api-key']).toBe('AQ.test-key')
    expect(opts.signal).toBeInstanceOf(AbortSignal)

    const body = JSON.parse(opts.body)
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'sys prompt' }] })
    expect(body.generationConfig).toEqual({ maxOutputTokens: 1024 })
    expect(body.contents).toEqual([
      { role: 'user', parts: [{ text: 'Bonjour\n\nJe veux un rendez-vous' }] },
      { role: 'model', parts: [{ text: 'Bien sûr' }] },
      { role: 'user', parts: [{ text: 'Demain matin ?' }] },
    ])
  })

  it('strips a leading models/ prefix from the model name', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      okResponse({
        candidates: [{ content: { parts: [{ text: 'OK' }] } }],
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    await generateReply({
      config: config({ model: 'models/gemini-3.5-flash-lite' }),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'ping' }],
    })

    expect(fetchMock.mock.calls[0][0]).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent',
    )
  })

  it('detects and strips the handoff sentinel', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        okResponse({
          candidates: [{ content: { parts: [{ text: '[[HANDOFF]]' }] } }],
        }),
      ),
    )

    const res = await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Parler à un humain' }],
    })

    expect(res).toEqual({ text: '', handoff: true, usage: null })
  })

  it('throws empty_response when text is missing or blank', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        okResponse({ candidates: [{ content: { parts: [{ text: '   ' }] } }] }),
      ),
    )

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    ).rejects.toMatchObject({ code: 'empty_response' })
  })

  it('maps invalid API key errors (400 API_KEY_INVALID and 401/403) to invalid_key', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        errResponse(400, {
          error: { message: 'API key not valid. Please pass a valid API key.' },
        }),
      )
      .mockResolvedValueOnce(
        errResponse(401, {
          error: { message: '' },
        }),
      )
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    ).rejects.toMatchObject({ code: 'invalid_key', status: 401 })

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    ).rejects.toMatchObject({ code: 'invalid_key', status: 401 })
  })

  it('maps 429 to rate_limited', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        errResponse(429, { error: { message: 'Quota exceeded' } }),
      ),
    )

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    ).rejects.toMatchObject({ code: 'rate_limited', status: 502 })
  })

  it('maps timeout/abort errors to timeout', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new DOMException('Timed out', 'TimeoutError')),
    )

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    ).rejects.toMatchObject({ code: 'timeout', status: 504 })
  })

  it('maps generic network errors to AiError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(new TypeError('fetch failed')),
    )

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    ).rejects.toBeInstanceOf(AiError)
  })
})
