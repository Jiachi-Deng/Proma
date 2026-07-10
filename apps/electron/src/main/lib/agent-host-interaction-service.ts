import { randomUUID } from 'node:crypto'
import {
  AGENT_HOST_INTERACTION_SCHEMA_VERSION,
  parseAgentHostInteractionRequest,
  parseAgentHostInteractionResponse,
  type AgentHostInteractionRequest,
  type AgentHostInteractionResolutionReason,
  type AgentHostInteractionResponse,
  type PromaEvent,
} from '@proma/shared'

export const DEFAULT_AGENT_HOST_INTERACTION_TIMEOUT_MS = 5 * 60_000
export const MAX_AGENT_HOST_INTERACTION_TIMEOUT_MS = 24 * 60 * 60_000

export const AGENT_HOST_INTERACTION_CANCEL_REASONS = [
  'turn_completed',
  'interrupted',
  'runtime_exited',
  'app_shutdown',
] as const satisfies readonly AgentHostInteractionResolutionReason[]

export type AgentHostInteractionCancelReason =
  typeof AGENT_HOST_INTERACTION_CANCEL_REASONS[number]

export type AgentHostInteractionRequestContext = Omit<
  AgentHostInteractionRequest,
  'schemaVersion' | 'requestId' | 'createdAt'
> & {
  readonly schemaVersion?: typeof AGENT_HOST_INTERACTION_SCHEMA_VERSION
}

export type AgentHostInteractionEvent = Extract<
  PromaEvent,
  { type: 'host_interaction_requested' | 'host_interaction_resolved' }
>

export interface AgentHostInteractionTimer {
  setTimeout(callback: () => void, delayMs: number): unknown
  clearTimeout(handle: unknown): void
}

export type AgentHostInteractionPublish = (
  sessionId: string,
  event: AgentHostInteractionEvent,
) => void

export interface AgentHostInteractionServiceOptions {
  readonly publish: AgentHostInteractionPublish
  readonly createId?: () => string
  readonly now?: () => number
  readonly timer?: AgentHostInteractionTimer
  readonly timeoutMs?: number
}

export interface AgentHostInteractionRequestOptions {
  readonly timeoutMs?: number
  /** Main-process-only hook. It runs synchronously after pending is stored and before publish. */
  readonly onCreated?: (requestId: string) => void
}

export interface AgentHostInteractionRespondResult {
  readonly accepted: boolean
}

export type AgentHostInteractionServiceErrorCode =
  | 'duplicate_request_id'
  | 'invalid_request'
  | 'creation_hook_failed'
  | 'publish_failed'

const SERVICE_ERROR_MESSAGES: Record<AgentHostInteractionServiceErrorCode, string> = {
  duplicate_request_id: 'Agent Host interaction request ID is already pending',
  invalid_request: 'Agent Host interaction request is invalid',
  creation_hook_failed: 'Agent Host interaction request could not be initialized',
  publish_failed: 'Agent Host interaction request could not be published',
}

export class AgentHostInteractionServiceError extends Error {
  constructor(readonly code: AgentHostInteractionServiceErrorCode) {
    super(SERVICE_ERROR_MESSAGES[code])
    this.name = 'AgentHostInteractionServiceError'
  }
}

export class AgentHostInteractionClosedError extends Error {
  readonly code = 'closed' as const

  constructor(readonly reason: AgentHostInteractionResolutionReason) {
    super(`Agent Host interaction closed: ${reason}`)
    this.name = 'AgentHostInteractionClosedError'
  }
}

interface PendingInteraction {
  readonly request: AgentHostInteractionRequest
  readonly resolve: (response: AgentHostInteractionResponse) => void
  readonly reject: (error: Error) => void
  timerHandle?: unknown
  timerScheduled: boolean
}

