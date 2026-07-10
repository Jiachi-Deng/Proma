import type { AgentRuntimeEvent, AgentStreamPayload, SDKMessage } from '@proma/shared'
import {
  CodexCompatProjector,
  type CodexCompatProjection,
} from './codex-compat-projector'

export const DEFAULT_CODEX_COMPAT_BATCH_MS = 50

export interface CodexCompatibilityBridgeClock {
  setTimeout(callback: () => void, delayMs: number): unknown
  clearTimeout(handle: unknown): void
}

export interface CodexCompatibilityBridgeOptions {
  persistMessages(sessionId: string, messages: SDKMessage[]): void
  emit(sessionId: string, payload: AgentStreamPayload): void
  batchMs?: number
  clock?: CodexCompatibilityBridgeClock
}

interface PendingProjection {
  order: number
  projection: CodexCompatProjection
}

interface RunProjectionState {
  sessionId: string
  projector: CodexCompatProjector
  pending: Map<string, PendingProjection>
  nextOrder: number
  timer?: unknown
}

const SYSTEM_CLOCK: CodexCompatibilityBridgeClock = {
  setTimeout(callback, delayMs) {
    const handle = setTimeout(callback, delayMs)
    handle.unref?.()
    return handle
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

/**
 * Converts persisted Runtime Events into the temporary SDKMessage surface.
 * Transient deltas are batched in memory; persistent messages are cached before
 * they are emitted to the renderer.
 */
export class CodexCompatibilityBridge {
  private readonly states = new Map<string, RunProjectionState>()
  private readonly persistMessages: CodexCompatibilityBridgeOptions['persistMessages']
  private readonly emit: CodexCompatibilityBridgeOptions['emit']
  private readonly batchMs: number
  private readonly clock: CodexCompatibilityBridgeClock
  private disposed = false
  private timerError?: Error

  constructor(options: CodexCompatibilityBridgeOptions) {
    if (!options || typeof options !== 'object') {
      throw new TypeError('Codex compatibility bridge options are required')
    }
    this.persistMessages = options.persistMessages
    this.emit = options.emit
    this.batchMs = options.batchMs ?? DEFAULT_CODEX_COMPAT_BATCH_MS
    this.clock = options.clock ?? SYSTEM_CLOCK
    if (!Number.isSafeInteger(this.batchMs) || this.batchMs < 1) {
      throw new TypeError('Codex compatibility batchMs must be a positive safe integer')
    }
  }

  handle(event: AgentRuntimeEvent): void {
    this.assertActive()
    if (this.timerError) throw this.timerError
    if (event.runtime !== 'codex-app-server') {
      throw new TypeError('Codex compatibility bridge only accepts Codex Runtime Events')
    }

    const existing = this.states.get(event.runId)
    if (existing && existing.sessionId !== event.sessionId) {
      throw new Error('Codex compatibility runId cannot cross Proma sessions')
    }
    const state = existing ?? {
      sessionId: event.sessionId,
      projector: new CodexCompatProjector(),
      pending: new Map<string, PendingProjection>(),
      nextOrder: 1,
    }
    const projections = state.projector.project(event)
    if (
      !existing
      && (event.type === 'run.started' || projections.length > 0 || state.projector.hasState())
    ) {
      this.states.set(event.runId, state)
    }
    for (const projection of projections) {
      if (projection.durability === 'persistent') {
        this.flushState(event.sessionId, state)
        this.persistMessages(event.sessionId, [projection.message])
        this.emitProjection(event.sessionId, projection)
      } else {
        this.queueTransient(event.sessionId, state, projection)
      }
    }

    if (isRunTerminal(event.type)) {
      this.flushState(event.sessionId, state)
      this.deleteState(event.runId, state)
    }
  }

  flush(runId: string, sessionId: string): void {
    this.assertActive()
    if (this.timerError) throw this.timerError
    const state = this.states.get(runId)
    if (state) this.flushState(sessionId, state)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const state of this.states.values()) {
      if (state.timer !== undefined) this.clock.clearTimeout(state.timer)
    }
    this.states.clear()
  }

  private queueTransient(
    sessionId: string,
    state: RunProjectionState,
    projection: CodexCompatProjection,
  ): void {
    const key = codexCompatTransientBatchKey(projection.message)
    const existing = state.pending.get(key)
    if (existing) {
      existing.projection = {
        ...projection,
        message: mergeTransientMessages(existing.projection.message, projection.message),
      }
    } else {
      state.pending.set(key, { order: state.nextOrder++, projection })
    }
    if (state.timer !== undefined) return
    state.timer = this.clock.setTimeout(() => {
      state.timer = undefined
      try {
        this.flushState(sessionId, state)
      } catch (error) {
        this.timerError = toError(error)
      }
    }, this.batchMs)
  }

  private flushState(sessionId: string, state: RunProjectionState): void {
    if (state.timer !== undefined) {
      this.clock.clearTimeout(state.timer)
      state.timer = undefined
    }
    const pending = [...state.pending.values()].sort((left, right) => left.order - right.order)
    state.pending.clear()
    for (const entry of pending) this.emitProjection(sessionId, entry.projection)
  }

  private emitProjection(sessionId: string, projection: CodexCompatProjection): void {
    this.emit(sessionId, { kind: 'sdk_message', message: projection.message })
  }

  private deleteState(runId: string, state: RunProjectionState): void {
    if (this.states.get(runId) === state) this.states.delete(runId)
  }

  private assertActive(): void {
    if (!this.disposed) return
    throw new Error('Codex compatibility bridge is disposed')
  }
}

export function rebuildCodexCompatMessages(events: readonly AgentRuntimeEvent[]): SDKMessage[] {
  const projector = new CodexCompatProjector()
  const messages: SDKMessage[] = []
  for (const event of events) {
    for (const projection of projector.project(event)) {
      if (projection.durability === 'persistent') messages.push(projection.message)
    }
  }
  return messages
}

export function codexCompatTransientBatchKey(message: SDKMessage): string {
  const record = message as Record<string, unknown>
  if (record.type === 'tool_progress') {
    return JSON.stringify([record.session_id, record.tool_use_id, 'tool_progress'])
  }
  const body = asRecord(record.message)
  const content = Array.isArray(body?.content) ? body.content : []
  const first = asRecord(content[0])
  const kind = body?.usage ? 'usage' : first?.type === 'thinking' ? 'thinking' : 'text'
  return JSON.stringify([record.session_id, record.uuid, kind])
}

function mergeTransientMessages(previous: SDKMessage, next: SDKMessage): SDKMessage {
  const previousRecord = previous as Record<string, unknown>
  const nextRecord = next as Record<string, unknown>
  const previousBody = asRecord(previousRecord.message)
  const nextBody = asRecord(nextRecord.message)
  if (nextBody?.usage) return next

  const previousContent = Array.isArray(previousBody?.content) ? previousBody.content : []
  const nextContent = Array.isArray(nextBody?.content) ? nextBody.content : []
  const previousBlock = asRecord(previousContent[0])
  const nextBlock = asRecord(nextContent[0])
  if (previousBlock?.type === 'text' && nextBlock?.type === 'text') {
    return withMergedContent(next, 'text', previousBlock.text, nextBlock.text)
  }
  if (previousBlock?.type === 'thinking' && nextBlock?.type === 'thinking') {
    return withMergedContent(next, 'thinking', previousBlock.thinking, nextBlock.thinking)
  }
  return next
}

function withMergedContent(
  message: SDKMessage,
  type: 'text' | 'thinking',
  previous: unknown,
  next: unknown,
): SDKMessage {
  if (typeof previous !== 'string' || typeof next !== 'string') return message
  const record = message as Record<string, unknown>
  const body = asRecord(record.message)
  if (!body) return message
  return {
    ...record,
    message: {
      ...body,
      content: [type === 'text'
        ? { type, text: previous + next }
        : { type, thinking: previous + next }],
    },
  } as SDKMessage
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function isRunTerminal(type: string): boolean {
  return type === 'run.completed' || type === 'run.stopped' || type === 'run.failed'
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}
