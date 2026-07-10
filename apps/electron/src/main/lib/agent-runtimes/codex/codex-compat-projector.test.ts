import { describe, expect, test } from 'bun:test'
import type { AgentRuntimeEvent, SDKMessage } from '@proma/shared'
import {
  CODEX_COMPAT_PROJECTION_VERSION,
  CodexCompatProjector,
  type CodexCompatProjection,
} from './codex-compat-projector'
import { needsProjectionRebuild } from './codex-runtime-recovery'

const METHOD_BY_TYPE: Readonly<Record<string, string>> = {
  'user.message': 'proma/userMessage',
  'message.delta': 'item/agentMessage/delta',
  'reasoning.delta': 'item/reasoning/textDelta',
  'reasoning.summary.delta': 'item/reasoning/summaryTextDelta',
  'item.completed': 'item/completed',
  'usage.updated': 'thread/tokenUsage/updated',
  'turn.completed': 'turn/completed',
  'provider.unknown': 'future/notification',
}

function runtimeEvent(
  sequence: number,
  type: string,
  params: unknown,
  overrides: Partial<AgentRuntimeEvent> = {},
): AgentRuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: `event-${sequence}`,
    runId: 'run-1',
    sequence,
    runtime: 'codex-app-server',
    sessionId: 'proma-session-1',
    providerSessionId: 'thread-1',
    turnId: 'turn-1',
    type,
    timestamp: 1_700_000_000_000 + sequence,
    payload: {
      method: METHOD_BY_TYPE[type] ?? 'unsupported',
      params,
    },
    ...overrides,
  }
}

function itemParams(itemId: string, rest: Record<string, unknown>): Record<string, unknown> {
  return {
    threadId: 'thread-1',
    turnId: 'turn-1',
    itemId,
    ...rest,
  }
}

function completedItemParams(item: Record<string, unknown>): Record<string, unknown> {
  return {
    threadId: 'thread-1',
    turnId: 'turn-1',
    item,
    completedAtMs: 1_700_000_000_000,
  }
}

function one(
  projector: CodexCompatProjector,
  event: AgentRuntimeEvent,
): CodexCompatProjection {
  const projections = projector.project(event)
  expect(projections).toHaveLength(1)
  return projections[0]!
}

function record(message: SDKMessage): Record<string, unknown> {
  return message as Record<string, unknown>
}

function messageBody(message: SDKMessage): Record<string, unknown> {
  return record(message).message as Record<string, unknown>
}

function tokenUsage(
  totalInput: number,
  totalCached: number,
  totalOutput: number,
  lastInput: number,
  lastCached: number,
  lastOutput: number,
): Record<string, unknown> {
  return {
    total: {
      totalTokens: totalInput + totalOutput,
      inputTokens: totalInput,
      cachedInputTokens: totalCached,
      outputTokens: totalOutput,
      reasoningOutputTokens: 11,
    },
    last: {
      totalTokens: lastInput + lastOutput,
      inputTokens: lastInput,
      cachedInputTokens: lastCached,
      outputTokens: lastOutput,
      reasoningOutputTokens: 5,
    },
    modelContextWindow: 258_400,
  }
}

