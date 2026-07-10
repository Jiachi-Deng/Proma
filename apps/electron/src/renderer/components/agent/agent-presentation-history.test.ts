import { describe, expect, test } from 'bun:test'
import type {
  AgentPresentationApprovalItem,
  AgentPresentationFileChangeItem,
  AgentPresentationItem,
  AgentPresentationMessageItem,
  AgentPresentationReasoningItem,
  AgentPresentationStatusItem,
  AgentPresentationToolItem,
  AgentPresentationUsageItem,
} from '@proma/shared'
import {
  buildPresentationHistory,
  getPresentationAssistantActionId,
  selectPresentationHistoryForRenderer,
  type PresentationHistorySelectionOptions,
} from './agent-presentation-history'

const source = (sessionId = 'session-1') => ({
  runtime: 'codex-app-server' as const,
  sessionId,
})

function message(
  id: string,
  role: AgentPresentationMessageItem['role'],
  text: string,
  overrides: Partial<AgentPresentationMessageItem> = {},
): AgentPresentationMessageItem {
  return {
    schemaVersion: 1,
    projectionVersion: 1,
    id,
    kind: 'message',
    durability: 'persistent',
    timestamp: Number(id.replace(/\D/gu, '')) || 1,
    source: source(),
    role,
    text,
    state: 'completed',
    ...overrides,
  }
}

function reasoning(
  id: string,
  text: string,
  overrides: Partial<AgentPresentationReasoningItem> = {},
): AgentPresentationReasoningItem {
  return {
    schemaVersion: 1,
    projectionVersion: 1,
    id,
    kind: 'reasoning',
    durability: 'persistent',
    timestamp: Number(id.replace(/\D/gu, '')) || 1,
    source: source(),
    text,
    summary: false,
    state: 'completed',
    ...overrides,
  }
}

function usage(
  id: string,
  totalTokens: number,
  overrides: Partial<AgentPresentationUsageItem> = {},
): AgentPresentationUsageItem {
  return {
    schemaVersion: 1,
    projectionVersion: 1,
    id,
    kind: 'usage',
    durability: 'persistent',
    timestamp: Number(id.replace(/\D/gu, '')) || 1,
    source: source(),
    scope: 'turn',
    total: {
      totalTokens,
      inputTokens: totalTokens,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningTokens: 0,
    },
    ...overrides,
  }
}

function status(
  id: string,
  state: AgentPresentationStatusItem['state'],
  overrides: Partial<AgentPresentationStatusItem> = {},
): AgentPresentationStatusItem {
  return {
    schemaVersion: 1,
    projectionVersion: 1,
    id,
    kind: 'status',
    durability: 'persistent',
    timestamp: Number(id.replace(/\D/gu, '')) || 1,
    source: source(),
    scope: 'turn',
    state,
    ...overrides,
  }
}

