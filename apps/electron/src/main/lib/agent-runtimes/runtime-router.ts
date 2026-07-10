import {
  createDefaultClaudeRuntimeBinding,
  isAgentRuntimeBinding,
} from '@proma/shared'
import type {
  AgentQueueMessageInput,
  AgentRunResult,
  AgentRuntimeBinding,
  AgentRuntimeCapabilities,
  AgentRuntimeController,
  AgentRuntimeEventSink,
  AgentRuntimeKind,
  AgentSendInput,
} from '@proma/shared'

export type RuntimeBindingResolver = (
  sessionId: string,
) => AgentRuntimeBinding | undefined

export type RuntimeBindingBinder = (
  sessionId: string,
  binding: AgentRuntimeBinding,
) => AgentRuntimeBinding | void

export type DefaultRuntimeBindingFactory = (
  sessionId: string,
) => AgentRuntimeBinding

export type RuntimeSwitches = Partial<Record<AgentRuntimeKind, boolean>>

export interface RuntimeRouterOptions {
  controllers: readonly AgentRuntimeController[]
  resolveBinding: RuntimeBindingResolver
  bindBinding: RuntimeBindingBinder
  createDefaultBinding?: DefaultRuntimeBindingFactory
  enabled?: RuntimeSwitches
  killed?: RuntimeSwitches
}

export type RuntimeRouterErrorCode =
  | 'invalid_binding'
  | 'controller_missing'
  | 'runtime_disabled'
  | 'runtime_killed'
  | 'queue_unsupported'
  | 'binding_mismatch'
  | 'session_active'
  | 'router_disposed'

export class RuntimeRouterError extends Error {
  constructor(
    readonly code: RuntimeRouterErrorCode,
    message: string,
    readonly runtime?: AgentRuntimeKind,
    readonly sessionId?: string,
  ) {
    super(message)
    this.name = 'RuntimeRouterError'
  }
}

interface RuntimeRoute {
  binding: AgentRuntimeBinding
  controller: AgentRuntimeController
}

export type RuntimeControllerExecutor = (
  controller: AgentRuntimeController,
  binding: AgentRuntimeBinding,
) => Promise<AgentRunResult>

export type RuntimeControllerOperation<TResult> = (
  controller: AgentRuntimeController,
  binding: AgentRuntimeBinding,
) => Promise<TResult> | TResult

/**
 * Provider-neutral runtime selector. Binding persistence remains in the
 * injected resolver/binder, while this instance keeps an immutable snapshot
 * so a session cannot change runtime during its lifetime.
 */
export class RuntimeRouter {
  private readonly controllers = new Map<AgentRuntimeKind, AgentRuntimeController>()
  private readonly bindings = new Map<string, AgentRuntimeBinding>()
  private readonly enabled = new Map<AgentRuntimeKind, boolean>()
  private readonly killed = new Map<AgentRuntimeKind, boolean>()
  private readonly resolveBinding: RuntimeBindingResolver
  private readonly bindBinding: RuntimeBindingBinder
  private readonly createDefaultBinding: DefaultRuntimeBindingFactory
  private disposePromise?: Promise<void>

  constructor(options: RuntimeRouterOptions) {
    this.resolveBinding = options.resolveBinding
    this.bindBinding = options.bindBinding
    this.createDefaultBinding = options.createDefaultBinding
      ?? (() => createDefaultClaudeRuntimeBinding())

    for (const controller of options.controllers) {
      if (this.controllers.has(controller.kind)) {
        throw new Error(`Agent runtime controller registered twice: ${controller.kind}`)
      }
      this.controllers.set(controller.kind, controller)
    }

    for (const kind of runtimeKinds()) {
      this.enabled.set(kind, options.enabled?.[kind] ?? true)
      this.killed.set(kind, options.killed?.[kind] ?? false)
    }
  }

  bindingFor(sessionId: string): AgentRuntimeBinding {
    this.assertNotDisposed()

    const cached = this.bindings.get(sessionId)
    if (cached) return cached

    const resolved = this.resolveBinding(sessionId)
    const candidate = resolved ?? this.defaultBindingFor(sessionId)
    this.assertBinding(candidate, sessionId)

    const binding = Object.freeze({ ...candidate }) as AgentRuntimeBinding
    if (resolved) this.bindings.set(sessionId, binding)
    return binding
  }

