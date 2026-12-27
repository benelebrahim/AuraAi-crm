import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  generateContent: vi.fn(),
  ctorOptions: [] as { apiKey?: string }[],
}))

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>()
  return {
    ...actual,
    GoogleGenAI: class MockGoogleGenAI {
      models = {
        generateContent: h.generateContent,
      }
      constructor(opts: { apiKey?: string }) {
        h.ctorOptions.push(opts)
      }
    },
  }
})

import { ApiError } from '@google/genai'
import { generateReply } from '../generate'
import { AiError, type AiConfig } from '../types'

function config(overrides: Partial<AiConfig> = {}): AiConfig {
  return {
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    apiKey: 'AIza-test-key',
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

beforeEach(() => {
  h.generateContent.mockReset()
  h.ctorOptions = []
})

describe('generateReply — Google Gemini', () => {
  it('calls @google/genai and normalizes text + usage', async () => {
    h.generateContent.mockResolvedValue({
      text: 'Bonjour, comment puis-je vous aider ?',
      usageMetadata: {
        promptTokenCount: 25,
        candidatesTokenCount: 10,
        totalTokenCount: 35,
      },
    })

    const res = await generateReply({
      config: config({ model: 'gemini-2.0-flash' }),
      systemPrompt: 'sys prompt',
      messages: [
        { role: 'assistant', content: 'Leading greeting to drop' },
        { role: 'user', content: 'Bonjour' },
        { role: 'user', content: 'Je veux un rendez-vous' },
        { role: 'assistant', content: 'Bien sûr' },
        { role: 'user', content: 'Demain matin ?' },
      ],
    })

    expect(h.ctorOptions).toEqual([{ apiKey: 'AIza-test-key' }])
    expect(res).toEqual({
      text: 'Bonjour, comment puis-je vous aider ?',
      handoff: false,
      usage: { promptTokens: 25, completionTokens: 10, totalTokens: 35 },
    })

    const call = h.generateContent.mock.calls[0][0]
    expect(call.model).toBe('gemini-2.0-flash')
    expect(call.config.systemInstruction).toBe('sys prompt')
    expect(call.config.maxOutputTokens).toBe(1024)
    expect(call.config.abortSignal).toBeInstanceOf(AbortSignal)
    expect(call.contents).toEqual([
      { role: 'user', parts: [{ text: 'Bonjour\n\nJe veux un rendez-vous' }] },
      { role: 'model', parts: [{ text: 'Bien sûr' }] },
      { role: 'user', parts: [{ text: 'Demain matin ?' }] },
    ])
  })

  it('detects and strips the handoff sentinel', async () => {
    h.generateContent.mockResolvedValue({ text: '[[HANDOFF]]' })

    const res = await generateReply({
      config: config(),
      systemPrompt: 'sys',
      messages: [{ role: 'user', content: 'Parler à un humain' }],
    })

    expect(res).toEqual({ text: '', handoff: true, usage: null })
  })

  it('throws empty_response when text is missing or blank', async () => {
    h.generateContent.mockResolvedValue({ text: '   ' })

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    ).rejects.toMatchObject({ code: 'empty_response' })
  })

  it('maps invalid API key errors (400 API_KEY_INVALID and 401/403) to invalid_key', async () => {
    h.generateContent.mockRejectedValueOnce(
      new ApiError({
        status: 400,
        message: JSON.stringify({ error: { message: 'API key not valid. Please pass a valid API key.' } }),
      }),
    )

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    ).rejects.toMatchObject({ code: 'invalid_key', status: 401 })

    h.generateContent.mockRejectedValueOnce(
      new ApiError({ status: 403, message: 'Forbidden' }),
    )

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    ).rejects.toMatchObject({ code: 'invalid_key', status: 401 })
  })

  it('maps 429 to rate_limited', async () => {
    h.generateContent.mockRejectedValue(
      new ApiError({ status: 429, message: 'Quota exceeded' }),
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
    h.generateContent.mockRejectedValue(new DOMException('Timed out', 'TimeoutError'))

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    ).rejects.toMatchObject({ code: 'timeout', status: 504 })
  })

  it('maps generic network errors to AiError', async () => {
    h.generateContent.mockRejectedValue(new TypeError('fetch failed'))

    await expect(
      generateReply({
        config: config(),
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'ping' }],
      }),
    ).rejects.toBeInstanceOf(AiError)
  })
})
