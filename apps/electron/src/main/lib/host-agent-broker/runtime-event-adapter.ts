import {
  isAgentPresentationItem,
  type AgentPresentationItem,
  type AgentRuntimeEvent,
} from '@proma/shared'

import type { HostAgentExecutionPublisher } from './server'

export class HostAgentRuntimeEventAdapterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HostAgentRuntimeEventAdapterError'
  }
}

export interface HostAgentRuntimeEventAdapterOptions {
  readonly runtimeSessionId: string
  readonly hostTurnId: string
  readonly publish: HostAgentExecutionPublisher
  readonly projector: HostAgentPresentationProjector
}

export interface HostAgentPresentationProjector {
  project(event: AgentRuntimeEvent): readonly AgentPresentationItem[]
  reset(): void
}

/** Converts private Codex facts into the closed module-visible event vocabulary. */
export class HostAgentRuntimeEventAdapter {
  private readonly runtimeSessionId: string
  private readonly hostTurnId: string
  private readonly publish: HostAgentExecutionPublisher
  private readonly projector: HostAgentPresentationProjector
  private runId?: string
  private lastSequence = 0

  constructor(options: HostAgentRuntimeEventAdapterOptions) {
    if (!options || typeof options !== 'object') throw new TypeError('Host event adapter options are required')
    if (!isWireId(options.runtimeSessionId) || !isWireId(options.hostTurnId)) {
      throw new TypeError('Host event adapter identities are invalid')
    }
    if (typeof options.publish !== 'function') throw new TypeError('Host event publisher is required')
    if (!isProjector(options.projector)) throw new TypeError('Host presentation projector is required')
    this.runtimeSessionId = options.runtimeSessionId
    this.hostTurnId = options.hostTurnId
    this.publish = options.publish
    this.projector = options.projector
  }

  handle(event: AgentRuntimeEvent): void {
    this.assertEnvelope(event)
    const items = this.projector.project(event)

    if (event.type === 'message.delta' && hasTransientKind(items, 'message')) {
      this.deliver({ type: 'message.delta', delta: requireProviderDelta(event) })
    } else if (
      (event.type === 'reasoning.delta' || event.type === 'reasoning.summary.delta')
      && hasTransientKind(items, 'reasoning')
    ) {
      this.deliver({ type: 'reasoning.delta', delta: requireProviderDelta(event) })
    }

    for (const item of items) {
      if (!shouldPublishPresentationItem(item)) continue
      const rebound = rebindPresentationItem(item, this.runtimeSessionId, this.hostTurnId)
      this.deliver({ type: 'presentation.item', item: rebound })
    }
  }

  reset(): void {
    this.projector.reset()
    this.runId = undefined
    this.lastSequence = 0
  }

  private assertEnvelope(event: AgentRuntimeEvent): void {
    if (
      !event
      || typeof event !== 'object'
      || event.schemaVersion !== 1
      || event.runtime !== 'codex-app-server'
      || event.sessionId !== this.runtimeSessionId
      || !isWireId(event.runId)
      || !isWireId(event.eventId)
      || !Number.isSafeInteger(event.sequence)
      || event.sequence < 1
      || !Number.isSafeInteger(event.timestamp)
      || event.timestamp < 0
    ) {
      throw new HostAgentRuntimeEventAdapterError('Invalid Host Runtime event envelope')
    }

    if (this.runId === undefined) {
      if (event.sequence !== 1) {
        throw new HostAgentRuntimeEventAdapterError('Host Runtime event sequence must start at one')
      }
      this.runId = event.runId
    } else if (event.runId !== this.runId) {
      throw new HostAgentRuntimeEventAdapterError('Host Runtime event run identity changed')
    }
    if (event.sequence !== this.lastSequence + 1) {
      throw new HostAgentRuntimeEventAdapterError('Host Runtime event sequence is not contiguous')
    }
    this.lastSequence = event.sequence
  }

  private deliver(event: Parameters<HostAgentExecutionPublisher>[0]): void {
    if (!this.publish(event)) {
      throw new HostAgentRuntimeEventAdapterError('Host Runtime event delivery was rejected')
    }
  }
}

function hasTransientKind(
  items: readonly AgentPresentationItem[],
  kind: 'message' | 'reasoning',
): boolean {
  return items.some(item => item.kind === kind && item.durability === 'transient')
}

function shouldPublishPresentationItem(item: AgentPresentationItem): boolean {
  if (item.kind === 'status') return false
  if (item.kind === 'message' && item.role === 'user') return false
  if ((item.kind === 'message' || item.kind === 'reasoning') && item.durability === 'transient') {
    return false
  }
  return true
}

function rebindPresentationItem(
  item: AgentPresentationItem,
  sessionId: string,
  turnId: string,
): AgentPresentationItem {
  const { providerSessionId: _privateProviderSessionId, ...publicSource } = item.source
  const candidate = {
    ...item,
    source: {
      ...publicSource,
      sessionId,
      turnId,
    },
  }
  if (!isAgentPresentationItem(candidate)) {
    throw new HostAgentRuntimeEventAdapterError('Projected Host presentation item is invalid')
  }
  return Object.freeze({
    ...candidate,
    source: Object.freeze({ ...candidate.source }),
  }) as AgentPresentationItem
}

function requireProviderDelta(event: AgentRuntimeEvent): string {
  const payload = plainRecord(event.payload)
  const params = payload && plainRecord(payload.get('params'))
  const delta = params?.get('delta')
  if (!params || typeof delta !== 'string' || delta.length === 0) {
    throw new HostAgentRuntimeEventAdapterError('Projected Host delta is missing')
  }
  return delta
}

function plainRecord(value: unknown): ReadonlyMap<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return null
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const keys = Reflect.ownKeys(descriptors)
  if (keys.some(key => typeof key !== 'string')) return null
  const record = new Map<string, unknown>()
  for (const key of keys) {
    if (typeof key !== 'string') return null
    const descriptor = descriptors[key]
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null
    record.set(key, descriptor.value)
  }
  return record
}

function isWireId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 256
    && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
}

function isProjector(value: unknown): value is HostAgentPresentationProjector {
  if (!value || typeof value !== 'object') return false
  const projector = value as Partial<HostAgentPresentationProjector>
  return typeof projector.project === 'function' && typeof projector.reset === 'function'
}
