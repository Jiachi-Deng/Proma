import type {
  AgentQueueMessageInput,
  AgentRunResult,
  AgentRuntimeBinding,
  AgentRuntimeCapabilities,
  AgentRuntimeController,
  AgentRuntimeEvent,
  AgentRuntimeEventSink,
  AgentRuntimeKind,
  AgentSendInput,
} from '@proma/shared'

export interface FakeRuntimeEventSpec<TPayload = unknown> {
  type: string
  payload: TPayload
  providerSessionId?: string
  turnId?: string
  itemId?: string
}

export interface DeterministicFakeRuntimeOptions {
  kind: AgentRuntimeKind
  capabilities?: Partial<AgentRuntimeCapabilities>
  capabilitiesForBinding?: (
    binding: AgentRuntimeBinding,
    defaults: AgentRuntimeCapabilities,
  ) => AgentRuntimeCapabilities
  binding?: Partial<Omit<AgentRuntimeBinding, 'schemaVersion' | 'kind'>>
  events?: readonly FakeRuntimeEventSpec[]
  timestampStart?: number
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
}

interface FakeRunOutcome {
  status: AgentRunResult['status']
  error?: string
}

interface ActiveFakeRun {
  input: AgentSendInput
  runId: string
  turnId: string
  binding: AgentRuntimeBinding
  eventSink: AgentRuntimeEventSink
  sequence: number
  outcome?: FakeRunOutcome
  outcomeGate: Deferred<FakeRunOutcome>
  startedGate: Deferred<void>
  finishedGate: Deferred<void>
}

const TERMINAL_EVENT_TYPES = new Set([
  'run.completed',
  'run.stopped',
  'run.failed',
])

const NO_CAPABILITIES: AgentRuntimeCapabilities = {
  textStreaming: false,
  reasoning: false,
  usage: false,
  history: false,
  interrupt: false,
  queue: false,
  commandExecution: false,
  fileChanges: false,
  webSearch: false,
  approvals: false,
  requestUserInput: false,
  mcp: false,
  fork: false,
  fileRewind: false,
  automation: false,
  headless: false,
  delegation: false,
  backgroundTasks: false,
}

export function createFakeRuntimeCapabilities(
  overrides: Partial<AgentRuntimeCapabilities> = {},
): AgentRuntimeCapabilities {
  return { ...NO_CAPABILITIES, ...overrides }
}

/**
 * 由测试显式结束每个 run，不使用 timer，因此事件和生命周期断言可稳定复现。
 */
export class DeterministicFakeRuntimeController implements AgentRuntimeController {
  readonly kind: AgentRuntimeKind

  private readonly defaultCapabilities: AgentRuntimeCapabilities
  private readonly capabilitiesForBinding?: DeterministicFakeRuntimeOptions['capabilitiesForBinding']
  private readonly bindingOverrides: NonNullable<DeterministicFakeRuntimeOptions['binding']>
  private readonly scriptedEvents: readonly FakeRuntimeEventSpec[]
  private readonly activeRuns = new Map<string, ActiveFakeRun>()
  private readonly queueLog: AgentQueueMessageInput[] = []
  private readonly eventLog: AgentRuntimeEvent[] = []
  private runCounter = 0
  private eventCounter = 0
  private queueCounter = 0
  private nextTimestamp: number
  private disposed = false
  private disposePromise?: Promise<void>

  constructor(options: DeterministicFakeRuntimeOptions) {
    this.kind = options.kind
    this.defaultCapabilities = createFakeRuntimeCapabilities(options.capabilities)
    this.capabilitiesForBinding = options.capabilitiesForBinding
    this.bindingOverrides = { ...options.binding }
    this.scriptedEvents = [...(options.events ?? [])]
    this.nextTimestamp = options.timestampStart ?? 1_000

    const terminalEvent = this.scriptedEvents.find((event) => TERMINAL_EVENT_TYPES.has(event.type))
    if (terminalEvent) {
      throw new Error(`Fake runtime script 不可包含终态事件: ${terminalEvent.type}`)
    }
  }

  capabilities(binding: AgentRuntimeBinding): AgentRuntimeCapabilities {
    const defaults = { ...this.defaultCapabilities }
    return this.capabilitiesForBinding
      ? { ...this.capabilitiesForBinding(binding, defaults) }
      : defaults
  }

  bindingFor(sessionId: string): AgentRuntimeBinding {
    return {
      schemaVersion: 1,
      kind: this.kind,
      profileId: `fake-${this.kind}`,
      adapterVersion: 'fake-adapter-v1',
      capabilitySetVersion: 'fake-capabilities-v1',
      boundAt: 100,
      providerSessionId: `${this.kind}:${sessionId}`,
      ...this.bindingOverrides,
    }
  }

