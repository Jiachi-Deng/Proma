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
import { buildPresentationTextHistory } from './agent-presentation-history'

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

describe('buildPresentationTextHistory', () => {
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

    const result = buildPresentationTextHistory(input)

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
      usage: finalUsage,
      status: completed,
    })
  })

  test('builds deterministic user and assistant groups for multiple turns', () => {
    const firstUsage = usage('usage-1', 12)
    const replacementUsage = usage('usage-2', 18)
    const firstStatus = status('status-1', 'completed')
    const replacementStatus = status('status-2', 'failed', { message: 'failed safely' })
    const result = buildPresentationTextHistory([
      message('user-1', 'user', 'First'),
      reasoning('reasoning-1', 'Plan', { summary: true }),
      message('assistant-1', 'assistant', 'Answer one'),
      firstUsage,
      replacementUsage,
      firstStatus,
      replacementStatus,
      message('user-2', 'user', 'Second'),
      message('assistant-2', 'assistant', 'Answer two'),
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
        status: expect.objectContaining({ id: 'status-3', state: 'interrupted' }),
      },
    ])
  })

  test('rejects tool, fileChange, and approval histories', () => {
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

    for (const item of complexItems) {
      expect(buildPresentationTextHistory([
        message('user-1', 'user', 'Question'),
        item,
        message('assistant-1', 'assistant', 'Answer'),
      ])).toBeNull()
    }
  })

  test('rejects remaining transient and streaming records', () => {
    expect(buildPresentationTextHistory([
      message('user-1', 'user', 'Question'),
      message('assistant-1', 'assistant', 'draft', { state: 'streaming' }),
    ])).toBeNull()
    expect(buildPresentationTextHistory([
      message('user-1', 'user', 'Question'),
      reasoning('reasoning-1', 'draft', { state: 'streaming' }),
      message('assistant-1', 'assistant', 'Answer'),
    ])).toBeNull()
    expect(buildPresentationTextHistory([
      message('user-1', 'user', 'Question'),
      message('assistant-1', 'assistant', 'Answer', { durability: 'transient' }),
    ])).toBeNull()
    expect(buildPresentationTextHistory([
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
      expect(buildPresentationTextHistory([
        message('user-1', 'user', `Question ${marker}`),
        message('assistant-1', 'assistant', 'Answer'),
      ])).toBeNull()
    }
  })

  test('rejects histories spanning more than one session', () => {
    expect(buildPresentationTextHistory([
      message('user-1', 'user', 'Question'),
      message('assistant-1', 'assistant', 'Answer', { source: source('session-2') }),
    ])).toBeNull()

    expect(buildPresentationTextHistory([
      message('user-1', 'user', 'Question'),
      message('assistant-1', 'assistant', 'hidden first session'),
      message('assistant-1', 'assistant', 'last update', { source: source('session-2') }),
    ])).toBeNull()
  })

  test('rejects orphaned assistant records', () => {
    const user = message('user-1', 'user', 'Question')
    const answer = message('assistant-1', 'assistant', 'Answer')

    expect(buildPresentationTextHistory([usage('usage-1', 1), user, answer])).toBeNull()
    expect(buildPresentationTextHistory([status('status-1', 'failed'), user, answer])).toBeNull()
    expect(buildPresentationTextHistory([reasoning('reasoning-1', 'Plan'), user, answer])).toBeNull()
    expect(buildPresentationTextHistory([user, usage('usage-1', 1)])).toBeNull()
    expect(buildPresentationTextHistory([user, status('status-1', 'failed')])).toBeNull()
    expect(buildPresentationTextHistory([user, reasoning('reasoning-1', 'Plan')])).toBeNull()
  })

  test('rejects empty and message-free histories', () => {
    expect(buildPresentationTextHistory([])).toBeNull()
    expect(buildPresentationTextHistory([
      reasoning('reasoning-1', 'Plan'),
      usage('usage-1', 1),
      status('status-1', 'completed'),
    ])).toBeNull()
  })

  test.each(['completed', 'failed', 'interrupted', 'stopped'] as const)(
    'accepts the %s terminal state',
    (terminalState) => {
      const terminal = status('status-1', terminalState, { message: terminalState })
      const result = buildPresentationTextHistory([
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
