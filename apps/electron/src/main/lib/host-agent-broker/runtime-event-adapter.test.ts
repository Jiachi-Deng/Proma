import { describe, expect, test } from 'bun:test'

import {
  isAgentPresentationItem,
  type AgentRuntimeEvent,
} from '@proma/shared'

import type { HostAgentExecutionEvent } from './server'
import { CodexPresentationProjector } from '../agent-presentation/codex-presentation-projector'
import {
  HostAgentRuntimeEventAdapter,
  HostAgentRuntimeEventAdapterError,
} from './runtime-event-adapter'

describe('HostAgentRuntimeEventAdapter', () => {
  test('publishes deltas and persistent Presentation items with Host identities', () => {
    const events: HostAgentExecutionEvent[] = []
    const adapter = createAdapter(events)

    adapter.handle(runtimeEvent(1, 'run.started', { status: 'started' }))
    adapter.handle(itemEvent(2, 'message.delta', 'message-1', { delta: 'Hel' }))
    adapter.handle(itemEvent(3, 'message.delta', 'message-1', { delta: 'lo' }))
    adapter.handle(itemLifecycleEvent(4, 'item.completed', {
      type: 'agentMessage',
      id: 'message-1',
      text: 'Hello',
      phase: null,
      memoryCitation: null,
    }))
    adapter.handle(itemEvent(5, 'reasoning.summary.delta', 'reasoning-1', {
      delta: 'Plan',
      summaryIndex: 0,
    }))
    adapter.handle(itemLifecycleEvent(6, 'item.completed', {
      type: 'reasoning',
      id: 'reasoning-1',
      summary: ['Plan'],
      content: ['Private details'],
    }))

    expect(events.map(event => event.type)).toEqual([
      'message.delta',
      'message.delta',
      'presentation.item',
      'reasoning.delta',
      'presentation.item',
    ])
    expect(events[0]).toEqual({ type: 'message.delta', delta: 'Hel' })
    expect(events[1]).toEqual({ type: 'message.delta', delta: 'lo' })
    expect(events[3]).toEqual({ type: 'reasoning.delta', delta: 'Plan' })

    for (const event of events.filter(
      (candidate): candidate is Extract<HostAgentExecutionEvent, { type: 'presentation.item' }> => (
        candidate.type === 'presentation.item'
      ),
    )) {
      expect(isAgentPresentationItem(event.item)).toBe(true)
      expect(event.item.source.sessionId).toBe('host-runtime-session')
      expect(event.item.source.turnId).toBe('host-turn')
      expect('providerSessionId' in event.item.source).toBe(false)
      expect(event.item.durability).toBe('persistent')
    }
  })

  test('keeps tool details only inside validated Presentation items', () => {
    const events: HostAgentExecutionEvent[] = []
    const adapter = createAdapter(events)
    adapter.handle(runtimeEvent(1, 'run.started', { status: 'started' }))
    adapter.handle(itemLifecycleEvent(2, 'item.started', {
      type: 'commandExecution',
      id: 'command-1',
      command: '/bin/pwd',
      cwd: '/tmp/project',
      processId: null,
      source: 'agent',
      status: 'inProgress',
      commandActions: [],
      aggregatedOutput: null,
      exitCode: null,
      durationMs: null,
    }))

    expect(events).toHaveLength(1)
    expect(events[0]?.type).toBe('presentation.item')
    expect(events[0]).toMatchObject({
      type: 'presentation.item',
      item: { kind: 'tool', durability: 'transient' },
    })
  })

  test('does not expose run status, provider unknown, or user-message projections', () => {
    const events: HostAgentExecutionEvent[] = []
    const adapter = createAdapter(events)
    adapter.handle(runtimeEvent(1, 'run.started', { status: 'started' }))
    adapter.handle(providerEvent(2, 'provider.unknown', {
      method: 'future/private',
      params: { providerSessionId: 'must-not-cross' },
    }))
    adapter.handle(providerEvent(3, 'user.message', {
      method: 'proma/userMessage',
      params: { threadId: 'thread-private', text: 'already shown by module' },
    }, { providerSessionId: 'thread-private' }))
    adapter.handle(runtimeEvent(4, 'run.completed', { status: 'completed' }))

    expect(events).toEqual([])
  })

  test('fails closed on cross-session, cross-run, duplicate, missing, and non-Codex events', () => {
    const adapter = createAdapter([])
    adapter.handle(runtimeEvent(1, 'run.started', { status: 'started' }))

    expect(() => adapter.handle({
      ...runtimeEvent(2, 'provider.unknown', {}),
      sessionId: 'other-session',
    })).toThrow(HostAgentRuntimeEventAdapterError)

    const crossRun = createAdapter([])
    crossRun.handle(runtimeEvent(1, 'run.started', { status: 'started' }))
    expect(() => crossRun.handle({ ...runtimeEvent(2, 'provider.unknown', {}), runId: 'run-2' }))
      .toThrow('run identity')

    const duplicate = createAdapter([])
    duplicate.handle(runtimeEvent(1, 'run.started', { status: 'started' }))
    expect(() => duplicate.handle(runtimeEvent(1, 'run.started', { status: 'started' })))
      .toThrow('not contiguous')

    const missing = createAdapter([])
    expect(() => missing.handle(runtimeEvent(2, 'provider.unknown', {}))).toThrow('start at one')

    const wrongRuntime = createAdapter([])
    expect(() => wrongRuntime.handle({
      ...runtimeEvent(1, 'run.started', { status: 'started' }),
      runtime: 'claude-sdk',
    })).toThrow('envelope')
  })

  test('turns publisher rejection into a run failure signal', () => {
    const adapter = new HostAgentRuntimeEventAdapter({
      runtimeSessionId: 'host-runtime-session',
      hostTurnId: 'host-turn',
      publish: () => false,
      projector: new CodexPresentationProjector(),
    })
    adapter.handle(runtimeEvent(1, 'run.started', { status: 'started' }))

    expect(() => adapter.handle(itemEvent(2, 'message.delta', 'message-1', { delta: 'x' })))
      .toThrow('delivery was rejected')
  })

  test('reset allows a new contiguous run without retaining projection state', () => {
    const events: HostAgentExecutionEvent[] = []
    const adapter = createAdapter(events)
    adapter.handle(runtimeEvent(1, 'run.started', { status: 'started' }))
    adapter.handle(itemEvent(2, 'message.delta', 'same-item', { delta: 'first' }))
    adapter.reset()
    adapter.handle({ ...runtimeEvent(1, 'run.started', { status: 'started' }), runId: 'run-2' })
    adapter.handle({ ...itemEvent(2, 'message.delta', 'same-item', { delta: 'second' }), runId: 'run-2' })

    expect(events).toEqual([
      { type: 'message.delta', delta: 'first' },
      { type: 'message.delta', delta: 'second' },
    ])
  })
})