describe('CodexCompatProjector', () => {
  test('persists one deterministic user message so event replay can rebuild both sides', () => {
    const projector = new CodexCompatProjector()
    const projected = one(projector, runtimeEvent(1, 'user.message', {
      threadId: 'thread-1',
      text: 'Explain this repository',
    }))

    expect(projected).toMatchObject({
      projectionVersion: 2,
      durability: 'persistent',
      message: {
        type: 'user',
        parent_tool_use_id: null,
        session_id: 'thread-1',
        _createdAt: 1_700_000_000_001,
        _codexProjectionVersion: 2,
        message: {
          content: [{ type: 'text', text: 'Explain this repository' }],
        },
      },
    })
    expect(record(projected.message).uuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(projector.project(runtimeEvent(2, 'user.message', {
      threadId: 'thread-1',
      text: 'duplicate',
    }))).toEqual([])
  })

  test('marks a version 1 persistent cache stale against a version 2 replay projection', () => {
    const projected = one(new CodexCompatProjector(), runtimeEvent(1, 'user.message', {
      threadId: 'thread-1',
      text: 'Rebuild this projection',
    })).message
    const legacy = {
      ...projected,
      _codexProjectionVersion: 1,
    } as SDKMessage

    expect(needsProjectionRebuild([legacy], [projected])).toBe(true)
    expect(needsProjectionRebuild([projected], [projected])).toBe(false)
  })

  test('buffers text deltas, emits transient chunks, and persists provider-complete text once', () => {
    const projector = new CodexCompatProjector()
    const first = one(projector, runtimeEvent(1, 'message.delta', itemParams('item-text', {
      delta: 'Hel',
    }), { itemId: 'item-text' }))
    const second = one(projector, runtimeEvent(2, 'message.delta', itemParams('item-text', {
      delta: 'lo',
    }), { itemId: 'item-text' }))

    expect(CODEX_COMPAT_PROJECTION_VERSION).toBe(2)
    expect(first).toMatchObject({
      projectionVersion: 2,
      durability: 'transient',
      message: {
        type: 'assistant',
        parent_tool_use_id: null,
        session_id: 'thread-1',
        _createdAt: 1_700_000_000_001,
        _codexTransient: true,
        _codexProjectionVersion: 2,
        message: {
          id: 'item-text',
          content: [{ type: 'text', text: 'Hel' }],
        },
      },
    })
    expect(messageBody(second.message).content).toEqual([{ type: 'text', text: 'lo' }])
    expect(record(first.message).uuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    )
    expect(record(second.message).uuid).toBe(record(first.message).uuid)

    const completed = one(projector, runtimeEvent(3, 'item.completed', completedItemParams({
      type: 'agentMessage',
      id: 'item-text',
      text: 'Provider complete',
      phase: null,
      memoryCitation: null,
    }), { itemId: 'item-text' }))

    expect(completed.durability).toBe('persistent')
    expect(messageBody(completed.message).content).toEqual([
      { type: 'text', text: 'Provider complete' },
    ])
    expect(record(completed.message).uuid).toBe(record(first.message).uuid)
    expect(completed.message).not.toHaveProperty('_codexTransient')
    expect(projector.project(runtimeEvent(4, 'item.completed', completedItemParams({
      type: 'agentMessage',
      id: 'item-text',
      text: 'duplicate',
    }), { itemId: 'item-text' }))).toEqual([])
    expect(projector.project(runtimeEvent(5, 'message.delta', itemParams('item-text', {
      delta: 'late',
    }), { itemId: 'item-text' }))).toEqual([])
  })

  test('falls back to buffered text only when provider-complete text is missing', () => {
    const projector = new CodexCompatProjector()
    one(projector, runtimeEvent(1, 'message.delta', itemParams('item-fallback', {
      delta: 'fall',
    }), { itemId: 'item-fallback' }))
    one(projector, runtimeEvent(2, 'message.delta', itemParams('item-fallback', {
      delta: 'back',
    }), { itemId: 'item-fallback' }))

    const completed = one(projector, runtimeEvent(3, 'item.completed', completedItemParams({
      type: 'agentMessage',
      id: 'item-fallback',
    }), { itemId: 'item-fallback' }))
    expect(messageBody(completed.message).content).toEqual([
      { type: 'text', text: 'fallback' },
    ])

    expect(projector.project(runtimeEvent(4, 'item.completed', completedItemParams({
      type: 'agentMessage',
      id: 'item-empty',
    }), { itemId: 'item-empty' }))).toEqual([])
    const laterValid = one(projector, runtimeEvent(5, 'item.completed', completedItemParams({
      type: 'agentMessage',
      id: 'item-empty',
      text: 'valid after malformed',
    }), { itemId: 'item-empty' }))
    expect(messageBody(laterValid.message).content).toEqual([
      { type: 'text', text: 'valid after malformed' },
    ])
  })

  test('projects reasoning and summary deltas as thinking and honors completion priority', () => {
    const projector = new CodexCompatProjector()
    const summary = one(projector, runtimeEvent(1, 'reasoning.summary.delta', itemParams(
      'item-reasoning',
      { delta: 'buffered summary' },
    ), { itemId: 'item-reasoning' }))
    const raw = one(projector, runtimeEvent(2, 'reasoning.delta', itemParams(
      'item-reasoning',
      { delta: 'buffered raw' },
    ), { itemId: 'item-reasoning' }))

    expect(messageBody(summary.message).content).toEqual([
      { type: 'thinking', thinking: 'buffered summary' },
    ])
    expect(messageBody(raw.message).content).toEqual([
      { type: 'thinking', thinking: 'buffered raw' },
    ])
    expect(record(summary.message).uuid).toBe(record(raw.message).uuid)

    const completed = one(projector, runtimeEvent(3, 'item.completed', completedItemParams({
      type: 'reasoning',
      id: 'item-reasoning',
      summary: ['Provider summary one', 'Provider summary two'],
      content: ['Provider raw content'],
    }), { itemId: 'item-reasoning' }))
    expect(messageBody(completed.message).content).toEqual([{
      type: 'thinking',
      thinking: 'Provider summary one\n\nProvider summary two',
    }])

    one(projector, runtimeEvent(4, 'reasoning.delta', itemParams('item-raw-fallback', {
      delta: 'raw fallback',
    }), { itemId: 'item-raw-fallback' }))
    const fallback = one(projector, runtimeEvent(5, 'item.completed', completedItemParams({
      type: 'reasoning',
      id: 'item-raw-fallback',
      summary: [],
      content: [],
    }), { itemId: 'item-raw-fallback' }))
    expect(messageBody(fallback.message).content).toEqual([{
      type: 'thinking',
      thinking: 'raw fallback',
    }])

    const providerContent = one(projector, runtimeEvent(6, 'item.completed', completedItemParams({
      type: 'reasoning',
      id: 'item-provider-content',
      summary: [],
      content: ['Provider content'],
    }), { itemId: 'item-provider-content' }))
    expect(messageBody(providerContent.message).content).toEqual([{
      type: 'thinking',
      thinking: 'Provider content',
    }])
  })

  test('maps latest total and last usage without double-counting cached input', () => {
    const projector = new CodexCompatProjector()
    const firstUsage = tokenUsage(100, 40, 20, 30, 20, 8)
    const updatedUsage = tokenUsage(160, 70, 30, 50, 35, 12)

    const transient = one(projector, runtimeEvent(5, 'usage.updated', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      tokenUsage: firstUsage,
    }))
    expect(transient).toMatchObject({
      durability: 'transient',
      message: {
        type: 'assistant',
        _codexTransient: true,
        _codexUsage: firstUsage,
        message: {
          content: [],
          usage: {
            input_tokens: 10,
            output_tokens: 8,
            cache_read_input_tokens: 20,
            cache_creation_input_tokens: 0,
          },
        },
      },
    })

    expect(projector.project(runtimeEvent(4, 'usage.updated', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      tokenUsage: updatedUsage,
    }))).toEqual([])
    one(projector, runtimeEvent(6, 'usage.updated', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      tokenUsage: updatedUsage,
    }))

    const terminal = one(projector, runtimeEvent(7, 'turn.completed', {
      threadId: 'thread-1',
      turn: {
        id: 'turn-1',
        status: 'completed',
        items: [],
        itemsView: 'full',
        error: null,
        startedAt: 1,
        completedAt: 2,
        durationMs: 1_000,
      },
    }))
    expect(terminal).toMatchObject({
      projectionVersion: 2,
      durability: 'persistent',
      message: {
        type: 'result',
        subtype: 'success',
        session_id: 'thread-1',
        usage: {
          input_tokens: 90,
          output_tokens: 30,
          cache_read_input_tokens: 70,
          cache_creation_input_tokens: 0,
        },
        _codexUsage: updatedUsage,
      },
    })
  })

  test('maps completed, failed, and interrupted turns to deterministic terminal results', () => {
    const projector = new CodexCompatProjector()
    const turn = (id: string, status: string, error: unknown = null): Record<string, unknown> => ({
      id,
      status,
      items: [],
      itemsView: 'full',
      error,
      startedAt: 1,
      completedAt: 2,
      durationMs: 1_000,
    })

    const success = one(projector, runtimeEvent(1, 'turn.completed', {
      threadId: 'thread-1',
      turn: turn('turn-success', 'completed'),
    }, { turnId: 'turn-success' }))
    const failed = one(projector, runtimeEvent(2, 'turn.completed', {
      threadId: 'thread-1',
      turn: turn('turn-failed', 'failed', {
        message: 'Provider failed',
        additionalDetails: 'Exit code 1',
        codexErrorInfo: null,
      }),
    }, { turnId: 'turn-failed' }))
    const interrupted = one(projector, runtimeEvent(3, 'turn.completed', {
      threadId: 'thread-1',
      turn: turn('turn-interrupted', 'interrupted'),
    }, { turnId: 'turn-interrupted' }))

    expect(success.message).toMatchObject({ type: 'result', subtype: 'success' })
    expect(success.message).not.toHaveProperty('terminal_reason')
    expect(failed.message).toMatchObject({
      type: 'result',
      subtype: 'error_during_execution',
      terminal_reason: 'failed',
      errors: ['Provider failed', 'Exit code 1'],
    })
    expect(interrupted.message).toMatchObject({
      type: 'result',
      subtype: 'interrupted',
      terminal_reason: 'interrupted',
    })
    expect(record(success.message).uuid).not.toBe(record(failed.message).uuid)
    expect(projector.project(runtimeEvent(4, 'turn.completed', {
      threadId: 'thread-1',
      turn: turn('turn-failed', 'failed'),
    }, { turnId: 'turn-failed' }))).toEqual([])
  })

  test('rejects other runtimes and quietly ignores unknown or mismatched provider events', () => {
    const projector = new CodexCompatProjector()

    expect(projector.project(runtimeEvent(1, 'provider.unknown', null))).toEqual([])
    expect(projector.project(runtimeEvent(2, 'provider.error', {
      message: 'not projected',
    }, {
      payload: { method: 'error', params: { message: 'not projected' } },
    }))).toEqual([])
    expect(projector.project(runtimeEvent(3, 'message.delta', itemParams('item-1', {
      delta: 'wrong method',
    }), {
      itemId: 'item-1',
      payload: {
        method: 'item/reasoning/textDelta',
        params: itemParams('item-1', { delta: 'wrong method' }),
      },
    }))).toEqual([])
    expect(() => projector.project(runtimeEvent(4, 'provider.unknown', {}, {
      runtime: 'claude-sdk',
    }))).toThrow(/runtime=codex-app-server/)
  })

  test('ignores malformed and out-of-order payloads without poisoning later state', () => {
    const projector = new CodexCompatProjector()
    one(projector, runtimeEvent(10, 'message.delta', itemParams('item-safe', {
      delta: 'A',
    }), { itemId: 'item-safe' }))

    expect(projector.project(runtimeEvent(100, 'message.delta', itemParams('item-safe', {
      delta: 42,
    }), { itemId: 'item-safe' }))).toEqual([])
    expect(projector.project(runtimeEvent(101, 'message.delta', itemParams('item-other', {
      delta: 'mismatch',
    }), { itemId: 'item-safe' }))).toEqual([])
    expect(projector.project(runtimeEvent(102, 'message.delta', [], {
      itemId: 'item-safe',
    }))).toEqual([])

    one(projector, runtimeEvent(11, 'message.delta', itemParams('item-safe', {
      delta: 'B',
    }), { itemId: 'item-safe' }))
    expect(projector.project(runtimeEvent(9, 'message.delta', itemParams('item-safe', {
      delta: 'stale',
    }), { itemId: 'item-safe' }))).toEqual([])
    expect(projector.project(runtimeEvent(8, 'item.completed', completedItemParams({
      type: 'agentMessage',
      id: 'item-safe',
    }), { itemId: 'item-safe' }))).toEqual([])

    const completed = one(projector, runtimeEvent(12, 'item.completed', completedItemParams({
      type: 'agentMessage',
      id: 'item-safe',
    }), { itemId: 'item-safe' }))
    expect(messageBody(completed.message).content).toEqual([{ type: 'text', text: 'AB' }])

    const validAfterMalformed = one(projector, runtimeEvent(103, 'message.delta', itemParams(
      'item-other',
      { delta: 'valid' },
    ), { itemId: 'item-other' }))
    expect(messageBody(validAfterMalformed.message).content).toEqual([
      { type: 'text', text: 'valid' },
    ])
  })

  test('replays the same fixture byte-identically and reset restores initial state', () => {
    const fixture: AgentRuntimeEvent[] = [
      runtimeEvent(1, 'user.message', {
        threadId: 'thread-1',
        text: 'hello',
      }),
      runtimeEvent(2, 'message.delta', itemParams('item-text', { delta: 'hello' }), {
        itemId: 'item-text',
      }),
      runtimeEvent(3, 'item.completed', completedItemParams({
        type: 'agentMessage',
        id: 'item-text',
        text: 'hello',
      }), { itemId: 'item-text' }),
      runtimeEvent(4, 'reasoning.summary.delta', itemParams('item-reasoning', {
        delta: 'thinking',
      }), { itemId: 'item-reasoning' }),
      runtimeEvent(5, 'item.completed', completedItemParams({
        type: 'reasoning',
        id: 'item-reasoning',
        summary: [],
        content: [],
      }), { itemId: 'item-reasoning' }),
      runtimeEvent(6, 'usage.updated', {
        threadId: 'thread-1',
        turnId: 'turn-1',
        tokenUsage: tokenUsage(100, 40, 20, 30, 20, 8),
      }),
      runtimeEvent(7, 'provider.unknown', { future: true }),
      runtimeEvent(8, 'turn.completed', {
        threadId: 'thread-1',
        turn: {
          id: 'turn-1',
          status: 'interrupted',
          items: [],
          itemsView: 'full',
          error: null,
          startedAt: 1,
          completedAt: 2,
          durationMs: 1_000,
        },
      }),
    ]
    const replay = (projector: CodexCompatProjector): string => JSON.stringify(
      fixture.flatMap(event => projector.project(event)),
    )
    const reusable = new CodexCompatProjector()
    const first = replay(reusable)
    const independent = replay(new CodexCompatProjector())
    reusable.reset()
    const afterReset = replay(reusable)

    expect(independent).toBe(first)
    expect(afterReset).toBe(first)
    expect(first).toContain('1700000000001')
    expect(first).toContain('"subtype":"interrupted"')
    expect(first).toContain('"terminal_reason":"interrupted"')
  })
})
