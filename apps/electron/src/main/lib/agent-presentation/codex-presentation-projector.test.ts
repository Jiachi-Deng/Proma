import { describe, expect, test } from 'bun:test'
import {
  isAgentPresentationItem,
  type AgentPresentationItem,
  type AgentRuntimeEvent,
} from '@proma/shared'
import { PHASE_4A_DISPLAY_EVENTS } from '../agent-runtimes/codex/__fixtures__/phase-4a-display'
import { CodexCompatProjector } from '../agent-runtimes/codex/codex-compat-projector'
import { CodexPresentationProjector } from './codex-presentation-projector'

const METHOD_BY_TYPE: Readonly<Record<string, string>> = {
  'user.message': 'proma/userMessage',
  'turn.started': 'turn/started',
  'turn.completed': 'turn/completed',
  'message.delta': 'item/agentMessage/delta',
  'reasoning.delta': 'item/reasoning/textDelta',
  'reasoning.summary.delta': 'item/reasoning/summaryTextDelta',
  'item.started': 'item/started',
  'item.completed': 'item/completed',
  'command.output.delta': 'item/commandExecution/outputDelta',
  'file_change.patch.updated': 'item/fileChange/patchUpdated',
  'tool.progress': 'item/mcpToolCall/progress',
  'usage.updated': 'thread/tokenUsage/updated',
  'provider.unknown': 'future/notification',
}

function providerEvent(
  sequence: number,
  type: string,
  params: unknown,
  correlation: {
    providerSessionId?: string
    turnId?: string
    itemId?: string
  } = {},
  overrides: Partial<AgentRuntimeEvent> = {},
): AgentRuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: 'event-' + sequence,
    runId: 'run-1',
    sequence,
    runtime: 'codex-app-server',
    sessionId: 'session-1',
    ...(correlation.providerSessionId === undefined
      ? {}
      : { providerSessionId: correlation.providerSessionId }),
    ...(correlation.turnId === undefined ? {} : { turnId: correlation.turnId }),
    ...(correlation.itemId === undefined ? {} : { itemId: correlation.itemId }),
    type,
    timestamp: 1_700_000_000_000 + sequence,
    payload: {
      method: METHOD_BY_TYPE[type] ?? 'unsupported',
      params,
    },
    ...overrides,
  }
}

function itemEvent(
  sequence: number,
  type: string,
  itemId: string,
  rest: Record<string, unknown>,
  overrides: Partial<AgentRuntimeEvent> = {},
): AgentRuntimeEvent {
  return providerEvent(sequence, type, {
    threadId: 'thread-1',
    turnId: 'turn-1',
    itemId,
    ...rest,
  }, {
    providerSessionId: 'thread-1',
    turnId: 'turn-1',
    itemId,
  }, overrides)
}

function itemLifecycleEvent(
  sequence: number,
  type: 'item.started' | 'item.completed',
  item: Record<string, unknown>,
  overrides: Partial<AgentRuntimeEvent> = {},
): AgentRuntimeEvent {
  const timeKey = type === 'item.started' ? 'startedAtMs' : 'completedAtMs'
  return providerEvent(sequence, type, {
    threadId: 'thread-1',
    turnId: 'turn-1',
    item,
    [timeKey]: 1_700_000_000_000 + sequence,
  }, {
    providerSessionId: 'thread-1',
    turnId: 'turn-1',
    itemId: item.id as string,
  }, overrides)
}

function lifecycleEvent(
  sequence: number,
  type: 'run.started' | 'run.completed' | 'run.stopped' | 'run.failed',
  error?: string,
): AgentRuntimeEvent {
  const status = type.slice('run.'.length)
  return {
    schemaVersion: 1,
    eventId: 'lifecycle-' + sequence,
    runId: 'run-1',
    sequence,
    runtime: 'codex-app-server',
    sessionId: 'session-1',
    type,
    timestamp: 1_700_000_000_000 + sequence,
    payload: error === undefined ? { status } : { status, error },
  }
}

function one(
  projector: CodexPresentationProjector,
  event: AgentRuntimeEvent,
): AgentPresentationItem {
  const items = projector.project(event)
  expect(items).toHaveLength(1)
  expect(isAgentPresentationItem(items[0])).toBe(true)
  return items[0]!
}

function usageSnapshot(outputTokens: number): Record<string, unknown> {
  return {
    total: {
      totalTokens: 150,
      inputTokens: 100,
      cachedInputTokens: 20,
      outputTokens,
      reasoningOutputTokens: 10,
    },
    last: {
      totalTokens: 60,
      inputTokens: 40,
      cachedInputTokens: 10,
      outputTokens: 20,
      reasoningOutputTokens: 5,
    },
    modelContextWindow: 258_400,
  }
}