const SYSTEM_TIMER: AgentHostInteractionTimer = {
  setTimeout(callback, delayMs) {
    return setTimeout(callback, delayMs)
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

const ACCEPTED_RESPONSE = Object.freeze({ accepted: true })
const REJECTED_RESPONSE = Object.freeze({ accepted: false })

function isBoundedTimeout(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value > 0
    && value <= MAX_AGENT_HOST_INTERACTION_TIMEOUT_MS
}

function isCancelReason(value: unknown): value is AgentHostInteractionCancelReason {
  return typeof value === 'string'
    && (AGENT_HOST_INTERACTION_CANCEL_REASONS as readonly string[]).includes(value)
}

function ownDataString(value: unknown, key: string): string | null {
  try {
    if (typeof value !== 'object' || value === null) return null
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return descriptor && 'value' in descriptor && typeof descriptor.value === 'string'
      ? descriptor.value
      : null
  } catch {
    return null
  }
}

function cloneValidatedRequest(
  request: AgentHostInteractionRequest,
): AgentHostInteractionRequest {
  const snapshot = structuredClone(request)
  const validated = parseAgentHostInteractionRequest(snapshot)
  if (!validated) throw new AgentHostInteractionServiceError('invalid_request')
  return validated
}

function cloneValidatedResponse(
  response: AgentHostInteractionResponse,
  request: AgentHostInteractionRequest,
): AgentHostInteractionResponse | null {
  try {
    return parseAgentHostInteractionResponse(structuredClone(response), request)
  } catch {
    return null
  }
}

function comparePendingRequests(
  left: AgentHostInteractionRequest,
  right: AgentHostInteractionRequest,
): number {
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1
  if (left.requestId === right.requestId) return 0
  return left.requestId < right.requestId ? -1 : 1
}

export class AgentHostInteractionService {
  private readonly publish: AgentHostInteractionPublish
  private readonly createId: () => string
  private readonly now: () => number
  private readonly timer: AgentHostInteractionTimer
  private readonly timeoutMs: number
  private readonly pendingRequests = new Map<string, PendingInteraction>()

  private disposed = false

  constructor(options: AgentHostInteractionServiceOptions) {
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
      throw new TypeError('Agent Host interaction service options must be an object')
    }
    if (typeof options.publish !== 'function') {
      throw new TypeError('Agent Host interaction publisher is required')
    }

    const createId = options.createId ?? randomUUID
    const now = options.now ?? Date.now
    const timer = options.timer ?? SYSTEM_TIMER
    const timeoutMs = options.timeoutMs ?? DEFAULT_AGENT_HOST_INTERACTION_TIMEOUT_MS

    if (typeof createId !== 'function' || typeof now !== 'function') {
      throw new TypeError('Agent Host interaction identity dependencies are invalid')
    }
    if (typeof timer !== 'object'
      || timer === null
      || typeof timer.setTimeout !== 'function'
      || typeof timer.clearTimeout !== 'function') {
      throw new TypeError('Agent Host interaction timer is invalid')
    }
    if (!isBoundedTimeout(timeoutMs)) {
      throw new TypeError('Agent Host interaction timeout is invalid')
    }

    this.publish = options.publish
    this.createId = createId
    this.now = now
    this.timer = timer
    this.timeoutMs = timeoutMs
  }

  request(
    context: AgentHostInteractionRequestContext,
    options: AgentHostInteractionRequestOptions = {},
  ): Promise<AgentHostInteractionResponse> {
    if (this.disposed) {
      return Promise.reject(new AgentHostInteractionClosedError('broker_disposed'))
    }

    const timeoutMs = options?.timeoutMs ?? this.timeoutMs
    const onCreated = options?.onCreated
    if (!isBoundedTimeout(timeoutMs)
      || (onCreated !== undefined && typeof onCreated !== 'function')) {
      return Promise.reject(new AgentHostInteractionServiceError('invalid_request'))
    }

    const request = this.createRequest(context)
    if (!request) {
      return Promise.reject(new AgentHostInteractionServiceError('invalid_request'))
    }
    if (this.pendingRequests.has(request.requestId)) {
      return Promise.reject(new AgentHostInteractionServiceError('duplicate_request_id'))
    }

    let resolve!: (response: AgentHostInteractionResponse) => void
    let reject!: (error: Error) => void
    const responsePromise = new Promise<AgentHostInteractionResponse>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise
      reject = rejectPromise
    })
    const pending: PendingInteraction = {
      request,
      resolve,
      reject,
      timerScheduled: false,
    }

    // 先登记、建立主进程私有映射，再发布，确保同步 publisher 可以立即回调 respond()。
    this.pendingRequests.set(request.requestId, pending)
    if (onCreated) {
      try {
        onCreated(request.requestId)
      } catch {
        if (this.claim(pending)) {
          pending.reject(new AgentHostInteractionServiceError('creation_hook_failed'))
        }
        return responsePromise
      }
    }

    if (this.pendingRequests.get(request.requestId) !== pending) return responsePromise

    try {
      this.publish(request.sessionId, {
        type: 'host_interaction_requested',
        request: cloneValidatedRequest(request),
      })
    } catch {
      if (this.claim(pending)) {
        pending.reject(new AgentHostInteractionServiceError('publish_failed'))
      }
      return responsePromise
    }

    if (this.pendingRequests.get(request.requestId) !== pending) return responsePromise

    let timerHandle: unknown
    try {
      timerHandle = this.timer.setTimeout(() => {
        this.timeout(request.requestId)
      }, timeoutMs)
    } catch {
      this.close(pending, 'timed_out')
      return responsePromise
    }

    if (this.pendingRequests.get(request.requestId) === pending) {
      pending.timerHandle = timerHandle
      pending.timerScheduled = true
    } else {
      try {
        this.timer.clearTimeout(timerHandle)
      } catch {
        // 已终止的请求不能因异常 timer 实现重新进入 pending。
      }
    }

    return responsePromise
  }

  respond(untrusted: unknown): AgentHostInteractionRespondResult {
    const requestId = ownDataString(untrusted, 'requestId')
    if (!requestId) return REJECTED_RESPONSE

    const pending = this.pendingRequests.get(requestId)
    if (!pending) return REJECTED_RESPONSE

    const parsed = parseAgentHostInteractionResponse(untrusted, pending.request)
    if (!parsed) return REJECTED_RESPONSE

    const response = cloneValidatedResponse(parsed, pending.request)
    if (!response || !this.claim(pending)) return REJECTED_RESPONSE

    pending.resolve(response)
    this.publishResolved(pending.request, 'responded')
    return ACCEPTED_RESPONSE
  }

  listPending(sessionId?: string): AgentHostInteractionRequest[] {
    return [...this.pendingRequests.values()]
      .map(({ request }) => request)
      .filter((request) => sessionId === undefined || request.sessionId === sessionId)
      .sort(comparePendingRequests)
      .map(cloneValidatedRequest)
  }

  resolveProvider(requestId: string): boolean {
    return this.closeByRequestId(requestId, 'provider_resolved')
  }

  cancelRequest(requestId: string, reason: AgentHostInteractionCancelReason): boolean {
    this.assertCancelReason(reason)
    return this.closeByRequestId(requestId, reason)
  }

  cancelRun(runId: string, reason: AgentHostInteractionCancelReason): number {
    this.assertCancelReason(reason)
    return this.closeMatching(({ request }) => request.runId === runId, reason)
  }

  cancelSession(sessionId: string, reason: AgentHostInteractionCancelReason): number {
    this.assertCancelReason(reason)
    return this.closeMatching(({ request }) => request.sessionId === sessionId, reason)
  }

  timeout(requestId: string): boolean {
    return this.closeByRequestId(requestId, 'timed_out')
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.closeMatching(() => true, 'broker_disposed')
  }

  private createRequest(
    context: AgentHostInteractionRequestContext,
  ): AgentHostInteractionRequest | null {
    try {
      if (typeof context !== 'object' || context === null || Array.isArray(context)) return null
      if (Object.prototype.hasOwnProperty.call(context, 'requestId')
        || Object.prototype.hasOwnProperty.call(context, 'createdAt')) {
        return null
      }

      const candidate = {
        schemaVersion: AGENT_HOST_INTERACTION_SCHEMA_VERSION,
        ...context,
        requestId: this.createId(),
        createdAt: this.now(),
      }
      const validated = parseAgentHostInteractionRequest(candidate)
      return validated ? cloneValidatedRequest(validated) : null
    } catch {
      return null
    }
  }

  private closeByRequestId(
    requestId: string,
    reason: AgentHostInteractionResolutionReason,
  ): boolean {
    const pending = this.pendingRequests.get(requestId)
    return pending ? this.close(pending, reason) : false
  }

  private closeMatching(
    predicate: (pending: PendingInteraction) => boolean,
    reason: AgentHostInteractionResolutionReason,
  ): number {
    let closed = 0
    for (const pending of [...this.pendingRequests.values()]) {
      if (predicate(pending) && this.close(pending, reason)) closed += 1
    }
    return closed
  }

  private close(
    pending: PendingInteraction,
    reason: AgentHostInteractionResolutionReason,
  ): boolean {
    if (!this.claim(pending)) return false
    pending.reject(new AgentHostInteractionClosedError(reason))
    this.publishResolved(pending.request, reason)
    return true
  }

  private claim(pending: PendingInteraction): boolean {
    if (this.pendingRequests.get(pending.request.requestId) !== pending) return false
    this.pendingRequests.delete(pending.request.requestId)

    if (pending.timerScheduled) {
      pending.timerScheduled = false
      try {
        this.timer.clearTimeout(pending.timerHandle)
      } catch {
        // Map 已完成 atomic claim，timer 清理失败不能改变 settle 结果。
      }
      pending.timerHandle = undefined
    }
    return true
  }

  private publishResolved(
    request: AgentHostInteractionRequest,
    reason: AgentHostInteractionResolutionReason,
  ): void {
    try {
      this.publish(request.sessionId, {
        type: 'host_interaction_resolved',
        requestId: request.requestId,
        sessionId: request.sessionId,
        reason,
      })
    } catch {
      // 本地 Promise 已经 settle；resolved publisher 失败不能恢复或泄漏回答。
    }
  }

  private assertCancelReason(reason: unknown): asserts reason is AgentHostInteractionCancelReason {
    if (!isCancelReason(reason)) {
      throw new TypeError('Agent Host interaction cancel reason is invalid')
    }
  }
}