  setRuntimeEnabled(kind: AgentRuntimeKind, enabled: boolean): void {
    this.enabled.set(kind, enabled)
  }

  setRuntimeKilled(kind: AgentRuntimeKind, killed: boolean): void {
    this.killed.set(kind, killed)
  }

  capabilities(sessionId: string): AgentRuntimeCapabilities {
    const { binding, controller } = this.registeredRoute(sessionId)
    return controller.capabilities(binding)
  }

  async run(
    input: AgentSendInput,
    eventSink: AgentRuntimeEventSink,
  ): Promise<AgentRunResult> {
    return this.runWithController(
      input,
      (controller) => controller.run(input, eventSink),
    )
  }

  async runWithController(
    input: AgentSendInput,
    execute: RuntimeControllerExecutor,
  ): Promise<AgentRunResult> {
    const { binding, controller } = this.executableRoute(input.sessionId, true)
    const result = await execute(controller, binding)
    this.acceptRunBinding(input.sessionId, binding, result.runtimeBinding)
    return result
  }

  async stop(sessionId: string): Promise<void> {
    const { controller } = this.registeredRoute(sessionId)
    await controller.stop(sessionId)
  }

  async queue(input: AgentQueueMessageInput): Promise<void> {
    await this.queueWithController(input, (controller) => controller.queue!(input))
  }

  async queueWithController<TResult>(
    input: AgentQueueMessageInput,
    execute: RuntimeControllerOperation<TResult>,
  ): Promise<TResult> {
    const { binding, controller } = this.executableRoute(input.sessionId)
    if (!controller.queue || !controller.capabilities(binding).queue) {
      throw new RuntimeRouterError(
        'queue_unsupported',
        `Agent runtime does not support queue: kind=${binding.kind}, sessionId=${input.sessionId}`,
        binding.kind,
        input.sessionId,
      )
    }
    return execute(controller, binding)
  }

  async withController<TResult>(
    sessionId: string,
    execute: RuntimeControllerOperation<TResult>,
  ): Promise<TResult> {
    const { binding, controller } = this.executableRoute(sessionId)
    return execute(controller, binding)
  }

  isActive(sessionId: string): boolean {
    const { controller } = this.registeredRoute(sessionId)
    return controller.isActive(sessionId)
  }

  /** Releases only the Router's immutable cache after an ephemeral session ends. */
  releaseSession(sessionId: string): boolean {
    this.assertNotDisposed()
    for (const controller of this.controllers.values()) {
      if (controller.isActive(sessionId)) {
        throw new RuntimeRouterError(
          'session_active',
          `Cannot release an active Agent runtime session: sessionId=${sessionId}`,
          controller.kind,
          sessionId,
        )
      }
    }
    return this.bindings.delete(sessionId)
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise

    const disposals = [...this.controllers.values()].map((controller) => controller.dispose())
    this.disposePromise = Promise.all(disposals).then(() => undefined)
    return this.disposePromise
  }

  private registeredRoute(sessionId: string, ensureBound = false): RuntimeRoute {
    const binding = ensureBound
      ? this.ensureBinding(sessionId)
      : this.bindingFor(sessionId)
    const controller = this.controllers.get(binding.kind)

    if (!controller) {
      throw new RuntimeRouterError(
        'controller_missing',
        `Agent runtime controller is missing: kind=${binding.kind}, sessionId=${sessionId}`,
        binding.kind,
        sessionId,
      )
    }
    return { binding, controller }
  }

  private executableRoute(sessionId: string, ensureBound = false): RuntimeRoute {
    const route = this.registeredRoute(sessionId)
    if (!this.enabled.get(route.binding.kind)) {
      throw new RuntimeRouterError(
        'runtime_disabled',
        `Agent runtime is disabled: kind=${route.binding.kind}, sessionId=${sessionId}`,
        route.binding.kind,
        sessionId,
      )
    }
    if (this.killed.get(route.binding.kind)) {
      throw new RuntimeRouterError(
        'runtime_killed',
        `Agent runtime kill switch is active: kind=${route.binding.kind}, sessionId=${sessionId}`,
        route.binding.kind,
        sessionId,
      )
    }
    return ensureBound ? this.registeredRoute(sessionId, true) : route
  }

