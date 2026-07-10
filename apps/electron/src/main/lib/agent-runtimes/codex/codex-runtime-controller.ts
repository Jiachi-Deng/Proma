import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { isAgentRuntimeBinding } from '@proma/shared'
import type {
  AgentQueueMessageInput,
  AgentRunResult,
  AgentRuntimeBinding,
  AgentRuntimeCapabilities,
  AgentRuntimeController,
  AgentRuntimeEvent,
  AgentRuntimeEventSink,
  AgentSendInput,
} from '@proma/shared'
import type {
  AppServerNotification,
} from './app-server-transport'
import type {
  CodexHostInteractionRunLifecycle,
} from './codex-host-interaction-coordinator'
import type { CodexMcpServersConfig } from './codex-mcp-config'
import type {
  CodexAppServerProfile,
  CodexAppServerProfileLease,
  CodexAppServerSupervisor,
  CodexAppServerTurnLease,
} from './app-server-supervisor'
import type { CodexProfileStore } from './profile-store'
import type { RuntimeEventStore } from './runtime-event-store'
import {
  getCodexNotificationThreadId,
  translateCodexNotification,
} from './runtime-event-translator'
import type { ThreadResumeParams } from './protocol/0.139.0/v2/ThreadResumeParams'
import type { ThreadResumeResponse } from './protocol/0.139.0/v2/ThreadResumeResponse'
import type { ThreadStartParams } from './protocol/0.139.0/v2/ThreadStartParams'
import type { ThreadStartResponse } from './protocol/0.139.0/v2/ThreadStartResponse'
import type { TurnStartParams } from './protocol/0.139.0/v2/TurnStartParams'
import type { TurnStartResponse } from './protocol/0.139.0/v2/TurnStartResponse'
import type { TurnSteerParams } from './protocol/0.139.0/v2/TurnSteerParams'
import type { TurnSteerResponse } from './protocol/0.139.0/v2/TurnSteerResponse'
import { CODEX_APP_SERVER_PROTOCOL } from './protocol-metadata'
import {
  CODEX_READ_ONLY_CAPABILITIES,
  CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION,
  resolveCodexExecutionPolicy,
  type CodexExecutionPolicy,
} from './codex-execution-policy'

export {
  CODEX_READ_ONLY_CAPABILITIES,
  CODEX_READ_ONLY_CAPABILITY_SET_VERSION,
  CODEX_WORKSPACE_WRITE_CAPABILITIES,
  CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
  CODEX_WORKSPACE_WRITE_V2_CAPABILITIES,
  CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION,
} from './codex-execution-policy'

export const DEFAULT_CODEX_TURN_TIMEOUT_MS = 30 * 60_000
export const DEFAULT_CODEX_MAX_BUFFERED_NOTIFICATIONS = 1_024
/** Backward-compatible name for the original read-only capability set. */
export const CODEX_RUNTIME_CAPABILITIES = CODEX_READ_ONLY_CAPABILITIES

const CODEX_QUEUE_INPUT_FIELDS: ReadonlySet<string> = new Set([
  'sessionId',
  'userMessage',
  'rawUserMessage',
  'uuid',
  'interrupt',
  'mentionedSkills',
  'mentionedMcpServers',
  'mentionedSessionIds',
])

export interface CodexRuntimeRunConfig {
  cwd: string
  model?: string
  mcpServers?: CodexMcpServersConfig
}

export type CodexRuntimeProfileResolver = Pick<CodexProfileStore, 'getRuntimeProfile'>
export type CodexRuntimeSupervisor = Pick<
  CodexAppServerSupervisor,
  'getProfileLease' | 'dispose'
>
export type CodexRuntimeEventStore = Pick<RuntimeEventStore, 'append'>

export interface CodexRuntimeControllerOptions {
  bindingForSession: (sessionId: string) => AgentRuntimeBinding
  persistProviderSessionBinding: (
    sessionId: string,
    binding: AgentRuntimeBinding,
  ) => AgentRuntimeBinding | Promise<AgentRuntimeBinding>
  profileStore: CodexRuntimeProfileResolver
  supervisor: CodexRuntimeSupervisor
  eventStore: CodexRuntimeEventStore
  resolveRunConfig: (
    input: AgentSendInput,
  ) => CodexRuntimeRunConfig | Promise<CodexRuntimeRunConfig>
  workspaceWriteEnabled?: boolean
  hostInteractionLifecycle?: CodexHostInteractionRunLifecycle
  afterPersist?: (event: AgentRuntimeEvent) => void | Promise<void>
  createRunId?: () => string
  createEventId?: () => string
  now?: () => number
  /** 从 acquireTurn 开始到收到 turn/completed 的总超时，单位毫秒。 */
  turnTimeout?: number
  maxBufferedNotifications?: number
}

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
}

