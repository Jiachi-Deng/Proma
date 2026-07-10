import { randomUUID } from 'node:crypto'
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
  AgentSendInput,
  PromaPermissionMode,
  RewindSessionResult,
} from '@proma/shared'
import type {
  AgentOrchestrator,
  SessionCallbacks,
} from '../../agent-orchestrator'

export type ClaudeRuntimeOrchestrator = Pick<
  AgentOrchestrator,
  | 'sendMessage'
  | 'stop'
  | 'queueMessage'
  | 'isActive'
  | 'stopAll'
  | 'updateSessionPermissionMode'
  | 'rewindSession'
>

export interface ClaudeRuntimeControllerOptions {
  bindingForSession?: (sessionId: string) => AgentRuntimeBinding
  createRunId?: () => string
  createEventId?: () => string
  now?: () => number
}

interface ActiveClaudeRun {
  runId: string
  binding: AgentRuntimeBinding
  sequence: number
  stopped: boolean
}

export const CLAUDE_RUNTIME_CAPABILITIES: Readonly<AgentRuntimeCapabilities> = Object.freeze({
  textStreaming: true,
  reasoning: true,
  usage: true,
  history: true,
  interrupt: true,
  queue: true,
  commandExecution: true,
  fileChanges: true,
  webSearch: true,
  approvals: true,
  requestUserInput: true,
  mcp: true,
  fork: true,
  fileRewind: true,
  automation: true,
  headless: true,
  delegation: true,
  backgroundTasks: true,
})

const NOOP_SESSION_CALLBACKS: SessionCallbacks = {
  onError: () => undefined,
  onComplete: () => undefined,
  onTitleUpdated: () => undefined,
}

/** Claude-specific adapter around the existing AgentOrchestrator. */
export class ClaudeRuntimeController implements AgentRuntimeController {
  readonly kind = 'claude-sdk' as const

  private readonly activeRuns = new Map<string, Set<ActiveClaudeRun>>()
  private readonly bindingForSession: (sessionId: string) => AgentRuntimeBinding
  private readonly createRunId: () => string
  private readonly createEventId: () => string
  private readonly now: () => number
  private disposed = false
  private disposePromise?: Promise<void>

  constructor(
    private readonly orchestrator: ClaudeRuntimeOrchestrator,
    options: ClaudeRuntimeControllerOptions = {},
  ) {
    this.now = options.now ?? Date.now
    this.bindingForSession = options.bindingForSession
      ?? (() => createDefaultClaudeRuntimeBinding({ boundAt: this.now() }))
    this.createRunId = options.createRunId ?? randomUUID
    this.createEventId = options.createEventId ?? randomUUID
  }

  capabilities(binding: AgentRuntimeBinding): AgentRuntimeCapabilities {
    this.assertClaudeBinding(binding)
    return { ...CLAUDE_RUNTIME_CAPABILITIES }
  }

  run(
    input: AgentSendInput,
    eventSink: AgentRuntimeEventSink,
  ): Promise<AgentRunResult> {
    return this.runWithCallbacks(input, NOOP_SESSION_CALLBACKS, eventSink)
  }

  async runWithCallbacks(
    input: AgentSendInput,
    callbacks: SessionCallbacks,
    eventSink?: AgentRuntimeEventSink,
  ): Promise<AgentRunResult> {
    this.assertNotDisposed()
    const binding = this.bindingForSession(input.sessionId)
    this.assertClaudeBinding(binding)

    const state: ActiveClaudeRun = {
      runId: this.createRunId(),
      binding: Object.freeze({ ...binding }) as AgentRuntimeBinding,
      sequence: 0,
      stopped: false,
    }
    this.addActiveRun(input.sessionId, state)

    try {
      await this.emit(input.sessionId, state, eventSink, 'run.started', {
        status: 'started',
      })

      try {
        // Compatibility boundary: preserve the exact callback object and all
        // existing orchestrator persistence behavior.
        await this.orchestrator.sendMessage(input, callbacks)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await this.emit(input.sessionId, state, eventSink, 'run.failed', {
          status: 'failed',
          error: message,
        })
        throw error
      }

      const status = state.stopped ? 'stopped' : 'completed'
      await this.emit(input.sessionId, state, eventSink, `run.${status}`, {
        status,
      })

      return {
        runId: state.runId,
        sessionId: input.sessionId,
        runtimeBinding: state.binding,
        status,
      }
    } finally {
      this.removeActiveRun(input.sessionId, state)
    }
  }

