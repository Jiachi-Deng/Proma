import { describe, expect, test } from 'bun:test'
import type {
  AgentMessage,
  AgentRuntimeBinding,
  AgentRuntimeEvent,
  AgentSendInput,
  PromaPermissionMode,
  RewindSessionResult,
} from '@proma/shared'
import type { SessionCallbacks } from '../../agent-orchestrator'
import {
  CLAUDE_RUNTIME_CAPABILITIES,
  ClaudeRuntimeController,
  type ClaudeRuntimeOrchestrator,
} from './claude-runtime-controller'

const input: AgentSendInput = {
  sessionId: 'session-1',
  userMessage: 'hello',
  channelId: 'channel-1',
}

const runtimeBinding: AgentRuntimeBinding = {
  schemaVersion: 1,
  kind: 'claude-sdk',
  profileId: 'claude-default',
  adapterVersion: 'adapter-v1',
  capabilitySetVersion: 'capabilities-v1',
  boundAt: 100,
  providerSessionId: 'sdk-session-1',
}

describe('ClaudeRuntimeController', () => {
  test('preserves the frozen legacy callback trace and emits observability events', async () => {
    const trace: unknown[] = []
    const orchestrator = createOrchestrator({
      async sendMessage(_input, callbacks) {
        callbacks.onRunStarted?.({ startedAt: 101 })
        callbacks.onTitleUpdated('Frozen title')
        callbacks.onComplete([{ id: 'message-1' } as AgentMessage], {
          stoppedByUser: false,
          startedAt: 101,
          resultSubtype: 'success',
          resultErrors: [],
          backgroundTasksPending: true,
        })
      },
    })
    const controller = createController(orchestrator)
    const callbacks: SessionCallbacks = {
      onRunStarted: (value) => trace.push(['started', value]),
      onTitleUpdated: (value) => trace.push(['title', value]),
      onError: (value) => trace.push(['error', value]),
      onComplete: (messages, options) => trace.push(['complete', messages, options]),
    }
    const events: AgentRuntimeEvent[] = []

    const result = await controller.runWithCallbacks(input, callbacks, (event) => {
      events.push(event)
    })

    expect(trace).toEqual([
      ['started', { startedAt: 101 }],
      ['title', 'Frozen title'],
      ['complete', [{ id: 'message-1' }], {
        stoppedByUser: false,
        startedAt: 101,
        resultSubtype: 'success',
        resultErrors: [],
        backgroundTasksPending: true,
      }],
    ])
    expect(events.map((event) => event.type)).toEqual(['run.started', 'run.completed'])
    expect(events.map((event) => event.sequence)).toEqual([1, 2])
    expect(result).toEqual({
      runId: 'run-1',
      sessionId: input.sessionId,
      runtimeBinding,
      status: 'completed',
    })
  })

  test('waits for event sink backpressure before entering the orchestrator', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let sendStarted = false
    const orchestrator = createOrchestrator({
      async sendMessage() {
        sendStarted = true
      },
    })
    const controller = createController(orchestrator)
    const run = controller.run(input, async (event) => {
      if (event.type === 'run.started') await gate
    })

    await Promise.resolve()
    expect(sendStarted).toBe(false)
    release()
    await run
    expect(sendStarted).toBe(true)
  })

  test('keeps the legacy queue UUID while the public contract returns void', async () => {
    const orchestrator = createOrchestrator({
      async queueMessage() {
        return 'queue-uuid'
      },
    })
    const controller = createController(orchestrator)
    const queued = { sessionId: input.sessionId, userMessage: 'next' }

    expect(await controller.queueMessage(queued)).toBe('queue-uuid')
    expect(await controller.queue(queued)).toBeUndefined()
  })

  test('maps stop, active state, permission, rewind, and dispose without changing semantics', async () => {
    const calls: unknown[] = []
    const orchestrator = createOrchestrator({
      stop(sessionId) { calls.push(['stop', sessionId]) },
      isActive(sessionId) {
        calls.push(['active', sessionId])
        return true
      },
      async updateSessionPermissionMode(sessionId, mode) {
        calls.push(['permission', sessionId, mode])
      },
      async rewindSession(sessionId, uuid) {
        calls.push(['rewind', sessionId, uuid])
        return { remainingMessages: 2 }
      },
      stopAll() { calls.push(['stopAll']) },
    })
    const controller = createController(orchestrator)

    await controller.stop(input.sessionId)
    expect(controller.isActive(input.sessionId)).toBe(true)
    await controller.updateSessionPermissionMode(input.sessionId, 'plan')
    expect(await controller.rewindSession(input.sessionId, 'assistant-1')).toEqual({
      remainingMessages: 2,
    })
    const firstDispose = controller.dispose()
    expect(calls.at(-1)).toEqual(['stopAll'])
    await Promise.all([firstDispose, controller.dispose()])

    expect(calls).toEqual([
      ['stop', input.sessionId],
      ['active', input.sessionId],
      ['permission', input.sessionId, 'plan'],
      ['rewind', input.sessionId, 'assistant-1'],
      ['stopAll'],
    ])
  })

  test('reports the complete Claude capability set and rejects non-Claude bindings', () => {
    const controller = createController(createOrchestrator())

    expect(controller.capabilities(runtimeBinding)).toEqual(CLAUDE_RUNTIME_CAPABILITIES)
    expect(() => controller.capabilities({
      ...runtimeBinding,
      kind: 'codex-app-server',
    })).toThrow(/claude-sdk/)
  })
})

function createController(orchestrator: ClaudeRuntimeOrchestrator): ClaudeRuntimeController {
  let eventId = 0
  return new ClaudeRuntimeController(orchestrator, {
    bindingForSession: () => runtimeBinding,
    createRunId: () => 'run-1',
    createEventId: () => `event-${++eventId}`,
    now: () => 200,
  })
}

function createOrchestrator(
  overrides: Partial<ClaudeRuntimeOrchestrator> = {},
): ClaudeRuntimeOrchestrator {
  return {
    async sendMessage() {},
    stop() {},
    async queueMessage() { return 'queue-default' },
    isActive() { return false },
    stopAll() {},
    async updateSessionPermissionMode(
      _sessionId: string,
      _mode: PromaPermissionMode,
    ) {},
    async rewindSession(): Promise<RewindSessionResult> {
      return { remainingMessages: 0 }
    },
    ...overrides,
  }
}
