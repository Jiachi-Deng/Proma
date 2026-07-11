import {
  HOST_AGENT_API_SCHEMA_VERSION,
  isAgentRuntimeBinding,
  isHostAgentCapabilitiesResponse,
  type AgentRunResult,
  type AgentRuntimeBinding,
  type AgentRuntimeEventSink,
  type AgentSendInput,
  type HostAgentCapabilitiesResponse,
} from '@proma/shared'

import { CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION } from '../agent-runtimes/codex/codex-runtime-controller'
import {
  HostAgentRuntimeEventAdapter,
  type HostAgentPresentationProjector,
} from './runtime-event-adapter'
import {
  HostRuntimeSessionRegistry,
} from './runtime-session-registry'
import type {
  HostAgentBrokerExecutor,
  HostAgentExecutionInterruptInput,
  HostAgentExecutionSession,
  HostAgentExecutionStartTurnInput,
  HostAgentExecutorCapabilitiesInput,
  HostAgentExecutorCreateSessionInput,
} from './server'

export interface HostAgentRuntimeAvailability {
  readonly modelIds: readonly string[]
}

export interface HostAgentRuntimeBridge {
  availability(): HostAgentRuntimeAvailability | Promise<HostAgentRuntimeAvailability>
  createBinding(input: HostAgentExecutorCreateSessionInput):
    | AgentRuntimeBinding
    | Promise<AgentRuntimeBinding>
  run(input: AgentSendInput, sink: AgentRuntimeEventSink): Promise<AgentRunResult>
  stop(sessionId: string): Promise<void>
  isActive(sessionId: string): boolean
  releaseSession(sessionId: string): void
}

export interface HostAgentRuntimeExecutorOptions {
  readonly bridge: HostAgentRuntimeBridge
  readonly registry: HostRuntimeSessionRegistry
  readonly createProjector: () => HostAgentPresentationProjector
}

/** Codex-only Phase 6 executor; profile and credential identity never enter wire DTOs. */
export class HostAgentRuntimeExecutor implements HostAgentBrokerExecutor {
  private readonly bridge: HostAgentRuntimeBridge
  private readonly registry: HostRuntimeSessionRegistry
  private readonly createProjector: () => HostAgentPresentationProjector

  constructor(options: HostAgentRuntimeExecutorOptions) {
    if (!options || typeof options !== 'object') throw new TypeError('Host Runtime executor options are required')
    if (!isBridge(options.bridge)) throw new TypeError('Host Runtime bridge is required')
    if (!(options.registry instanceof HostRuntimeSessionRegistry)) {
      throw new TypeError('Host Runtime session registry is required')
    }
    if (typeof options.createProjector !== 'function') {
      throw new TypeError('Host Runtime projector factory is required')
    }
    this.bridge = options.bridge
    this.registry = options.registry
    this.createProjector = options.createProjector
  }

  async capabilities(
    _input: HostAgentExecutorCapabilitiesInput,
  ): Promise<HostAgentCapabilitiesResponse> {
    const availability = snapshotAvailability(await this.bridge.availability())
    const response: HostAgentCapabilitiesResponse = Object.freeze({
      schemaVersion: HOST_AGENT_API_SCHEMA_VERSION,
      runtimes: Object.freeze([Object.freeze({
        runtime: 'codex-app-server' as const,
        modelIds: availability.modelIds,
        capabilities: Object.freeze({
          messageDelta: true,
          reasoningDelta: true,
          presentationItems: true,
          interrupt: true,
        }),
      })]),
    })
    if (!isHostAgentCapabilitiesResponse(response)) {
      throw new Error('Host Runtime capabilities are invalid')
    }
    return response
  }

  async createSession(
    input: HostAgentExecutorCreateSessionInput,
  ): Promise<HostAgentExecutionSession> {
    const availability = snapshotAvailability(await this.bridge.availability())
    if (
      input.session.runtime !== 'codex-app-server'
      || !availability.modelIds.includes(input.session.modelId)
    ) {
      throw new Error('Requested Host Runtime or model is unavailable')
    }

    const binding = await this.bridge.createBinding(input)
    if (!isAgentRuntimeBinding(binding)
      || binding.kind !== 'codex-app-server'
      || binding.capabilitySetVersion !== CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION
      || binding.providerSessionId !== undefined) {
      throw new Error('Host Runtime bridge returned an invalid binding')
    }

    const record = await this.registry.register({
      sessionId: input.session.sessionId,
      grantId: input.grant.grantId,
      moduleId: input.grant.moduleId,
      lifecycleId: input.grant.lifecycleId,
      workspaceRoot: input.session.workspaceRoot,
      modelId: input.session.modelId,
      binding,
    })
    return new RuntimeExecutionSession({
      bridge: this.bridge,
      registry: this.registry,
      sessionId: record.sessionId,
      modelId: record.modelId,
      createProjector: this.createProjector,
    })
  }
}

interface RuntimeExecutionSessionOptions {
  readonly bridge: HostAgentRuntimeBridge
  readonly registry: HostRuntimeSessionRegistry
  readonly sessionId: string
  readonly modelId: string
  readonly createProjector: () => HostAgentPresentationProjector
}

interface ActiveExecution {
  readonly turnId: string
  readonly cancelBeforeRun: () => void
  readonly hasStarted: () => boolean
  readonly done: Promise<void>
}