interface TerminalOutcome {
  status: AgentRunResult['status']
  error?: string
}

interface TurnTimeoutSignal {
  readonly promise: Promise<Error>
  clear(): void
  expired(): boolean
}

interface ActiveCodexRun {
  readonly runId: string
  readonly sessionId: string
  readonly eventSink: AgentRuntimeEventSink
  readonly terminal: Deferred<TerminalOutcome>
  readonly operationFailure: Deferred<Error>
  readonly deliveryFailure: Deferred<Error>
  readonly turnReady: Deferred<boolean>
  readonly finished: Deferred<void>
  readonly notificationBuffer: AppServerNotification[]
  readonly executionPolicy: Readonly<CodexExecutionPolicy>
  binding: AgentRuntimeBinding
  sequence: number
  deliveryTail: Promise<void>
  deliveryError?: Error
  operationError?: Error
  profileLease?: CodexAppServerProfileLease
  turnLease?: CodexAppServerTurnLease
  unsubscribeNotifications?: () => void
  threadId?: string
  turnId?: string
  notificationsReady: boolean
  threadBindingReady: boolean
  terminalSeen: boolean
  startedDelivered: boolean
  closing: boolean
  closed: boolean
  stopRequested: boolean
  stopPromise?: Promise<void>
  interruptPromise?: Promise<void>
  turnTimeoutSignal?: TurnTimeoutSignal
  hostLifecycleBeginAttempted: boolean
  hostLifecycleClosed: boolean
  hostLifecycleCloseReason?: CodexHostInteractionCloseReason
}

type CodexHostInteractionCloseReason = Parameters<
  CodexHostInteractionRunLifecycle['closeRun']
>[1]

class CodexTurnTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Codex turn timed out after ${timeoutMs}ms`)
    this.name = 'CodexTurnTimeoutError'
  }
}

class CodexControllerDisposedError extends Error {
  constructor() {
    super('Codex runtime controller was disposed during the run')
    this.name = 'CodexControllerDisposedError'
  }
}

/** Phase 3 的隐藏 read-only Codex app-server runtime。 */
export class CodexRuntimeController implements AgentRuntimeController {
  readonly kind = 'codex-app-server' as const

  private readonly activeRuns = new Map<string, ActiveCodexRun>()
  private readonly bindingForSession: CodexRuntimeControllerOptions['bindingForSession']
  private readonly profileStore: CodexRuntimeProfileResolver
  private readonly persistProviderSessionBinding: CodexRuntimeControllerOptions['persistProviderSessionBinding']
  private readonly supervisor: CodexRuntimeSupervisor
  private readonly eventStore: CodexRuntimeEventStore
  private readonly resolveRunConfig: CodexRuntimeControllerOptions['resolveRunConfig']
  private readonly workspaceWriteEnabled: boolean
  private readonly hostInteractionLifecycle?: CodexHostInteractionRunLifecycle
  private readonly afterPersist?: CodexRuntimeControllerOptions['afterPersist']
  private readonly createRunId: () => string
  private readonly createEventId: () => string
  private readonly now: () => number
  private readonly turnTimeout: number
  private readonly maxBufferedNotifications: number
  private disposed = false
  private disposePromise?: Promise<void>

  constructor(options: CodexRuntimeControllerOptions) {
    this.bindingForSession = options.bindingForSession
    this.persistProviderSessionBinding = options.persistProviderSessionBinding
    this.profileStore = options.profileStore
    this.supervisor = options.supervisor
    this.eventStore = options.eventStore
    this.resolveRunConfig = options.resolveRunConfig
    this.workspaceWriteEnabled = options.workspaceWriteEnabled ?? false
    this.hostInteractionLifecycle = options.hostInteractionLifecycle
    this.afterPersist = options.afterPersist
    this.createRunId = options.createRunId ?? randomUUID
    this.createEventId = options.createEventId ?? randomUUID
    this.now = options.now ?? Date.now
    this.turnTimeout = options.turnTimeout ?? DEFAULT_CODEX_TURN_TIMEOUT_MS
    this.maxBufferedNotifications = options.maxBufferedNotifications
      ?? DEFAULT_CODEX_MAX_BUFFERED_NOTIFICATIONS

    if (!Number.isSafeInteger(this.turnTimeout) || this.turnTimeout < 1) {
      throw new TypeError('Codex turnTimeout must be a positive safe integer')
    }
    if (!Number.isSafeInteger(this.maxBufferedNotifications) || this.maxBufferedNotifications < 1) {
      throw new TypeError('Codex maxBufferedNotifications must be a positive safe integer')
    }
    if (options.workspaceWriteEnabled !== undefined
      && typeof options.workspaceWriteEnabled !== 'boolean') {
      throw new TypeError('Codex workspaceWriteEnabled must be a boolean')
    }
    if (this.workspaceWriteEnabled && !this.hostInteractionLifecycle) {
      throw new TypeError('Codex workspace-write requires a Host interaction lifecycle')
    }
  }

  capabilities(binding: AgentRuntimeBinding): AgentRuntimeCapabilities {
    return { ...this.requireExecutionPolicy(binding).capabilities }
  }

  async run(
    input: AgentSendInput,
    eventSink: AgentRuntimeEventSink,
  ): Promise<AgentRunResult> {
    this.assertNotDisposed()
    if (this.activeRuns.has(input.sessionId)) {
      throw new Error(`Codex runtime session is already active: ${input.sessionId}`)
    }

    const binding = this.bindingForSession(input.sessionId)
    const executionPolicy = this.requireExecutionPolicy(binding)
    this.assertSupportedInput(input)
    const state = this.createRunState(
      input.sessionId,
      binding,
      executionPolicy,
      eventSink,
    )
    this.activeRuns.set(input.sessionId, state)

    try {
      await this.emitLifecycle(state, 'run.started', { status: 'started' })
      state.startedDelivered = true

      const runConfig = this.requireRunConfig(
        await this.guarded(
          state,
          Promise.resolve().then(() => this.resolveRunConfig(input)),
        ),
        executionPolicy,
      )
      const profile = this.requireRuntimeProfile(
        binding.profileId,
        await this.guarded(
          state,
          Promise.resolve().then(() => this.profileStore.getRuntimeProfile(binding.profileId)),
        ),
      )
      this.beginHostInteractionLifecycle(state, profile.id, runConfig.cwd)

      state.profileLease = await this.guarded(
        state,
        this.supervisor.getProfileLease(profile),
      )
      state.unsubscribeNotifications = state.profileLease.transport.subscribeNotifications(
        (notification) => this.receiveNotification(state, notification),
      )

      const threadId = await this.openThread(state, runConfig)
      state.threadId = threadId
      if (binding.providerSessionId === undefined) {
        const candidate = Object.freeze({
          ...state.binding,
          providerSessionId: threadId,
        }) as AgentRuntimeBinding
        const persisted = await this.guarded(
          state,
          Promise.resolve().then(() => this.persistProviderSessionBinding(
            state.sessionId,
            candidate,
          )),
        )
        this.assertPersistedProviderBinding(candidate, persisted)
        state.binding = Object.freeze({ ...persisted }) as AgentRuntimeBinding
      } else if (binding.providerSessionId !== threadId) {
        throw new Error(
          `Codex resumed a different thread: expected ${binding.providerSessionId}, received ${threadId}`,
        )
      }
      this.bindHostInteractionThread(state, threadId)
      state.threadBindingReady = true
      this.flushThreadNotifications(state)
      await this.emitUserMessage(state, input.userMessage)

      const timeout = this.createTurnTimeoutSignal()
      state.turnTimeoutSignal = timeout
      try {
        const acquiringTurn = state.profileLease.acquireTurn().then((lease) => {
          if (state.closing || state.closed || timeout.expired()) {
            lease.release()
            throw new CodexTurnTimeoutError(this.turnTimeout)
          }
          state.turnLease = lease
          return lease
        })
        const turnLease = await this.guarded(state, acquiringTurn, timeout)
        const turnResponse = await this.guarded(
          state,
          turnLease.transport.request<TurnStartResponse>('turn/start', this.turnStartParams(
            state,
            threadId,
            input.userMessage,
            runConfig,
          )),
          timeout,
        )

        state.turnId = requireResponseId(turnResponse?.turn?.id, 'Codex turn/start turn id')
        this.bindHostInteractionTurn(state, state.turnId)
        state.turnReady.resolve(true)
        this.openNotificationGate(state)

        const outcome = await this.guarded(state, state.terminal.promise, timeout)
        return await this.finishRun(state, outcome)
      } finally {
        timeout.clear()
        if (state.turnTimeoutSignal === timeout) state.turnTimeoutSignal = undefined
      }
    } catch (error) {
      state.closing = true
      state.notificationsReady = false
      state.notificationBuffer.length = 0

      const normalized = state.deliveryError ?? toError(error)
      this.closeHostInteractionLifecycle(
        state,
        normalized instanceof CodexControllerDisposedError ? 'app_shutdown' : 'runtime_exited',
      )
      if (state.turnId && !state.terminalSeen) {
        await this.interrupt(state, false).catch(() => undefined)
      }
      if (state.deliveryError) throw state.deliveryError

      const outcome: TerminalOutcome = normalized instanceof CodexControllerDisposedError
        ? { status: 'stopped' }
        : { status: 'failed', error: normalized.message }

      if (!state.startedDelivered) throw normalized
      return await this.finishRun(state, outcome)
    } finally {
      this.cleanupRun(state)
    }
  }

  stop(sessionId: string): Promise<void> {
    const state = this.activeRuns.get(sessionId)
    if (!state) return Promise.resolve()
    state.stopRequested = true
    this.closeHostInteractionLifecycle(state, 'interrupted')
    if (state.stopPromise) return state.stopPromise

    state.stopPromise = state.turnReady.promise.then((ready) => {
      if (!ready || state.closing || state.closed || state.terminalSeen) return
      return this.interrupt(state, true)
    })
    return state.stopPromise
  }

  async queue(input: AgentQueueMessageInput): Promise<void> {
    this.assertNotDisposed()
    this.assertSupportedQueueInput(input)

    const state = this.activeRuns.get(input.sessionId)
    if (!state) {
      throw new Error('Codex queue requires an active workspace-write turn')
    }
    if (
      state.binding.capabilitySetVersion !== CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION
      || state.executionPolicy.capabilitySetVersion !== CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION
      || !state.executionPolicy.capabilities.queue
    ) {
      throw new Error('Codex queue capability requires a workspace-write binding')
    }

    const { threadId, turnId, turnLease } = state
    if (
      state.closing
      || state.closed
      || state.terminalSeen
      || state.stopRequested
      || state.interruptPromise
      || !turnLease
      || !threadId
      || !turnId
    ) {
      throw new Error('Codex queue requires an active turn with verified threadId and turnId')
    }

    const params: TurnSteerParams = {
      threadId,
      input: [{ type: 'text', text: input.userMessage, text_elements: [] }],
      expectedTurnId: turnId,
    }

    let response: TurnSteerResponse
    try {
      response = await this.guarded(
        state,
        turnLease.transport.request<TurnSteerResponse>('turn/steer', params),
      )
    } catch {
      throw new Error('Codex turn/steer request failed')
    }

    const acceptedTurnId = requireResponseId(
      response?.turnId,
      'Codex turn/steer response turn id',
    )
    if (acceptedTurnId !== turnId) {
      throw new Error('Codex turn/steer accepted a different active turn')
    }
  }

  isActive(sessionId: string): boolean {
    return this.activeRuns.has(sessionId)
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise

    this.disposed = true
    const active = [...this.activeRuns.values()]
    for (const state of active) {
      this.closeHostInteractionLifecycle(state, 'app_shutdown')
      this.signalOperationFailure(state, new CodexControllerDisposedError())
    }

    let supervisorDisposal: Promise<void>
    try {
      supervisorDisposal = Promise.resolve(this.supervisor.dispose())
    } catch (error) {
      supervisorDisposal = Promise.reject(error)
    }

    this.disposePromise = (async () => {
      const supervisorResult = await Promise.allSettled([supervisorDisposal])
      await Promise.all(active.map((state) => state.finished.promise))
      const failure = supervisorResult[0]
      if (failure.status === 'rejected') throw failure.reason
    })()
    return this.disposePromise
  }

  private createRunState(
    sessionId: string,
    binding: AgentRuntimeBinding,
    executionPolicy: Readonly<CodexExecutionPolicy>,
    eventSink: AgentRuntimeEventSink,
  ): ActiveCodexRun {
    return {
      runId: this.createRunId(),
      sessionId,
      eventSink,
      executionPolicy,
      binding: Object.freeze({ ...binding }) as AgentRuntimeBinding,
      sequence: 1,
      deliveryTail: Promise.resolve(),
      terminal: createDeferred<TerminalOutcome>(),
      operationFailure: createDeferred<Error>(),
      deliveryFailure: createDeferred<Error>(),
      turnReady: createDeferred<boolean>(),
      finished: createDeferred<void>(),
      notificationBuffer: [],
      notificationsReady: false,
      threadBindingReady: false,
      terminalSeen: false,
      startedDelivered: false,
      closing: false,
      closed: false,
      stopRequested: false,
      hostLifecycleBeginAttempted: false,
      hostLifecycleClosed: false,
    }
  }

  private async openThread(
    state: ActiveCodexRun,
    runConfig: CodexRuntimeRunConfig,
  ): Promise<string> {
    const transport = state.profileLease!.transport
    const model = runConfig.model === undefined ? {} : { model: runConfig.model }
    const approval = state.executionPolicy.approvalsReviewer === undefined
      ? {}
      : { approvalsReviewer: state.executionPolicy.approvalsReviewer }
    const mcpConfig = runConfig.mcpServers === undefined
      ? {}
      : { config: { mcp_servers: runConfig.mcpServers } }

    if (state.binding.providerSessionId === undefined) {
      const params: ThreadStartParams = {
        cwd: runConfig.cwd,
        approvalPolicy: state.executionPolicy.approvalPolicy,
        sandbox: state.executionPolicy.sandboxMode,
        ...approval,
        ...model,
        ...mcpConfig,
      }
      const response = await this.guarded(
        state,
        transport.request<ThreadStartResponse>('thread/start', params),
      )
      return requireResponseId(response?.thread?.id, 'Codex thread/start thread id')
    }

    const params: ThreadResumeParams = {
      threadId: state.binding.providerSessionId,
      cwd: runConfig.cwd,
      approvalPolicy: state.executionPolicy.approvalPolicy,
      sandbox: state.executionPolicy.sandboxMode,
      ...approval,
      ...model,
      ...mcpConfig,
    }
    const response = await this.guarded(
      state,
      transport.request<ThreadResumeResponse>('thread/resume', params),
    )
    return requireResponseId(response?.thread?.id, 'Codex thread/resume thread id')
  }

  private turnStartParams(
    state: ActiveCodexRun,
    threadId: string,
    text: string,
    runConfig: CodexRuntimeRunConfig,
  ): TurnStartParams {
    return {
      threadId,
      input: [{ type: 'text', text, text_elements: [] }],
      cwd: runConfig.cwd,
      approvalPolicy: state.executionPolicy.approvalPolicy,
      ...(state.executionPolicy.approvalsReviewer === undefined
        ? {}
        : { approvalsReviewer: state.executionPolicy.approvalsReviewer }),
      sandboxPolicy: state.executionPolicy.turnSandbox,
      ...(runConfig.model === undefined ? {} : { model: runConfig.model }),
    }
  }

  private receiveNotification(
    state: ActiveCodexRun,
    notification: AppServerNotification,
  ): void {
    if (state.closing || state.closed || state.terminalSeen) return
    if (!state.notificationsReady) {
      if (state.threadBindingReady && this.isThreadLevelNotificationForRun(state, notification)) {
        this.acceptNotification(state, notification)
        return
      }
      if (state.notificationBuffer.length >= this.maxBufferedNotifications) {
        this.signalOperationFailure(state, new Error(
          `Codex notification buffer exceeded ${this.maxBufferedNotifications} events`,
        ))
        return
      }
      state.notificationBuffer.push(notification)
      return
    }
    this.acceptNotification(state, notification)
  }

  private flushThreadNotifications(state: ActiveCodexRun): void {
    const retained: AppServerNotification[] = []
    for (const notification of state.notificationBuffer.splice(0)) {
      if (this.isThreadLevelNotificationForRun(state, notification)) {
        this.acceptNotification(state, notification)
      } else {
        const threadId = getCodexNotificationThreadId(notification)
        if (threadId === state.threadId) retained.push(notification)
      }
    }
    state.notificationBuffer.push(...retained)
  }

  private isThreadLevelNotificationForRun(
    state: ActiveCodexRun,
    notification: AppServerNotification,
  ): boolean {
    if (getCodexNotificationThreadId(notification) !== state.threadId) return false
    return translateCodexNotification(notification).turnId === undefined
  }

  private openNotificationGate(state: ActiveCodexRun): void {
    if (state.closing || state.closed) return
    const buffered = state.notificationBuffer.splice(0)
    state.notificationsReady = true
    for (const notification of buffered) {
      if (state.terminalSeen) break
      this.acceptNotification(state, notification)
    }
  }

  private acceptNotification(
    state: ActiveCodexRun,
    notification: AppServerNotification,
  ): void {
    const threadId = getCodexNotificationThreadId(notification)
    if (threadId === undefined || threadId !== state.threadId) return

    const translated = translateCodexNotification(notification)
    if (translated.turnId !== undefined && translated.turnId !== state.turnId) return

    this.observeHostInteractionNotification(state, notification)

    const isTerminal = notification.method === 'turn/completed'
      && translated.turnId === state.turnId
    if (isTerminal) {
      state.terminalSeen = true
      state.turnTimeoutSignal?.clear()
      this.closeHostInteractionLifecycle(
        state,
        hostInteractionCloseReasonForTerminal(notification),
      )
    }

    const delivery = this.enqueueEvent(state, () => ({
      schemaVersion: 1,
      eventId: this.createEventId(),
      runId: state.runId,
      sequence: state.sequence++,
      runtime: this.kind,
      sessionId: state.sessionId,
      providerSessionId: translated.providerSessionId ?? threadId,
      ...(translated.turnId === undefined ? {} : { turnId: translated.turnId }),
      ...(translated.itemId === undefined ? {} : { itemId: translated.itemId }),
      type: translated.type,
      timestamp: this.now(),
      payload: translated.payload,
    }))

    if (!isTerminal) {
      void delivery.catch(() => undefined)
      return
    }

    const outcome = terminalOutcome(notification)
    void delivery.then(
      () => state.terminal.resolve(outcome),
      () => undefined,
    )
  }

  private interrupt(state: ActiveCodexRun, reportFailure: boolean): Promise<void> {
    if (state.interruptPromise) return state.interruptPromise
    if (!state.turnLease || !state.threadId || !state.turnId || state.terminalSeen) {
      return Promise.resolve()
    }

    const request = state.turnLease.transport.request(
      'turn/interrupt',
      { threadId: state.threadId, turnId: state.turnId },
    ).then(() => undefined)
    state.interruptPromise = request

    if (reportFailure) {
      void request.catch((error) => {
        this.signalOperationFailure(state, toError(error))
      })
    }
    return request
  }

  private emitUserMessage(state: ActiveCodexRun, text: string): Promise<void> {
    const threadId = state.binding.providerSessionId
    if (!threadId) throw new Error('Codex user message requires a persisted provider thread')
    return this.enqueueEvent(state, () => ({
      schemaVersion: 1,
      eventId: this.createEventId(),
      runId: state.runId,
      sequence: state.sequence++,
      runtime: this.kind,
      sessionId: state.sessionId,
      providerSessionId: threadId,
      type: 'user.message',
      timestamp: this.now(),
      payload: {
        method: 'proma/userMessage',
        params: { threadId, text },
      },
    }))
  }

  private async finishRun(
    state: ActiveCodexRun,
    outcome: TerminalOutcome,
  ): Promise<AgentRunResult> {
    const payload = outcome.error === undefined
      ? { status: outcome.status }
      : { status: outcome.status, error: outcome.error }
    await this.emitLifecycle(state, `run.${outcome.status}`, payload)

    return {
      runId: state.runId,
      sessionId: state.sessionId,
      runtimeBinding: { ...state.binding },
      status: outcome.status,
      ...(outcome.error === undefined ? {} : { error: outcome.error }),
    }
  }

  private emitLifecycle(
    state: ActiveCodexRun,
    type: string,
    payload: object,
  ): Promise<void> {
    return this.enqueueEvent(state, () => ({
      schemaVersion: 1,
      eventId: this.createEventId(),
      runId: state.runId,
      sequence: state.sequence++,
      runtime: this.kind,
      sessionId: state.sessionId,
      ...(state.binding.providerSessionId === undefined
        ? {}
        : { providerSessionId: state.binding.providerSessionId }),
      ...(state.turnId === undefined ? {} : { turnId: state.turnId }),
      type,
      timestamp: this.now(),
      payload,
    }))
  }

  private enqueueEvent(
    state: ActiveCodexRun,
    createEvent: () => AgentRuntimeEvent,
  ): Promise<void> {
    const scheduled = state.deliveryTail.then(async () => {
      if (state.deliveryError) throw state.deliveryError
      const event = createEvent()
      await this.eventStore.append(event)
      await this.afterPersist?.(event)
      await state.eventSink(event)
    })

    state.deliveryTail = scheduled.catch((error) => {
      const normalized = toError(error)
      if (!state.deliveryError) {
        state.deliveryError = normalized
        state.deliveryFailure.resolve(normalized)
      }
    })
    return scheduled
  }

  private guarded<T>(
    state: ActiveCodexRun,
    operation: Promise<T>,
    timeout?: TurnTimeoutSignal,
  ): Promise<T> {
    if (state.operationError) return Promise.reject(state.operationError)
    if (state.deliveryError) return Promise.reject(state.deliveryError)
    const failures = [
      state.operationFailure.promise,
      state.deliveryFailure.promise,
      ...(timeout ? [timeout.promise] : []),
    ].map((failure) => failure.then((error) => Promise.reject<T>(error)))
    return Promise.race([operation, ...failures])
  }

  private signalOperationFailure(state: ActiveCodexRun, error: Error): void {
    if (state.operationError) return
    state.operationError = error
    state.operationFailure.resolve(error)
  }

  private createTurnTimeoutSignal(): TurnTimeoutSignal {
    const timeout = createDeferred<Error>()
    let expired = false
    const handle = setTimeout(() => {
      expired = true
      timeout.resolve(new CodexTurnTimeoutError(this.turnTimeout))
    }, this.turnTimeout)
    handle.unref?.()

    return {
      promise: timeout.promise,
      clear: () => clearTimeout(handle),
      expired: () => expired,
    }
  }

  private cleanupRun(state: ActiveCodexRun): void {
    this.closeHostInteractionLifecycle(state, 'runtime_exited')
    state.closing = true
    state.closed = true
    state.notificationsReady = false
    state.notificationBuffer.length = 0
    state.turnReady.resolve(false)

    try {
      state.unsubscribeNotifications?.()
    } finally {
      try {
        state.turnLease?.release()
      } finally {
        state.profileLease?.release()
      }
    }

    if (this.activeRuns.get(state.sessionId) === state) {
      this.activeRuns.delete(state.sessionId)
    }
    state.finished.resolve(undefined)
  }

  private beginHostInteractionLifecycle(
    state: ActiveCodexRun,
    profileId: string,
    workspaceRoot: string,
  ): void {
    const lifecycle = this.hostInteractionLifecycle
    if (!state.executionPolicy.hostInteractions
      || !lifecycle
      || state.hostLifecycleBeginAttempted) return

    state.hostLifecycleBeginAttempted = true
    try {
      lifecycle.beginRun({
        profileId,
        sessionId: state.sessionId,
        runId: state.runId,
        workspaceRoot,
      })
    } catch (error) {
      this.closeHostInteractionLifecycle(state, 'runtime_exited')
      throw error
    }

    if (state.hostLifecycleCloseReason) {
      this.closeHostInteractionLifecycle(state, state.hostLifecycleCloseReason)
    }
  }

  private bindHostInteractionThread(state: ActiveCodexRun, threadId: string): void {
    if (!state.executionPolicy.hostInteractions
      || !this.hostInteractionLifecycle
      || state.hostLifecycleClosed) return
    this.hostInteractionLifecycle.bindThread(state.runId, threadId)
  }

  private bindHostInteractionTurn(state: ActiveCodexRun, turnId: string): void {
    if (!state.executionPolicy.hostInteractions
      || !this.hostInteractionLifecycle
      || state.hostLifecycleClosed) return
    this.hostInteractionLifecycle.bindTurn(state.runId, turnId)
  }

  private observeHostInteractionNotification(
    state: ActiveCodexRun,
    notification: AppServerNotification,
  ): void {
    if (!state.executionPolicy.hostInteractions
      || !this.hostInteractionLifecycle
      || state.hostLifecycleClosed) return
    try {
      this.hostInteractionLifecycle.observeNotification(state.runId, notification)
    } catch (error) {
      this.signalOperationFailure(state, toError(error))
    }
  }

  private closeHostInteractionLifecycle(
    state: ActiveCodexRun,
    reason: CodexHostInteractionCloseReason,
  ): void {
    const lifecycle = this.hostInteractionLifecycle
    if (!state.executionPolicy.hostInteractions
      || !lifecycle
      || state.hostLifecycleClosed) return

    state.hostLifecycleCloseReason ??= reason
    if (!state.hostLifecycleBeginAttempted) return

    state.hostLifecycleClosed = true
    try {
      lifecycle.closeRun(state.runId, state.hostLifecycleCloseReason)
    } catch (error) {
      this.signalOperationFailure(state, toError(error))
    }
  }

  private requireRunConfig(
    value: CodexRuntimeRunConfig,
    executionPolicy: Readonly<CodexExecutionPolicy>,
  ): CodexRuntimeRunConfig {
    if (
      !isRecord(value)
      || typeof value.cwd !== 'string'
      || !path.isAbsolute(value.cwd)
      || path.normalize(value.cwd) === path.parse(path.normalize(value.cwd)).root
    ) {
      throw new Error('Codex runtime resolveRunConfig must return an absolute cwd')
    }
    if (
      value.model !== undefined
      && (
        typeof value.model !== 'string'
        || value.model.length === 0
        || value.model !== value.model.trim()
        || /[\u0000-\u001f\u007f]/.test(value.model)
      )
    ) {
      throw new Error('Codex runtime model must be a non-empty string when provided')
    }
    if (value.mcpServers !== undefined) {
      if (!executionPolicy.capabilities.mcp) {
        throw new Error('Codex MCP configuration requires an MCP-capable binding')
      }
      if (!isRecord(value.mcpServers) || !Object.isFrozen(value.mcpServers)) {
        throw new Error('Codex MCP configuration must be a frozen object snapshot')
      }
      for (const server of Object.values(value.mcpServers)) {
        if (!isRecord(server) || !Object.isFrozen(server)) {
          throw new Error('Codex MCP server entries must be frozen object snapshots')
        }
      }
    }
    return value
  }

  private assertPersistedProviderBinding(
    expected: AgentRuntimeBinding,
    actual: AgentRuntimeBinding,
  ): void {
    this.requireExecutionPolicy(actual)
    if (
      actual.profileId !== expected.profileId
      || actual.adapterVersion !== expected.adapterVersion
      || actual.capabilitySetVersion !== expected.capabilitySetVersion
      || actual.boundAt !== expected.boundAt
      || actual.binaryVersion !== expected.binaryVersion
      || actual.protocolVersion !== expected.protocolVersion
      || actual.providerSessionId !== expected.providerSessionId
    ) {
      throw new Error('Codex provider session binding was not persisted atomically')
    }
  }

  private assertSupportedInput(input: AgentSendInput): void {
    if (typeof input.userMessage !== 'string' || input.userMessage.length === 0) {
      throw new Error('Codex runtime requires a non-empty user message')
    }
    if (
      (input.additionalDirectories?.length ?? 0) > 0
      || (input.mentionedSkills?.length ?? 0) > 0
      || (input.mentionedMcpServers?.length ?? 0) > 0
      || (input.mentionedSessionIds?.length ?? 0) > 0
      || (input.customMcpServers && Object.keys(input.customMcpServers).length > 0)
      || input.permissionModeOverride !== undefined
      || input.automationContext !== undefined
      || input.triggeredBy === 'automation'
      || input.triggeredBy === 'delegation'
    ) {
      throw new Error('Codex runtime does not support this Agent input capability')
    }
  }

  private assertSupportedQueueInput(input: AgentQueueMessageInput): void {
    if (
      !isRecord(input)
      || typeof input.sessionId !== 'string'
      || input.sessionId.length === 0
      || typeof input.userMessage !== 'string'
      || input.userMessage.length === 0
      || (input.rawUserMessage !== undefined && typeof input.rawUserMessage !== 'string')
      || (input.uuid !== undefined && typeof input.uuid !== 'string')
      || (input.interrupt !== undefined && typeof input.interrupt !== 'boolean')
    ) {
      throw new Error('Codex queue input is invalid')
    }
    if (input.interrupt) {
      throw new Error(
        'Codex queue interrupt=true is unsupported because turn/steer cannot preserve interrupt semantics',
      )
    }
    if (
      Object.keys(input).some(key => !CODEX_QUEUE_INPUT_FIELDS.has(key))
      || hasUnsupportedMentions(input.mentionedSkills)
      || hasUnsupportedMentions(input.mentionedMcpServers)
      || hasUnsupportedMentions(input.mentionedSessionIds)
    ) {
      throw new Error('Codex queue does not support mentions or custom input capabilities')
    }
  }

  private requireRuntimeProfile(
    expectedId: string,
    profile: CodexAppServerProfile,
  ): CodexAppServerProfile {
    if (
      !isRecord(profile)
      || profile.id !== expectedId
      || typeof profile.codexHome !== 'string'
      || !path.isAbsolute(profile.codexHome)
    ) {
      throw new Error(`Codex profile resolver returned an invalid profile: ${expectedId}`)
    }
    return profile
  }

  private requireExecutionPolicy(
    binding: AgentRuntimeBinding,
  ): Readonly<CodexExecutionPolicy> {
    if (
      !isAgentRuntimeBinding(binding)
      || binding.kind !== this.kind
      || binding.binaryVersion !== CODEX_APP_SERVER_PROTOCOL.codexVersion
      || binding.protocolVersion !== CODEX_APP_SERVER_PROTOCOL.protocolVersion
      || binding.adapterVersion !== CODEX_APP_SERVER_PROTOCOL.adapterVersion
    ) {
      throw new Error('Codex runtime requires a compatible codex-app-server binding')
    }
    return resolveCodexExecutionPolicy(binding.capabilitySetVersion, {
      workspaceWriteEnabled: this.workspaceWriteEnabled,
    })
  }

  private assertNotDisposed(): void {
    if (!this.disposed) return
    throw new Error('Codex runtime controller has been disposed')
  }
}

function terminalOutcome(notification: AppServerNotification): TerminalOutcome {
  const params = isRecord(notification.params) ? notification.params : undefined
  const turn = params && isRecord(params.turn) ? params.turn : undefined
  const status = turn?.status

  if (status === 'completed') return { status: 'completed' }
  if (status === 'interrupted') return { status: 'stopped' }
  if (status === 'failed') {
    const error = turn && isRecord(turn.error) && typeof turn.error.message === 'string'
      ? turn.error.message
      : 'Codex turn failed'
    return { status: 'failed', error }
  }
  return { status: 'failed', error: 'Codex turn/completed had an invalid status' }
}

function hostInteractionCloseReasonForTerminal(
  notification: AppServerNotification,
): CodexHostInteractionCloseReason {
  const params = isRecord(notification.params) ? notification.params : undefined
  const turn = params && isRecord(params.turn) ? params.turn : undefined
  if (turn?.status === 'completed') return 'turn_completed'
  if (turn?.status === 'interrupted') return 'interrupted'
  return 'runtime_exited'
}

function createDeferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void
  let settled = false
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve
  })

  return {
    promise,
    resolve(value) {
      if (settled) return
      settled = true
      resolvePromise(value)
    },
  }
}

function requireResponseId(value: unknown, label: string): string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > 256
    || value !== value.trim()
    || /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new Error(`${label} is invalid`)
  }
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasUnsupportedMentions(value: unknown): boolean {
  return value !== undefined && (!Array.isArray(value) || value.length > 0)
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}
