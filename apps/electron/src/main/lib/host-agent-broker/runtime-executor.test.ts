import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type {
  AgentRunResult,
  AgentRuntimeBinding,
  AgentRuntimeEvent,
  AgentRuntimeEventSink,
  AgentSendInput,
  HostAgentTurnSnapshot,
} from '@proma/shared'

import type { ModuleGrantView } from './module-grant'
import { CodexPresentationProjector } from '../agent-presentation/codex-presentation-projector'
import {
  HostAgentRuntimeExecutor,
  type HostAgentRuntimeBridge,
} from './runtime-executor'
import { HostRuntimeSessionRegistry } from './runtime-session-registry'
import type {
  HostAgentExecutionEvent,
  HostAgentExecutionSession,
} from './server'

const tempDirs: string[] = []
const registries: HostRuntimeSessionRegistry[] = []

afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose()
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true })
})

describe('HostAgentRuntimeExecutor', () => {
  test('advertises only public Codex model capabilities without profile identity', async () => {
    const fixture = createFixture()
    const capabilities = await fixture.executor.capabilities({ grant: fixture.grant })

    expect(capabilities).toEqual({
      schemaVersion: 1,
      runtimes: [{
        runtime: 'codex-app-server',
        modelIds: ['gpt-5.4'],
        capabilities: {
          messageDelta: true,
          reasoningDelta: true,
          presentationItems: true,
          interrupt: true,
        },
      }],
    })
    expect(JSON.stringify(capabilities)).not.toContain('profile-private')
  })

  test('creates a private registry binding and completes a streamed turn', async () => {
    const fixture = createFixture()
    const session = await fixture.createSession()
    const events: HostAgentExecutionEvent[] = []
    session.startTurn({
      turn: turnSnapshot(),
      message: 'Inspect this workspace.',
      publish: event => {
        events.push(event)
        return true
      },
    })
    await fixture.bridge.waitForRuns()

    expect(events.map(event => event.type)).toEqual([
      'turn.started',
      'message.delta',
      'presentation.item',
      'turn.completed',
    ])
    expect(fixture.bridge.inputs).toEqual([{
      sessionId: 'host-session',
      userMessage: 'Inspect this workspace.',
      channelId: 'host-agent',
      modelId: 'gpt-5.4',
      triggeredBy: 'user',
    }])
    expect(fixture.registry.bindingFor('host-session').profileId).toBe('profile-private')
    await session.dispose()
    expect(fixture.bridge.releaseCalls).toEqual(['host-session'])
    expect(fixture.registry.get('host-session')).toBeUndefined()
  })

  test('rejects unsupported runtime/model and invalid bridge bindings', async () => {
    const fixture = createFixture()
    await expect(fixture.executor.createSession(fixture.createInput({
      runtime: 'claude-sdk',
    }))).rejects.toThrow('unavailable')
    await expect(fixture.executor.createSession(fixture.createInput({
      modelId: 'gpt-other',
    }))).rejects.toThrow('unavailable')

    fixture.bridge.nextBinding = { ...binding(), providerSessionId: 'thread-reuse' }
    await expect(fixture.executor.createSession(fixture.createInput()))
      .rejects.toThrow('invalid binding')

    fixture.bridge.nextBinding = {
      ...binding(),
      capabilitySetVersion: 'codex-read-only-v1',
    }
    await expect(fixture.executor.createSession(fixture.createInput()))
      .rejects.toThrow('invalid binding')
  })

  test('maps failed and stopped results without exposing provider errors', async () => {
    const failed = createFixture()
    failed.bridge.nextResult = 'failed'
    const failedSession = await failed.createSession()
    const failedEvents: HostAgentExecutionEvent[] = []
    failedSession.startTurn(turnInput(failedEvents))
    await failed.bridge.waitForRuns()
    expect(failedEvents.at(-1)).toEqual({ type: 'turn.failed', retryable: false })
    expect(JSON.stringify(failedEvents)).not.toContain('provider-private-error')

    const stopped = createFixture()
    stopped.bridge.nextResult = 'stopped'
    const stoppedSession = await stopped.createSession()
    const stoppedEvents: HostAgentExecutionEvent[] = []
    stoppedSession.startTurn(turnInput(stoppedEvents))
    await stopped.bridge.waitForRuns()
    expect(stoppedEvents.at(-1)).toEqual({ type: 'turn.interrupted' })
  })

  test('interrupts only its active turn and disposal waits for the run', async () => {
    const fixture = createFixture()
    fixture.bridge.pauseRun = true
    const session = await fixture.createSession()
    const events: HostAgentExecutionEvent[] = []
    session.startTurn(turnInput(events))
    await fixture.bridge.waitUntilStarted()

    await expect(session.interrupt({ turn: { ...turnSnapshot(), turnId: 'wrong' } }))
      .rejects.toThrow('not active')
    await session.interrupt({ turn: { ...turnSnapshot(), state: 'running' } })
    expect(fixture.bridge.stopCalls).toEqual(['host-session'])
    fixture.bridge.releaseRun('stopped')
    await session.dispose()
    expect(fixture.registry.get('host-session')).toBeUndefined()
  })

  test('rejects a second active turn before calling the bridge again', async () => {
    const fixture = createFixture()
    fixture.bridge.pauseRun = true
    const session = await fixture.createSession()
    session.startTurn(turnInput([]))
    await fixture.bridge.waitUntilStarted()

    expect(() => session.startTurn({
      ...turnInput([]),
      turn: { ...turnSnapshot(), turnId: 'turn-2' },
    })).toThrow('active turn')
    expect(fixture.bridge.inputs).toHaveLength(1)
    fixture.bridge.releaseRun('completed')
    await fixture.bridge.waitForRuns()
  })

  test('does not start a run when disposal wins the pre-run microtask race', async () => {
    const fixture = createFixture()
    const session = await fixture.createSession()
    session.startTurn(turnInput([]))
    await session.dispose()

    expect(fixture.bridge.inputs).toEqual([])
    expect(fixture.bridge.stopCalls).toEqual([])
    expect(fixture.bridge.releaseCalls).toEqual(['host-session'])
    expect(fixture.registry.get('host-session')).toBeUndefined()
  })

  test('fails a turn when the Runtime result binding changes identity', async () => {
    const fixture = createFixture()
    const session = await fixture.createSession()
    fixture.bridge.nextBinding = { ...binding(), profileId: 'other-private-profile' }
    const events: HostAgentExecutionEvent[] = []
    session.startTurn(turnInput(events))
    await fixture.bridge.waitForRuns()

    expect(events.at(-1)).toEqual({ type: 'turn.failed', retryable: true })
  })

  test('turns adapter or bridge rejection into a generic retryable failure', async () => {
    const fixture = createFixture()
    fixture.bridge.emitInvalidSequence = true
    const session = await fixture.createSession()
    const events: HostAgentExecutionEvent[] = []
    session.startTurn(turnInput(events))
    await fixture.bridge.waitForRuns()

    expect(events.at(-1)).toEqual({ type: 'turn.failed', retryable: true })
  })
})