class RuntimeExecutionSession implements HostAgentExecutionSession {
  private readonly bridge: HostAgentRuntimeBridge
  private readonly registry: HostRuntimeSessionRegistry
  private readonly sessionId: string
  private readonly modelId: string
  private readonly createProjector: () => HostAgentPresentationProjector
  private active?: ActiveExecution
  private disposed = false
  private disposePromise?: Promise<void>

  constructor(options: RuntimeExecutionSessionOptions) {
    this.bridge = options.bridge
    this.registry = options.registry
    this.sessionId = options.sessionId
    this.modelId = options.modelId
    this.createProjector = options.createProjector
  }

  startTurn(input: HostAgentExecutionStartTurnInput): void {
    this.assertActive()
    if (input.turn.sessionId !== this.sessionId || input.turn.state !== 'accepted') {
      throw new Error('Host Runtime turn does not belong to this session')
    }
    if (this.active || this.bridge.isActive(this.sessionId)) {
      throw new Error('Host Runtime session already has an active turn')
    }
    if (!input.publish({ type: 'turn.started' })) {
      throw new Error('Host Runtime turn start was rejected')
    }

    const adapter = new HostAgentRuntimeEventAdapter({
      runtimeSessionId: this.sessionId,
      hostTurnId: input.turn.turnId,
      publish: input.publish,
      projector: this.createProjector(),
    })
    let cancelledBeforeRun = false
    let started = false
    const execution = Promise.resolve().then(async () => {
      if (cancelledBeforeRun || this.disposed) return
      started = true
      try {
        const result = await this.bridge.run({
          sessionId: this.sessionId,
          userMessage: input.message,
          channelId: 'host-agent',
          modelId: this.modelId,
          triggeredBy: 'user',
        }, event => adapter.handle(event))
        if (
          result.sessionId !== this.sessionId
          || !sameBinding(result.runtimeBinding, this.registry.bindingFor(this.sessionId))
        ) {
          throw new Error('Host Runtime result identity changed')
        }
        if (result.status === 'completed') input.publish({ type: 'turn.completed' })
        else if (result.status === 'stopped') input.publish({ type: 'turn.interrupted' })
        else input.publish({ type: 'turn.failed', retryable: false })
      } catch {
        input.publish({ type: 'turn.failed', retryable: true })
      }
    }).finally(() => {
      if (this.active?.turnId === input.turn.turnId) this.active = undefined
    })
    this.active = Object.freeze({
      turnId: input.turn.turnId,
      cancelBeforeRun: () => { cancelledBeforeRun = true },
      hasStarted: () => started,
      done: execution,
    })
  }

  async interrupt(input: HostAgentExecutionInterruptInput): Promise<void> {
    this.assertActive()
    const active = this.active
    if (!active || input.turn.sessionId !== this.sessionId || input.turn.turnId !== active.turnId) {
      throw new Error('Host Runtime turn is not active')
    }
    active.cancelBeforeRun()
    if (active.hasStarted() || this.bridge.isActive(this.sessionId)) {
      await this.bridge.stop(this.sessionId)
    }
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.disposed = true
    this.disposePromise = (async () => {
      const active = this.active
      active?.cancelBeforeRun()
      if (active?.hasStarted() || this.bridge.isActive(this.sessionId)) {
        await this.bridge.stop(this.sessionId).catch(() => undefined)
      }
      await active?.done.catch(() => undefined)
      this.bridge.releaseSession(this.sessionId)
      this.registry.remove(this.sessionId)
    })()
    return this.disposePromise
  }

  private assertActive(): void {
    if (this.disposed) throw new Error('Host Runtime execution session is disposed')
  }
}

function snapshotAvailability(value: HostAgentRuntimeAvailability): HostAgentRuntimeAvailability {
  if (!value || typeof value !== 'object' || !Array.isArray(value.modelIds)) {
    throw new Error('Host Runtime availability is invalid')
  }
  const modelIds = [...value.modelIds]
  if (
    modelIds.length === 0
    || modelIds.length > 256
    || modelIds.some((modelId, index) => (
      typeof modelId !== 'string'
      || modelId.length === 0
      || modelId.length > 256
      || modelId !== modelId.trim()
      || /[\s\u0000-\u001f\u007f]/u.test(modelId)
      || modelIds.indexOf(modelId) !== index
    ))
  ) {
    throw new Error('Host Runtime model availability is invalid')
  }
  return Object.freeze({ modelIds: Object.freeze(modelIds) })
}

function isBridge(value: unknown): value is HostAgentRuntimeBridge {
  if (!value || typeof value !== 'object') return false
  const candidate = value as Partial<HostAgentRuntimeBridge>
  return typeof candidate.availability === 'function'
    && typeof candidate.createBinding === 'function'
    && typeof candidate.run === 'function'
    && typeof candidate.stop === 'function'
    && typeof candidate.isActive === 'function'
    && typeof candidate.releaseSession === 'function'
}

function sameBinding(left: AgentRuntimeBinding, right: AgentRuntimeBinding): boolean {
  return left.schemaVersion === right.schemaVersion
    && left.kind === right.kind
    && left.profileId === right.profileId
    && left.binaryVersion === right.binaryVersion
    && left.protocolVersion === right.protocolVersion
    && left.adapterVersion === right.adapterVersion
    && left.capabilitySetVersion === right.capabilitySetVersion
    && left.boundAt === right.boundAt
    && left.providerSessionId === right.providerSessionId
}