describe('buildPresentationHistory', () => {
  test('collapses duplicate IDs at their first position using the complete last value', () => {
    const streamingAssistant = message('assistant-1', 'assistant', 'draft', {
      durability: 'transient',
      state: 'streaming',
    })
    const completedAssistant = message('assistant-1', 'assistant', 'final')
    const earlyUsage = usage('usage-1', 10, { durability: 'transient' })
    const finalUsage = usage('usage-1', 20)
    const started = status('status-1', 'started', { durability: 'transient' })
    const completed = status('status-1', 'completed')
    const input: AgentPresentationItem[] = [
      message('user-1', 'user', 'Question'),
      streamingAssistant,
      earlyUsage,
      started,
      completedAssistant,
      finalUsage,
      completed,
    ]
    const snapshot = input.slice()

    const result = buildPresentationHistory(input)

    expect(input).toEqual(snapshot)
    expect(streamingAssistant).toMatchObject({ text: 'draft', state: 'streaming' })
    expect(result).toHaveLength(2)
    expect(result?.[1]).toEqual({
      type: 'assistant',
      id: 'assistant-1',
      timestamp: completedAssistant.timestamp,
      messages: [{
        id: 'assistant-1',
        timestamp: completedAssistant.timestamp,
        text: 'final',
      }],
      reasoning: [],
      items: [completedAssistant],
      usage: finalUsage,
      status: completed,
    })
  })

  test('builds deterministic user and assistant groups for multiple turns', () => {
    const firstUsage = usage('usage-1', 12)
    const replacementUsage = usage('usage-2', 18)
    const firstStatus = status('status-1', 'completed')
    const replacementStatus = status('status-2', 'failed', { message: 'failed safely' })
    const firstReasoning = reasoning('reasoning-1', 'Plan', { summary: true })
    const firstAnswer = message('assistant-1', 'assistant', 'Answer one')
    const secondAnswer = message('assistant-2', 'assistant', 'Answer two')
    const result = buildPresentationHistory([
      message('user-1', 'user', 'First'),
      firstReasoning,
      firstAnswer,
      firstUsage,
      replacementUsage,
      firstStatus,
      replacementStatus,
      message('user-2', 'user', 'Second'),
      secondAnswer,
      status('status-3', 'interrupted'),
    ])

    expect(result).toEqual([
      { type: 'user', id: 'user-1', timestamp: 1, text: 'First' },
      {
        type: 'assistant',
        id: 'reasoning-1',
        timestamp: 1,
        messages: [{ id: 'assistant-1', timestamp: 1, text: 'Answer one' }],
        reasoning: [{ id: 'reasoning-1', timestamp: 1, text: 'Plan', summary: true }],
        items: [firstReasoning, firstAnswer],
        usage: replacementUsage,
        status: replacementStatus,
      },
      { type: 'user', id: 'user-2', timestamp: 2, text: 'Second' },
      {
        type: 'assistant',
        id: 'assistant-2',
        timestamp: 2,
        messages: [{ id: 'assistant-2', timestamp: 2, text: 'Answer two' }],
        reasoning: [],
        items: [secondAnswer],
        status: expect.objectContaining({ id: 'status-3', state: 'interrupted' }),
      },
    ])
  })

  test('preserves tool, fileChange, and approval items in source order', () => {
    const base = {
      schemaVersion: 1 as const,
      projectionVersion: 1 as const,
      durability: 'persistent' as const,
      timestamp: 3,
      source: source(),
    }
    const complexItems: AgentPresentationItem[] = [
      {
        ...base,
        id: 'tool-1',
        kind: 'tool',
        callId: 'call-1',
        category: 'command',
        name: 'shell',
        state: 'completed',
      } satisfies AgentPresentationToolItem,
      {
        ...base,
        id: 'file-1',
        kind: 'fileChange',
        callId: 'call-2',
        state: 'completed',
        changes: [{ path: '/tmp/file', operation: 'update', diff: 'diff' }],
      } satisfies AgentPresentationFileChangeItem,
      {
        ...base,
        id: 'approval-1',
        kind: 'approval',
        requestId: 'request-1',
        approvalKind: 'command',
        state: 'approved',
      } satisfies AgentPresentationApprovalItem,
    ]

    const answer = message('assistant-1', 'assistant', 'Answer')
    const result = buildPresentationHistory([
      message('user-1', 'user', 'Question'),
      ...complexItems,
      answer,
    ])

    expect(result?.[1]).toMatchObject({
      type: 'assistant',
      items: [...complexItems, answer],
    })
  })

  test('rejects remaining transient and streaming records', () => {
    expect(buildPresentationHistory([
      message('user-1', 'user', 'Question'),
      message('assistant-1', 'assistant', 'draft', { state: 'streaming' }),
    ])).toBeNull()
    expect(buildPresentationHistory([
      message('user-1', 'user', 'Question'),
      reasoning('reasoning-1', 'draft', { state: 'streaming' }),
      message('assistant-1', 'assistant', 'Answer'),
    ])).toBeNull()
    expect(buildPresentationHistory([
      message('user-1', 'user', 'Question'),
      message('assistant-1', 'assistant', 'Answer', { durability: 'transient' }),
    ])).toBeNull()
    expect(buildPresentationHistory([
      message('user-1', 'user', 'Question'),
      message('assistant-1', 'assistant', 'Answer'),
      status('status-1', 'started'),
    ])).toBeNull()
  })

  test('rejects user messages that require legacy rich-text parsing', () => {
    for (const marker of [
      '<attached_files>',
      '<quoted_file>',
      '<quoted_context>',
      '<!--PROMA_SCHEDULED_RUN-->',
    ]) {
      expect(buildPresentationHistory([
        message('user-1', 'user', `Question ${marker}`),
        message('assistant-1', 'assistant', 'Answer'),
      ])).toBeNull()
    }
  })

  test('rejects histories spanning more than one session', () => {
    expect(buildPresentationHistory([
      message('user-1', 'user', 'Question'),
      message('assistant-1', 'assistant', 'Answer', { source: source('session-2') }),
    ])).toBeNull()

    expect(buildPresentationHistory([
      message('user-1', 'user', 'Question'),
      message('assistant-1', 'assistant', 'hidden first session'),
      message('assistant-1', 'assistant', 'last update', { source: source('session-2') }),
    ])).toBeNull()
  })

  test('rejects a mixed Runtime history even when the session ID matches', () => {
    expect(buildPresentationHistory([
      message('user-1', 'user', 'Question'),
      message('assistant-1', 'assistant', 'Answer', {
        source: { ...source(), runtime: 'claude-sdk' },
      }),
    ])).toBeNull()
  })

  test('rejects orphaned assistant records', () => {
    const user = message('user-1', 'user', 'Question')
    const answer = message('assistant-1', 'assistant', 'Answer')

    expect(buildPresentationHistory([usage('usage-1', 1), user, answer])).toBeNull()
    expect(buildPresentationHistory([status('status-1', 'failed'), user, answer])).toBeNull()
    expect(buildPresentationHistory([reasoning('reasoning-1', 'Plan'), user, answer])).toBeNull()
    expect(buildPresentationHistory([user, usage('usage-1', 1)])).toBeNull()
    expect(buildPresentationHistory([user, status('status-1', 'failed')])).toBeNull()
    expect(buildPresentationHistory([user, reasoning('reasoning-1', 'Plan')])?.[1]).toMatchObject({
      type: 'assistant',
      items: [expect.objectContaining({ kind: 'reasoning' })],
    })
  })

  test('rejects empty and message-free histories', () => {
    expect(buildPresentationHistory([])).toBeNull()
    expect(buildPresentationHistory([
      reasoning('reasoning-1', 'Plan'),
      usage('usage-1', 1),
      status('status-1', 'completed'),
    ])).toBeNull()
  })

  test.each(['completed', 'failed', 'interrupted', 'stopped'] as const)(
    'accepts the %s terminal state',
    (terminalState) => {
      const terminal = status('status-1', terminalState, { message: terminalState })
      const result = buildPresentationHistory([
        message('user-1', 'user', 'Question'),
        message('assistant-1', 'assistant', 'Answer'),
        terminal,
      ])

      expect(result?.[1]).toMatchObject({
        type: 'assistant',
        status: terminal,
      })
    },
  )
})