  private ensureBinding(sessionId: string): AgentRuntimeBinding {
    const cached = this.bindings.get(sessionId)
    if (cached) return cached

    const resolved = this.resolveBinding(sessionId)
    if (resolved) {
      this.assertBinding(resolved, sessionId)
      const binding = Object.freeze({ ...resolved }) as AgentRuntimeBinding
      this.bindings.set(sessionId, binding)
      return binding
    }

    const candidate = this.defaultBindingFor(sessionId)
    const persisted = this.bindBinding(sessionId, candidate) ?? candidate
    this.assertBinding(persisted, sessionId)
    this.assertSameRuntimeIdentity(candidate, persisted, sessionId)
    const binding = Object.freeze({ ...persisted }) as AgentRuntimeBinding
    this.bindings.set(sessionId, binding)
    return binding
  }

  private defaultBindingFor(sessionId: string): AgentRuntimeBinding {
    const candidate = this.createDefaultBinding(sessionId)
    this.assertBinding(candidate, sessionId)
    if (candidate.kind !== 'claude-sdk') {
      throw new RuntimeRouterError(
        'invalid_binding',
        `Default Agent runtime binding must use claude-sdk: sessionId=${sessionId}`,
        candidate.kind,
        sessionId,
      )
    }
    return candidate
  }

  private acceptRunBinding(
    sessionId: string,
    expected: AgentRuntimeBinding,
    actual: AgentRuntimeBinding,
  ): void {
    const identityMatches = isAgentRuntimeBinding(actual)
      && sameRuntimeIdentity(expected, actual)
    const providerSessionMatches = expected.providerSessionId === undefined
      ? true
      : actual.providerSessionId === expected.providerSessionId

    if (!identityMatches || !providerSessionMatches) {
      throw new RuntimeRouterError(
        'binding_mismatch',
        `Agent runtime returned a different immutable binding: kind=${expected.kind}, sessionId=${sessionId}`,
        expected.kind,
        sessionId,
      )
    }

    if (expected.providerSessionId === undefined && actual.providerSessionId !== undefined) {
      const refreshed = Object.freeze({
        ...expected,
        providerSessionId: actual.providerSessionId,
      }) as AgentRuntimeBinding
      const persisted = this.bindBinding(sessionId, refreshed) ?? refreshed
      this.assertBinding(persisted, sessionId)
      this.assertSameRuntimeIdentity(refreshed, persisted, sessionId)
      if (persisted.providerSessionId !== refreshed.providerSessionId) {
        throw new RuntimeRouterError(
          'binding_mismatch',
          `Agent runtime provider session binding was not persisted: sessionId=${sessionId}`,
          expected.kind,
          sessionId,
        )
      }
      this.bindings.set(sessionId, Object.freeze({ ...persisted }) as AgentRuntimeBinding)
    }
  }

  private assertSameRuntimeIdentity(
    expected: AgentRuntimeBinding,
    actual: AgentRuntimeBinding,
    sessionId: string,
  ): void {
    if (sameRuntimeIdentity(expected, actual)) return
    throw new RuntimeRouterError(
      'binding_mismatch',
      `Agent runtime binding changed during persistence: sessionId=${sessionId}`,
      expected.kind,
      sessionId,
    )
  }

  private assertBinding(binding: AgentRuntimeBinding, sessionId: string): void {
    if (isAgentRuntimeBinding(binding)) return
    throw new RuntimeRouterError(
      'invalid_binding',
      `Agent runtime binding is invalid: sessionId=${sessionId}`,
      undefined,
      sessionId,
    )
  }

  private assertNotDisposed(): void {
    if (!this.disposePromise) return
    throw new RuntimeRouterError(
      'router_disposed',
      'Agent runtime router has been disposed',
    )
  }
}

function runtimeKinds(): readonly AgentRuntimeKind[] {
  return ['claude-sdk', 'codex-app-server']
}

function sameRuntimeIdentity(
  left: AgentRuntimeBinding,
  right: AgentRuntimeBinding,
): boolean {
  return left.kind === right.kind
    && left.profileId === right.profileId
    && left.adapterVersion === right.adapterVersion
    && left.capabilitySetVersion === right.capabilitySetVersion
    && left.boundAt === right.boundAt
    && left.binaryVersion === right.binaryVersion
    && left.protocolVersion === right.protocolVersion
}