  async stop(sessionId: string): Promise<void> {
    for (const state of this.activeRuns.get(sessionId) ?? []) {
      state.stopped = true
    }
    this.orchestrator.stop(sessionId)
  }

  async queue(input: AgentQueueMessageInput): Promise<void> {
    await this.queueWithResult(input)
  }

  queueMessage(input: AgentQueueMessageInput): Promise<string> {
    return this.queueWithResult(input)
  }

  queueWithResult(input: AgentQueueMessageInput): Promise<string> {
    return this.orchestrator.queueMessage(
      input.sessionId,
      input.userMessage,
      input.rawUserMessage,
      undefined,
      input.uuid,
      { interrupt: input.interrupt },
      input.mentionedSkills,
      input.mentionedMcpServers,
      input.mentionedSessionIds,
    )
  }

  isActive(sessionId: string): boolean {
    return this.orchestrator.isActive(sessionId)
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise

    this.disposed = true
    for (const states of this.activeRuns.values()) {
      for (const state of states) state.stopped = true
    }
    try {
      // before-quit callers depend on Claude process cleanup starting before
      // the synchronous stopAllAgents() wrapper returns.
      this.orchestrator.stopAll()
      this.disposePromise = Promise.resolve()
    } catch (error) {
      this.disposePromise = Promise.reject(error)
    }
    return this.disposePromise
  }

  updateSessionPermissionMode(
    sessionId: string,
    mode: PromaPermissionMode,
  ): Promise<void> {
    return this.orchestrator.updateSessionPermissionMode(sessionId, mode)
  }

  rewindSession(
    sessionId: string,
    assistantMessageUuid: string,
  ): Promise<RewindSessionResult> {
    return this.orchestrator.rewindSession(sessionId, assistantMessageUuid)
  }

  private async emit(
    sessionId: string,
    state: ActiveClaudeRun,
    eventSink: AgentRuntimeEventSink | undefined,
    type: string,
    payload: object,
  ): Promise<void> {
    if (!eventSink) return

    await eventSink({
      schemaVersion: 1,
      eventId: this.createEventId(),
      runId: state.runId,
      sequence: state.sequence++,
      runtime: this.kind,
      sessionId,
      ...(state.binding.providerSessionId === undefined
        ? {}
        : { providerSessionId: state.binding.providerSessionId }),
      type,
      timestamp: this.now(),
      payload,
    })
  }

  private addActiveRun(sessionId: string, state: ActiveClaudeRun): void {
    const states = this.activeRuns.get(sessionId) ?? new Set<ActiveClaudeRun>()
    states.add(state)
    this.activeRuns.set(sessionId, states)
  }

  private removeActiveRun(sessionId: string, state: ActiveClaudeRun): void {
    const states = this.activeRuns.get(sessionId)
    if (!states) return
    states.delete(state)
    if (states.size === 0) this.activeRuns.delete(sessionId)
  }

  private assertClaudeBinding(binding: AgentRuntimeBinding): void {
    if (isAgentRuntimeBinding(binding) && binding.kind === this.kind) return
    throw new Error(`Claude runtime requires a complete claude-sdk binding`)
  }

  private assertNotDisposed(): void {
    if (!this.disposed) return
    throw new Error('Claude runtime controller has been disposed')
  }
}