  async run(input: AgentSendInput, eventSink: AgentRuntimeEventSink): Promise<AgentRunResult> {
    this.assertNotDisposed()
    if (this.activeRuns.has(input.sessionId)) {
      throw new Error(`Fake runtime 会话已在运行: ${input.sessionId}`)
    }

    const ordinal = ++this.runCounter
    const state: ActiveFakeRun = {
      input,
      runId: `run-${ordinal}`,
      turnId: `turn-${ordinal}`,
      binding: this.bindingFor(input.sessionId),
      eventSink,
      sequence: 1,
      outcomeGate: createDeferred<FakeRunOutcome>(),
      startedGate: createDeferred<void>(),
      finishedGate: createDeferred<void>(),
    }
    this.activeRuns.set(input.sessionId, state)

    try {
      await this.emit(state, {
        type: 'run.started',
        payload: { status: 'started' },
      })
      state.startedGate.resolve(undefined)

      for (const event of this.scriptedEvents) {
        await this.emit(state, event)
      }

      const outcome = await state.outcomeGate.promise
      await this.emit(state, {
        type: terminalEventType(outcome.status),
        payload: outcome.error === undefined
          ? { status: outcome.status }
          : { status: outcome.status, error: outcome.error },
      })

      const result: AgentRunResult = {
        runId: state.runId,
        sessionId: input.sessionId,
        runtimeBinding: { ...state.binding },
        status: outcome.status,
      }
      if (outcome.status === 'failed') {
        result.error = outcome.error ?? 'Fake runtime failed'
      }
      return result
    } finally {
      state.startedGate.resolve(undefined)
      if (this.activeRuns.get(input.sessionId) === state) {
        this.activeRuns.delete(input.sessionId)
      }
      state.finishedGate.resolve(undefined)
    }
  }

  async stop(sessionId: string): Promise<void> {
    const state = this.activeRuns.get(sessionId)
    if (!state) return

    this.settle(state, { status: 'stopped' })
    await state.finishedGate.promise
  }

  async queue(input: AgentQueueMessageInput): Promise<void> {
    this.assertNotDisposed()
    const state = this.activeRuns.get(input.sessionId)
    if (!state) {
      throw new Error(`Fake runtime 会话未运行，无法排队: ${input.sessionId}`)
    }
    if (!this.capabilities(state.binding).queue) {
      throw new Error(`Fake runtime ${this.kind} 不支持 queue capability`)
    }

    const uuid = input.uuid ?? `queue-${++this.queueCounter}`
    this.queueLog.push(cloneQueueInput({ ...input, uuid }))
  }

  isActive(sessionId: string): boolean {
    return this.activeRuns.has(sessionId)
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise

    this.disposed = true
    const activeRuns = [...this.activeRuns.values()]
    for (const state of activeRuns) {
      this.settle(state, { status: 'stopped' })
    }

    this.disposePromise = Promise.all(
      activeRuns.map((state) => state.finishedGate.promise),
    ).then(() => undefined)
    return this.disposePromise
  }

  async waitForRunStarted(sessionId: string): Promise<void> {
    await this.requireActiveRun(sessionId).startedGate.promise
  }

  async completeRun(sessionId: string): Promise<void> {
    const state = this.requireActiveRun(sessionId)
    this.settle(state, { status: 'completed' })
    await state.finishedGate.promise
  }

  async failRun(sessionId: string, error = 'Fake runtime failed'): Promise<void> {
    const state = this.requireActiveRun(sessionId)
    this.settle(state, { status: 'failed', error })
    await state.finishedGate.promise
  }

  queuedMessagesFor(sessionId: string): readonly AgentQueueMessageInput[] {
    return this.queueLog
      .filter((message) => message.sessionId === sessionId)
      .map(cloneQueueInput)
  }

  emittedEvents(): readonly AgentRuntimeEvent[] {
    return [...this.eventLog]
  }

  private settle(state: ActiveFakeRun, outcome: FakeRunOutcome): void {
    if (state.outcome) return
    state.outcome = outcome
    state.outcomeGate.resolve(outcome)
  }

  private requireActiveRun(sessionId: string): ActiveFakeRun {
    const state = this.activeRuns.get(sessionId)
    if (!state) {
      throw new Error(`Fake runtime 会话未运行: ${sessionId}`)
    }
    return state
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error(`Fake runtime ${this.kind} 已 dispose`)
    }
  }

  private async emit(state: ActiveFakeRun, spec: FakeRuntimeEventSpec): Promise<void> {
    const providerSessionId = spec.providerSessionId ?? state.binding.providerSessionId
    const event: AgentRuntimeEvent = {
      schemaVersion: 1,
      eventId: `event-${++this.eventCounter}`,
      runId: state.runId,
      sequence: state.sequence++,
      runtime: this.kind,
      sessionId: state.input.sessionId,
      ...(providerSessionId === undefined ? {} : { providerSessionId }),
      turnId: spec.turnId ?? state.turnId,
      ...(spec.itemId === undefined ? {} : { itemId: spec.itemId }),
      type: spec.type,
      timestamp: this.nextTimestamp++,
      payload: spec.payload,
    }

    await state.eventSink(event)
    this.eventLog.push(event)
  }
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function terminalEventType(status: AgentRunResult['status']): string {
  switch (status) {
    case 'completed':
      return 'run.completed'
    case 'stopped':
      return 'run.stopped'
    case 'failed':
      return 'run.failed'
  }
}

function cloneQueueInput(input: AgentQueueMessageInput): AgentQueueMessageInput {
  return {
    ...input,
    mentionedSkills: input.mentionedSkills ? [...input.mentionedSkills] : undefined,
    mentionedMcpServers: input.mentionedMcpServers ? [...input.mentionedMcpServers] : undefined,
    mentionedSessionIds: input.mentionedSessionIds ? [...input.mentionedSessionIds] : undefined,
  }
}