class FakeBridge implements HostAgentRuntimeBridge {
  readonly inputs: AgentSendInput[] = []
  readonly stopCalls: string[] = []
  readonly releaseCalls: string[] = []
  nextBinding: AgentRuntimeBinding = binding()
  nextResult: AgentRunResult['status'] = 'completed'
  pauseRun = false
  emitInvalidSequence = false
  private active = new Set<string>()
  private runs: Promise<AgentRunResult>[] = []
  private startedResolvers: Array<() => void> = []
  private release?: (status: AgentRunResult['status']) => void

  availability() {
    return { modelIds: ['gpt-5.4'] }
  }

  createBinding(): AgentRuntimeBinding {
    return { ...this.nextBinding }
  }

  run(input: AgentSendInput, sink: AgentRuntimeEventSink): Promise<AgentRunResult> {
    this.inputs.push(structuredClone(input))
    this.active.add(input.sessionId)
    const execution = (async () => {
      await sink(runtimeEvent(input.sessionId, 1, 'run.started', { status: 'started' }))
      await sink(itemEvent(input.sessionId, this.emitInvalidSequence ? 3 : 2, 'message.delta', {
        delta: 'Hello',
      }))
      await sink(itemCompletedEvent(input.sessionId, this.emitInvalidSequence ? 4 : 3))
      for (const resolve of this.startedResolvers.splice(0)) resolve()
      const status = this.pauseRun
        ? await new Promise<AgentRunResult['status']>(resolve => { this.release = resolve })
        : this.nextResult
      return {
        runId: 'run-private',
        sessionId: input.sessionId,
        runtimeBinding: { ...this.nextBinding },
        status,
        ...(status === 'failed' ? { error: 'provider-private-error' } : {}),
      }
    })().finally(() => this.active.delete(input.sessionId))
    this.runs.push(execution)
    return execution
  }

  stop(sessionId: string): Promise<void> {
    this.stopCalls.push(sessionId)
    return Promise.resolve()
  }

  isActive(sessionId: string): boolean {
    return this.active.has(sessionId)
  }

