import { describe, expect, test } from 'bun:test'
import type { SDKMessage } from '@proma/shared'
import { extractClaudePresentationSDKFooters } from './presentation-sdk-footer'

function user(text: string, sessionId = 'session-1'): SDKMessage {
  return {
    type: 'user',
    message: { content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
    session_id: sessionId,
  }
}

function assistant(
  uuid: string | undefined,
  options: { parentToolUseId?: string | null; sessionId?: string } = {},
): SDKMessage {
  return {
    type: 'assistant',
    uuid,
    message: {
      content: [{ type: 'text', text: uuid ?? 'missing uuid' }],
      model: 'claude-sonnet-4-5',
    },
    parent_tool_use_id: options.parentToolUseId ?? null,
    session_id: options.sessionId ?? 'session-1',
  }
}

function result(
  overrides: Record<string, unknown> = {},
  sessionId = 'session-1',
): SDKMessage {
  return {
    type: 'result',
    subtype: 'success',
    session_id: sessionId,
    usage: {
      input_tokens: 10,
      output_tokens: 4,
      cache_read_input_tokens: 2,
      cache_creation_input_tokens: 1,
    },
    _durationMs: 1_250,
    ...overrides,
  } as unknown as SDKMessage
}

describe('extractClaudePresentationSDKFooters', () => {
  test('indexes complete turns by their last mainline assistant UUID', () => {
    const history = [
      user('first'),
      assistant('main-1'),
      assistant('sidechain-1', { parentToolUseId: 'task-1' }),
      result({
        total_cost_usd: 0.0125,
        modelUsage: {
          'claude-sonnet-4-5': {
            inputTokens: 10,
            outputTokens: 4,
            cacheReadInputTokens: 2,
            cacheCreationInputTokens: 1,
            webSearchRequests: 0,
            costUSD: 0.0125,
            contextWindow: 200_000,
            maxOutputTokens: 64_000,
          },
          'claude-haiku-4-5': { contextWindow: 150_000 },
        },
      }),
      user('second'),
      assistant('main-2a'),
      assistant('main-2b'),
      result({
        usage: { input_tokens: 3, output_tokens: 2 },
        _durationMs: 500,
      }),
    ]

    const index = extractClaudePresentationSDKFooters(history)

    expect(index.status).toBe('ready')
    expect(Object.keys(index.byAssistantEventId)).toEqual(['main-1', 'main-2b'])
    expect(index.byAssistantEventId['sidechain-1']).toBeUndefined()
    expect(index.byAssistantEventId['main-2a']).toBeUndefined()
    expect(index.byAssistantEventId['main-1']).toEqual({
      durationMs: 1_250,
      usage: {
        inputTokens: 13,
        outputTokens: 4,
        cacheReadTokens: 2,
        cacheCreationTokens: 1,
        costUsd: 0.0125,
        contextWindow: 200_000,
      },
    })
    expect(index.byAssistantEventId['main-2b']).toEqual({
      durationMs: 500,
      usage: { inputTokens: 3, outputTokens: 2 },
    })
  })

  test('returns a deeply read-only index', () => {
    const index = extractClaudePresentationSDKFooters([
      assistant('main-1'),
      result(),
    ])

    expect(index.status).toBe('ready')
    expect(Object.isFrozen(index)).toBe(true)
    expect(Object.isFrozen(index.byAssistantEventId)).toBe(true)
    expect(Object.isFrozen(index.byAssistantEventId['main-1'])).toBe(true)
    expect(Object.isFrozen(index.byAssistantEventId['main-1']?.usage)).toBe(true)
  })

  test('never uses a sidechain UUID as a footer key', () => {
    const withMainline = extractClaudePresentationSDKFooters([
      assistant('main-1'),
      assistant('sidechain-1', { parentToolUseId: 'task-1' }),
      result(),
    ])
    expect(withMainline.status).toBe('ready')
    expect(Object.keys(withMainline.byAssistantEventId)).toEqual(['main-1'])

    const sidechainOnly = extractClaudePresentationSDKFooters([
      assistant('sidechain-only', { parentToolUseId: 'task-1' }),
      result(),
    ])
    expect(sidechainOnly).toMatchObject({
      status: 'invalid',
      reason: 'missing-mainline-assistant-id',
    })
  })

  test('fails closed for unassociated, cross-session, and non-terminal results', () => {
    expect(extractClaudePresentationSDKFooters([
      result(),
      assistant('main-1'),
    ])).toMatchObject({ status: 'invalid', reason: 'unassociated-result' })

    expect(extractClaudePresentationSDKFooters([
      assistant('main-1', { sessionId: 'session-1' }),
      result({}, 'session-2'),
    ])).toMatchObject({ status: 'invalid', reason: 'session-mismatch' })

    expect(extractClaudePresentationSDKFooters([
      assistant('main-1'),
      result(),
      assistant('main-2'),
    ])).toMatchObject({ status: 'invalid', reason: 'non-terminal-result' })
  })

  test('fails closed for duplicate results and duplicate footer keys', () => {
    expect(extractClaudePresentationSDKFooters([
      assistant('main-1'),
      result(),
      result(),
    ])).toMatchObject({ status: 'invalid', reason: 'duplicate-result' })

    expect(extractClaudePresentationSDKFooters([
      assistant('same-id'),
      result(),
      user('next'),
      assistant('same-id'),
      result(),
    ])).toMatchObject({ status: 'invalid', reason: 'duplicate-assistant-id' })
  })

  test('fails closed for incomplete and malformed result footer values', () => {
    const malformedResults = [
      result({ usage: { input_tokens: 1 } }),
      result({ usage: { input_tokens: -1, output_tokens: 2 } }),
      result({ usage: { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 1 } }),
      result({ _durationMs: 1.5 }),
      result({ total_cost_usd: -0.1 }),
      result({ modelUsage: { claude: { contextWindow: '200000' } } }),
      result({ modelUsage: { claude: { contextWindow: 200_000, futureMetric: 1 } } }),
    ]

    for (const malformedResult of malformedResults) {
      expect(extractClaudePresentationSDKFooters([
        assistant('main-1'),
        malformedResult,
      ])).toMatchObject({ status: 'invalid', reason: 'malformed-result' })
    }
  })

  test('does not mutate accepted or rejected input histories', () => {
    const accepted = [assistant('main-1'), result()]
    const rejected = [assistant('main-1'), result({ _durationMs: -1 })]
    const acceptedBefore = structuredClone(accepted)
    const rejectedBefore = structuredClone(rejected)

    expect(extractClaudePresentationSDKFooters(accepted).status).toBe('ready')
    expect(extractClaudePresentationSDKFooters(rejected).status).toBe('invalid')
    expect(accepted).toEqual(acceptedBefore)
    expect(rejected).toEqual(rejectedBefore)
  })

  test('rejects accessors and Proxies without invoking user code or throwing', () => {
    let getterCalls = 0
    const malicious = Object.create(null) as Record<string, unknown>
    Object.defineProperty(malicious, 'type', {
      enumerable: true,
      get() {
        getterCalls += 1
        return 'result'
      },
    })

    expect(() => extractClaudePresentationSDKFooters([
      malicious as SDKMessage,
    ])).not.toThrow()
    expect(extractClaudePresentationSDKFooters([
      malicious as SDKMessage,
    ])).toMatchObject({ status: 'invalid', reason: 'unsafe-history' })
    expect(getterCalls).toBe(0)

    const proxy = new Proxy(result(), {})
    expect(() => extractClaudePresentationSDKFooters([
      assistant('main-1'),
      proxy,
    ])).not.toThrow()
    expect(extractClaudePresentationSDKFooters([
      assistant('main-1'),
      proxy,
    ])).toMatchObject({ status: 'invalid', reason: 'unsafe-history' })
  })
})