function createAdapter(events: HostAgentExecutionEvent[]): HostAgentRuntimeEventAdapter {
  return new HostAgentRuntimeEventAdapter({
    runtimeSessionId: 'host-runtime-session',
    hostTurnId: 'host-turn',
    publish: (event) => {
      events.push(event)
      return true
    },
    projector: new CodexPresentationProjector(),
  })
}

function runtimeEvent(
  sequence: number,
  type: string,
  payload: unknown,
): AgentRuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: `runtime-event-${sequence}`,
    runId: 'run-1',
    sequence,
    runtime: 'codex-app-server',
    sessionId: 'host-runtime-session',
    type,
    timestamp: 1_700_000_000_000 + sequence,
    payload,
  }
}

function providerEvent(
  sequence: number,
  type: string,
  payload: unknown,
  correlation: Partial<Pick<AgentRuntimeEvent, 'providerSessionId' | 'turnId' | 'itemId'>> = {},
): AgentRuntimeEvent {
  return { ...runtimeEvent(sequence, type, payload), ...correlation }
}

function itemEvent(
  sequence: number,
  type: string,
  itemId: string,
  rest: Record<string, unknown>,
): AgentRuntimeEvent {
  return providerEvent(sequence, type, {
    method: type === 'message.delta'
      ? 'item/agentMessage/delta'
      : type === 'reasoning.summary.delta'
        ? 'item/reasoning/summaryTextDelta'
        : 'item/reasoning/textDelta',
    params: {
      threadId: 'thread-private',
      turnId: 'turn-private',
      itemId,
      ...rest,
    },
  }, {
    providerSessionId: 'thread-private',
    turnId: 'turn-private',
    itemId,
  })
}

function itemLifecycleEvent(
  sequence: number,
  type: 'item.started' | 'item.completed',
  item: Record<string, unknown>,
): AgentRuntimeEvent {
  const timeKey = type === 'item.started' ? 'startedAtMs' : 'completedAtMs'
  return providerEvent(sequence, type, {
    method: type === 'item.started' ? 'item/started' : 'item/completed',
    params: {
      threadId: 'thread-private',
      turnId: 'turn-private',
      item,
      [timeKey]: 1_700_000_000_000 + sequence,
    },
  }, {
    providerSessionId: 'thread-private',
    turnId: 'turn-private',
    itemId: item.id as string,
  })
}