describe('CodexPresentationProjector', () => {
  test('projects controller lifecycle payloads directly and user.message through its exact method', () => {
    const projector = new CodexPresentationProjector()
    const started = one(projector, lifecycleEvent(1, 'run.started'))
    const user = one(projector, providerEvent(2, 'user.message', {
      threadId: 'thread-1',
      text: 'Explain this repository',
    }, { providerSessionId: 'thread-1' }))
    const failed = one(projector, lifecycleEvent(3, 'run.failed', 'Provider failed'))

    expect(started).toMatchObject({
      kind: 'status',
      durability: 'transient',
      scope: 'run',
      state: 'started',
      source: {
        runtime: 'codex-app-server',
        sessionId: 'session-1',
        runId: 'run-1',
        eventId: 'lifecycle-1',
        sequence: 1,
      },
    })
    expect(failed).toMatchObject({
      kind: 'status',
      durability: 'persistent',
      scope: 'run',
      state: 'failed',
      message: 'Provider failed',
    })
    expect(failed.id).toBe(started.id)
    expect(user).toMatchObject({
      kind: 'message',
      durability: 'persistent',
      role: 'user',
      state: 'completed',
      text: 'Explain this repository',
      source: {
        providerSessionId: 'thread-1',
        eventId: 'event-2',
        sequence: 2,
      },
    })

    const wrappedLifecycle = providerEvent(1, 'run.started', {}, {})
    expect(new CodexPresentationProjector().project(wrappedLifecycle)).toEqual([])
    expect(new CodexPresentationProjector().project({
      ...providerEvent(1, 'user.message', {
        threadId: 'thread-1',
        text: 'wrong shape',
      }, { providerSessionId: 'thread-1' }),
      payload: { status: 'started' },
    })).toEqual([])
  })

  test('accumulates assistant and reasoning deltas before persistent completion with one ID', () => {
    const projector = new CodexPresentationProjector()
    const first = one(projector, itemEvent(1, 'message.delta', 'message-1', {
      delta: 'Hel',
    }))
    const second = one(projector, itemEvent(2, 'message.delta', 'message-1', {
      delta: 'lo',
    }))
    const completed = one(projector, itemLifecycleEvent(3, 'item.completed', {
      type: 'agentMessage',
      id: 'message-1',
      text: 'Hello!',
      phase: null,
      memoryCitation: null,
    }))

    expect(first).toMatchObject({
      kind: 'message',
      durability: 'transient',
      role: 'assistant',
      text: 'Hel',
      state: 'streaming',
    })
    expect(second).toMatchObject({ text: 'Hello', state: 'streaming' })
    expect(completed).toMatchObject({
      durability: 'persistent',
      text: 'Hello!',
      state: 'completed',
    })
    expect(second.id).toBe(first.id)
    expect(completed.id).toBe(first.id)

    const summaryOne = one(projector, itemEvent(
      4,
      'reasoning.summary.delta',
      'reasoning-1',
      { delta: 'Plan', summaryIndex: 0 },
    ))
    const summaryTwo = one(projector, itemEvent(
      5,
      'reasoning.summary.delta',
      'reasoning-1',
      { delta: 'ning', summaryIndex: 0 },
    ))
    const reasoningCompleted = one(projector, itemLifecycleEvent(6, 'item.completed', {
      type: 'reasoning',
      id: 'reasoning-1',
      summary: ['Provider summary'],
      content: ['Provider raw reasoning'],
    }))

    expect(summaryOne).toMatchObject({ kind: 'reasoning', text: 'Plan', summary: true })
    expect(summaryTwo).toMatchObject({ text: 'Planning', summary: true })
    expect(reasoningCompleted).toMatchObject({
      durability: 'persistent',
      text: 'Provider summary',
      summary: true,
      state: 'completed',
    })
    expect(reasoningCompleted.id).toBe(summaryOne.id)
  })

  test('rejects hostile reasoning arrays before attempting a joined allocation', () => {
    const projector = new CodexPresentationProjector()
    const chunk = 'hostile-reasoning-chunk:' + 'x'.repeat(64 * 1024)
    const hostileSummary = new Array<string>(50_000).fill(chunk)
    const originalJoin = Array.prototype.join
    let attemptedHostileJoin = false
    let projected: AgentPresentationItem[] = []

    Array.prototype.join = function (this: unknown[], separator?: string): string {
      if (this.length === hostileSummary.length && this[0] === chunk) {
        attemptedHostileJoin = true
        throw new Error('oversized reasoning array reached join')
      }
      return originalJoin.call(this, separator)
    }
    try {
      projected = projector.project(itemLifecycleEvent(1, 'item.completed', {
        type: 'reasoning',
        id: 'hostile-reasoning',
        summary: hostileSummary,
        content: [],
      }))
    } finally {
      Array.prototype.join = originalJoin
    }

    expect(projected).toEqual([])
    expect(attemptedHostileJoin).toBe(false)
    expect(projector.hasState()).toBe(false)
  })

  test('replays deterministically and preserves progress omitted by SDK compatibility projection', () => {
    const projectPresentation = (): AgentPresentationItem[] => {
      const projector = new CodexPresentationProjector()
      return PHASE_4A_DISPLAY_EVENTS.flatMap(event => projector.project(event))
    }
    const first = projectPresentation()
    const second = projectPresentation()
    const compat = new CodexCompatProjector()
    const compatProjection = PHASE_4A_DISPLAY_EVENTS.flatMap(event => compat.project(event))

    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
    expect(first.every(isAgentPresentationItem)).toBe(true)
    expect(JSON.stringify(compatProjection)).not.toContain('partial')
    expect(JSON.stringify(compatProjection)).not.toContain('Reading issue')

    const command = first.filter(item => item.source.itemId === 'command-display')
    const mcp = first.filter(item => item.source.itemId === 'mcp-display')
    expect(command.map(item => item.kind === 'tool' ? item.state : null)).toEqual([
      'started',
      'progress',
      'completed',
    ])
    expect(command[1]).toMatchObject({
      kind: 'tool',
      durability: 'transient',
      progressText: 'partial',
    })
    expect(new Set(command.map(item => item.id)).size).toBe(1)
    expect(mcp[1]).toMatchObject({
      kind: 'tool',
      durability: 'transient',
      progressText: 'Reading issue',
    })
    expect(new Set(mcp.map(item => item.id)).size).toBe(1)
    expect(first.some(item => item.source.sequence === 13)).toBe(false)
    expect(first.some(item => item.source.sequence === 14)).toBe(false)
  })

  test('projects file changes, transient usage, persistent turn usage, and turn status', () => {
    const projector = new CodexPresentationProjector()
    const turnStarted = one(projector, providerEvent(1, 'turn.started', {
      threadId: 'thread-1',
      turn: { id: 'turn-1', status: 'inProgress' },
    }, { providerSessionId: 'thread-1', turnId: 'turn-1' }))

    const initialChanges = [{
      path: 'src/old.ts',
      kind: { type: 'update', move_path: null },
      diff: '@@ -1 +1 @@\n-old\n+new',
    }]
    const movedChanges = [{
      path: 'src/old.ts',
      kind: { type: 'update', move_path: 'src/new.ts' },
      diff: '@@ -1 +1 @@',
    }]
    const fileStarted = one(projector, itemLifecycleEvent(2, 'item.started', {
      type: 'fileChange',
      id: 'file-1',
      changes: initialChanges,
      status: 'inProgress',
    }))
    const fileProgress = one(projector, itemEvent(
      3,
      'file_change.patch.updated',
      'file-1',
      { changes: movedChanges },
    ))
    const fileCompleted = one(projector, itemLifecycleEvent(4, 'item.completed', {
      type: 'fileChange',
      id: 'file-1',
      changes: movedChanges,
      status: 'completed',
    }))
    expect(fileProgress).toMatchObject({
      kind: 'fileChange',
      state: 'progress',
      changes: [{
        path: 'src/old.ts',
        operation: 'move',
        movePath: 'src/new.ts',
      }],
    })
    expect(fileStarted.id).toBe(fileProgress.id)
    expect(fileCompleted.id).toBe(fileProgress.id)

    const transientUsage = one(projector, providerEvent(5, 'usage.updated', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      tokenUsage: usageSnapshot(50),
    }, { providerSessionId: 'thread-1', turnId: 'turn-1' }))
    const terminal = projector.project(providerEvent(6, 'turn.completed', {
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
    }, { providerSessionId: 'thread-1', turnId: 'turn-1' }))

    expect(terminal).toHaveLength(2)
    const persistentUsage = terminal.find(item => item.kind === 'usage')
    const turnCompleted = terminal.find(item => item.kind === 'status')
    expect(transientUsage).toMatchObject({
      kind: 'usage',
      durability: 'transient',
      total: {
        outputTokens: 50,
        reasoningTokens: 10,
      },
      last: {
        outputTokens: 20,
        reasoningTokens: 5,
      },
      modelContextWindow: 258_400,
    })
    expect(persistentUsage).toMatchObject({
      kind: 'usage',
      durability: 'persistent',
    })
    expect(persistentUsage?.id).toBe(transientUsage.id)
    expect(turnCompleted).toMatchObject({
      kind: 'status',
      durability: 'persistent',
      scope: 'turn',
      state: 'completed',
    })
    expect(turnCompleted?.id).toBe(turnStarted.id)
  })

  test('fails closed for unknown, malformed, mismatched, orphaned, and out-of-order facts', () => {
    const projector = new CodexPresentationProjector()
    expect(projector.project(providerEvent(
      1,
      'provider.unknown',
      { future: true },
      { providerSessionId: 'thread-1', turnId: 'turn-1' },
    ))).toEqual([])
    expect(projector.hasState()).toBe(false)

    const first = one(projector, itemEvent(10, 'message.delta', 'message-1', {
      delta: 'A',
    }))
    expect(projector.project(itemEvent(9, 'message.delta', 'message-1', {
      delta: 'out of order',
    }))).toEqual([])
    expect(projector.project(itemEvent(11, 'message.delta', 'message-1', {
      delta: 'wrong method',
    }, {
      payload: {
        method: 'item/reasoning/textDelta',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          itemId: 'message-1',
          delta: 'wrong method',
        },
      },
    }))).toEqual([])
    const recovered = one(projector, itemEvent(11, 'message.delta', 'message-1', {
      delta: 'B',
    }))
    expect(recovered).toMatchObject({ text: 'AB' })

    const completed = one(projector, itemLifecycleEvent(12, 'item.completed', {
      type: 'agentMessage',
      id: 'message-1',
      text: 'AB',
    }))
    expect(completed.id).toBe(first.id)
    expect(projector.project(itemEvent(13, 'message.delta', 'message-1', {
      delta: 'late',
    }))).toEqual([])

    expect(projector.project(itemEvent(14, 'command.output.delta', 'orphan-command', {
      delta: 'orphan',
    }))).toEqual([])
    expect(projector.project(itemLifecycleEvent(15, 'item.completed', {
      type: 'webSearch',
      id: 'orphan-web',
      query: 'orphan',
      action: null,
    }))).toEqual([])

    const malformedStart = itemLifecycleEvent(16, 'item.started', {
      type: 'commandExecution',
      id: 'command-1',
      command: 'pwd',
      cwd: '/workspace',
      status: 'inProgress',
    })
    expect(projector.project({
      ...malformedStart,
      payload: {
        method: 'item/started',
        params: {
          threadId: 'thread-1',
          turnId: 'turn-1',
          item: {
            type: 'commandExecution',
            id: 'command-1',
            command: 'pwd',
            cwd: '/workspace',
            status: 'inProgress',
          },
          startedAtMs: 1,
          unexpected: true,
        },
      },
    })).toEqual([])
    expect(one(projector, malformedStart)).toMatchObject({
      kind: 'tool',
      state: 'started',
    })

    const wrongRuntime = {
      ...itemEvent(17, 'message.delta', 'wrong-runtime', { delta: 'ignored' }),
      runtime: 'claude-sdk',
    } as AgentRuntimeEvent
    expect(projector.project(wrongRuntime)).toEqual([])
    expect(projector.project(new Proxy(
      itemEvent(18, 'message.delta', 'proxy', { delta: 'ignored' }),
      {},
    ))).toEqual([])
  })

  test('bounds item lifecycle state with deterministic FIFO eviction', () => {
    const projector = new CodexPresentationProjector()
    for (let index = 0; index < 257; index += 1) {
      const itemId = 'command-' + index
      expect(projector.project(itemLifecycleEvent(index + 1, 'item.started', {
        type: 'commandExecution',
        id: itemId,
        command: 'printf ' + index,
        cwd: '/workspace',
        status: 'inProgress',
      }))).toHaveLength(1)
    }

    expect(projector.project(itemEvent(258, 'command.output.delta', 'command-0', {
      delta: 'evicted',
    }))).toEqual([])
    expect(one(projector, itemEvent(259, 'command.output.delta', 'command-256', {
      delta: 'retained',
    }))).toMatchObject({
      kind: 'tool',
      state: 'progress',
      progressText: 'retained',
    })
  })
})