  releaseSession(sessionId: string): void {
    if (this.active.has(sessionId)) throw new Error('cannot release active session')
    this.releaseCalls.push(sessionId)
  }

  waitUntilStarted(): Promise<void> {
    if (this.inputs.length > 0) return Promise.resolve()
    return new Promise(resolve => this.startedResolvers.push(resolve))
  }

  releaseRun(status: AgentRunResult['status']): void {
    const release = this.release
    this.release = undefined
    release?.(status)
  }

  async waitForRuns(): Promise<void> {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.allSettled([...this.runs])
  }
}

function createFixture() {
  const baseDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'proma-host-runtime-executor-')))
  tempDirs.push(baseDir)
  const workspaceRoot = path.join(baseDir, 'workspace')
  mkdirSync(workspaceRoot, { mode: 0o700 })
  const registry = new HostRuntimeSessionRegistry()
  registries.push(registry)
  const bridge = new FakeBridge()
  const executor = new HostAgentRuntimeExecutor({
    bridge,
    registry,
    createProjector: () => new CodexPresentationProjector(),
  })
  const grant: ModuleGrantView = Object.freeze({
    grantId: 'grant-1',
    moduleId: 'open-design',
    lifecycleId: 'process-1',
    allowedMethods: Object.freeze([
      'capabilities',
      'session-create',
      'turn-create',
      'events-read',
      'turn-interrupt',
      'session-delete',
    ] as const),
    workspaceRoots: Object.freeze([workspaceRoot]),
  })
  const createInput = (overrides: Partial<{
    runtime: 'claude-sdk' | 'codex-app-server'
    modelId: string
  }> = {}) => ({
    grant,
    session: {
      schemaVersion: 1 as const,
      sessionId: 'host-session',
      runtime: overrides.runtime ?? 'codex-app-server' as const,
      modelId: overrides.modelId ?? 'gpt-5.4',
      workspaceRoot,
      state: 'active' as const,
      createdAt: 100,
    },
  })
  return {
    bridge,
    executor,
    grant,
    registry,
    createInput,
    createSession: (): Promise<HostAgentExecutionSession> => executor.createSession(createInput()),
  }
}

function binding(): AgentRuntimeBinding {
  return {
    schemaVersion: 1,
    kind: 'codex-app-server',
    profileId: 'profile-private',
    binaryVersion: '0.139.0',
    protocolVersion: '0.139.0',
    adapterVersion: 'codex-app-server-v1',
    capabilitySetVersion: 'codex-workspace-write-v2',
    boundAt: 100,
  }
}

function turnSnapshot(): HostAgentTurnSnapshot {
  return {
    schemaVersion: 1,
    sessionId: 'host-session',
    turnId: 'turn-1',
    state: 'accepted',
    createdAt: 110,
    updatedAt: 110,
  }
}

function turnInput(events: HostAgentExecutionEvent[]): {
  turn: HostAgentTurnSnapshot
  message: string
  publish: (event: HostAgentExecutionEvent) => boolean
} {
  return {
    turn: turnSnapshot(),
    message: 'Inspect this workspace.',
    publish: (event) => {
      events.push(event)
      return true
    },
  }
}

function runtimeEvent(
  sessionId: string,
  sequence: number,
  type: string,
  payload: unknown,
): AgentRuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: `event-${sequence}`,
    runId: 'run-private',
    sequence,
    runtime: 'codex-app-server',
    sessionId,
    type,
    timestamp: 1_700_000_000_000 + sequence,
    payload,
  }
}

function itemEvent(
  sessionId: string,
  sequence: number,
  type: string,
  rest: Record<string, unknown>,
): AgentRuntimeEvent {
  return {
    ...runtimeEvent(sessionId, sequence, type, {
      method: 'item/agentMessage/delta',
      params: {
        threadId: 'thread-private',
        turnId: 'turn-private',
        itemId: 'message-private',
        ...rest,
      },
    }),
    providerSessionId: 'thread-private',
    turnId: 'turn-private',
    itemId: 'message-private',
  }
}

function itemCompletedEvent(sessionId: string, sequence: number): AgentRuntimeEvent {
  return {
    ...runtimeEvent(sessionId, sequence, 'item.completed', {
      method: 'item/completed',
      params: {
        threadId: 'thread-private',
        turnId: 'turn-private',
        item: {
          type: 'agentMessage',
          id: 'message-private',
          text: 'Hello',
          phase: null,
          memoryCitation: null,
        },
        completedAtMs: 1_700_000_000_000 + sequence,
      },
    }),
    providerSessionId: 'thread-private',
    turnId: 'turn-private',
    itemId: 'message-private',
  }
}
