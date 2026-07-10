import { describe, expect, test } from 'bun:test'
import type { AppServerNotification } from './app-server-transport'
import {
  getCodexNotificationThreadId,
  translateCodexNotification,
} from './runtime-event-translator'

const KNOWN_MAPPINGS = [
  ['thread/started', 'thread.started'],
  ['turn/started', 'turn.started'],
  ['turn/completed', 'turn.completed'],
  ['item/started', 'item.started'],
  ['item/completed', 'item.completed'],
  ['item/agentMessage/delta', 'message.delta'],
  ['item/commandExecution/outputDelta', 'command.output.delta'],
  ['item/fileChange/patchUpdated', 'file_change.patch.updated'],
  ['item/mcpToolCall/progress', 'tool.progress'],
  ['item/reasoning/summaryTextDelta', 'reasoning.summary.delta'],
  ['item/reasoning/textDelta', 'reasoning.delta'],
  ['turn/diff/updated', 'turn.diff.updated'],
  ['thread/tokenUsage/updated', 'usage.updated'],
  ['error', 'provider.error'],
] as const

describe('translateCodexNotification', () => {
  test('maps every known Codex notification method exactly', () => {
    for (const [method, type] of KNOWN_MAPPINGS) {
      const params = {
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'item-1',
      }

      expect(translateCodexNotification({ method, params })).toEqual({
        type,
        providerSessionId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'item-1',
        payload: { method, params },
      })
    }
  })

  test('associates Phase 4A display events with their protocol IDs and original payloads', () => {
    const cases = [
      {
        method: 'item/commandExecution/outputDelta',
        type: 'command.output.delta',
        itemId: 'command-1',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          itemId: 'command-1',
          delta: 'build output',
        },
      },
      {
        method: 'item/fileChange/patchUpdated',
        type: 'file_change.patch.updated',
        itemId: 'file-change-1',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          itemId: 'file-change-1',
          changes: [{ path: 'src/main.ts', kind: 'update' }],
        },
      },
      {
        method: 'item/mcpToolCall/progress',
        type: 'tool.progress',
        itemId: 'tool-1',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          itemId: 'tool-1',
          message: 'Reading resource',
        },
      },
      {
        method: 'turn/diff/updated',
        type: 'turn.diff.updated',
        itemId: undefined,
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          diff: 'diff --git a/src/main.ts b/src/main.ts',
        },
      },
    ] as const

    for (const { method, type, itemId, params } of cases) {
      const translated = translateCodexNotification({ method, params })

      expect(translated).toEqual({
        type,
        providerSessionId: 'thread-1',
        turnId: 'turn-1',
        ...(itemId === undefined ? {} : { itemId }),
        payload: { method, params },
      })
      expect(translated.payload.params).toBe(params)
    }
  })

  test('preserves unknown notifications instead of dropping them', () => {
    const params = {
      threadId: 'thread-future',
      future: { enabled: true, values: [1, null, 'three'] },
    }
    const notification: AppServerNotification = {
      method: 'future/notification',
      params,
      accessToken: 'top-level-secret',
      futureEnvelopeField: { shouldNotSurvive: true },
    }

    const translated = translateCodexNotification(notification)

    expect(translated).toEqual({
      type: 'provider.unknown',
      providerSessionId: 'thread-future',
      payload: {
        method: 'future/notification',
        params,
      },
    })
    expect(JSON.stringify(translated)).not.toContain('top-level-secret')
    expect(JSON.stringify(translated)).not.toContain('shouldNotSurvive')
  })

  test('keeps deprecated and raw response notifications provider-owned', () => {
    const cases = [
      {
        method: 'item/fileChange/outputDelta',
        params: {
          threadId: 'thread-deprecated',
          turnId: 'turn-deprecated',
          itemId: 'item-deprecated',
          delta: 'legacy output',
        },
        expectedIds: {
          providerSessionId: 'thread-deprecated',
          turnId: 'turn-deprecated',
          itemId: 'item-deprecated',
        },
      },
      {
        method: 'rawResponseItem/completed',
        params: {
          threadId: 'thread-raw',
          turnId: 'turn-raw',
          item: { id: 'item-raw', type: 'message' },
        },
        expectedIds: {
          providerSessionId: 'thread-raw',
          turnId: 'turn-raw',
          itemId: 'item-raw',
        },
      },
    ] as const

    for (const { method, params, expectedIds } of cases) {
      expect(translateCodexNotification({ method, params })).toEqual({
        type: 'provider.unknown',
        ...expectedIds,
        payload: { method, params },
      })
    }
  })

  test('falls back to provider.unknown without throwing for malformed unknown params', () => {
    const malformedParams: unknown[] = [
      undefined,
      null,
      42,
      ['not', 'an', 'object'],
      { threadId: false, turnId: {}, itemId: '   ' },
    ]

    for (const params of malformedParams) {
      const notification = { method: 'future/malformed', params }
      expect(() => translateCodexNotification(notification)).not.toThrow()
      expect(translateCodexNotification(notification)).toEqual({
        type: 'provider.unknown',
        payload: { method: 'future/malformed', params },
      })
    }
  })

  test('extracts direct and nested IDs with protocol-shape precedence', () => {
    const nestedLifecycle = translateCodexNotification({
      method: 'item/started',
      params: {
        threadId: 'thread-direct',
        thread: { id: 'thread-nested' },
        turn: { id: 'turn-nested' },
        turnId: 'turn-direct',
        item: { id: 'item-nested' },
        itemId: 'item-direct',
      },
    })
    const directDelta = translateCodexNotification({
      method: 'item/agentMessage/delta',
      params: {
        thread: { id: 'thread-nested' },
        turnId: 'turn-direct',
        itemId: 'item-direct',
      },
    })

    expect(nestedLifecycle).toMatchObject({
      providerSessionId: 'thread-direct',
      turnId: 'turn-nested',
      itemId: 'item-nested',
    })
    expect(directDelta).toMatchObject({
      providerSessionId: 'thread-nested',
      turnId: 'turn-direct',
      itemId: 'item-direct',
    })
    expect(getCodexNotificationThreadId({
      method: 'thread/started',
      params: { thread: { id: 'thread-started' } },
    })).toBe('thread-started')
  })

  test('does not throw or invent IDs for malformed params', () => {
    const malformedParams: unknown[] = [
      undefined,
      null,
      42,
      ['not', 'an', 'object'],
      {
        threadId: 7,
        thread: { id: false },
        turn: { id: {} },
        turnId: [],
        item: { id: null },
        itemId: '   ',
      },
      { threadId: ' thread-1', turnId: 'turn-1\n', itemId: 'x'.repeat(257) },
    ]

    for (const params of malformedParams) {
      const notification = { method: 'turn/started', params }
      expect(() => translateCodexNotification(notification)).not.toThrow()
      expect(translateCodexNotification(notification)).toEqual({
        type: 'turn.started',
        payload: { method: 'turn/started', params },
      })
      expect(getCodexNotificationThreadId(notification)).toBeUndefined()
    }
  })

  test('keeps the original JSON-safe params without copying top-level fields', () => {
    const params = {
      delta: 'hello',
      metadata: {
        nullable: null,
        flags: [true, false],
        counts: { input: 3, output: 5 },
      },
    }
    const notification: AppServerNotification = {
      method: 'item/agentMessage/delta',
      params,
      providerRequestId: 'sensitive-envelope-value',
    }

    const translated = translateCodexNotification(notification)

    expect(translated.payload).toEqual({
      method: 'item/agentMessage/delta',
      params,
    })
    expect(translated.payload.params).toBe(params)
    expect(Object.keys(translated.payload)).toEqual(['method', 'params'])
    expect(Object.hasOwn(translated.payload, 'params')).toBe(true)
    expect(JSON.parse(JSON.stringify(translated.payload))).toEqual({
      method: 'item/agentMessage/delta',
      params,
    })
    expect(translated).not.toHaveProperty('providerRequestId')
  })
})