describe('selectPresentationHistoryForRenderer', () => {
  const idleOptions: PresentationHistorySelectionOptions = {
    streaming: false,
    hasLiveMessages: false,
    sdkFallbackRequired: false,
  }
  const completedHistory = [
    message('user-1', 'user', 'Question'),
    message('assistant-1', 'assistant', 'Answer'),
    status('status-1', 'completed'),
  ]

  test('selects an idle complete history and treats missing V2 data as SDK fallback', () => {
    expect(selectPresentationHistoryForRenderer(completedHistory, idleOptions)).not.toBeNull()
    expect(selectPresentationHistoryForRenderer(null, idleOptions)).toBeNull()
    expect(selectPresentationHistoryForRenderer(undefined, idleOptions)).toBeNull()
  })

  test.each([
    'streaming',
    'hasLiveMessages',
    'sdkFallbackRequired',
  ] as const)('falls back when %s is active', (option) => {
    expect(selectPresentationHistoryForRenderer(completedHistory, {
      ...idleOptions,
      [option]: true,
    })).toBeNull()
  })

  test('keeps failed recovery on SDK while accepting interrupted terminal history', () => {
    const prefix = completedHistory.slice(0, 2)
    expect(selectPresentationHistoryForRenderer([
      ...prefix,
      status('status-failed', 'failed'),
    ], idleOptions)).toBeNull()
    expect(selectPresentationHistoryForRenderer([
      ...prefix,
      status('status-interrupted', 'interrupted'),
    ], idleOptions)).not.toBeNull()
  })
})

describe('getPresentationAssistantActionId', () => {
  test('returns only the last mainline Claude assistant event ID', () => {
    const first = message('assistant-1', 'assistant', 'First', {
      source: { ...source(), runtime: 'claude-sdk', eventId: 'uuid-1' },
    })
    const second = message('assistant-2', 'assistant', 'Second', {
      source: { ...source(), runtime: 'claude-sdk', eventId: 'uuid-2' },
    })
    const result = buildPresentationHistory([
      message('user-1', 'user', 'Question', {
        source: { ...source(), runtime: 'claude-sdk', eventId: 'user-uuid' },
      }),
      first,
      second,
    ])
    const group = result?.[1]
    expect(group?.type).toBe('assistant')
    if (!group || group.type !== 'assistant') return

    expect(getPresentationAssistantActionId(group, new Set(['uuid-1', 'uuid-2']))).toBe('uuid-2')
    expect(getPresentationAssistantActionId(group, new Set(['uuid-1']))).toBe('uuid-1')
    expect(getPresentationAssistantActionId(group, new Set())).toBeNull()
  })

  test('never treats a Codex provider event ID as a Claude history action ID', () => {
    const result = buildPresentationHistory([
      message('user-1', 'user', 'Question'),
      message('assistant-1', 'assistant', 'Answer', {
        source: { ...source(), eventId: 'provider-event' },
      }),
    ])
    const group = result?.[1]
    expect(group?.type).toBe('assistant')
    if (!group || group.type !== 'assistant') return
    expect(getPresentationAssistantActionId(group, new Set(['provider-event']))).toBeNull()
  })
})
