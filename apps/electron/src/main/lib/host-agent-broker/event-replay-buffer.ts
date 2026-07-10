const DEFAULT_MAX_EVENTS = 512
const DEFAULT_MAX_BYTES = 1024 * 1024
const MAX_CONFIGURED_EVENTS = 10_000
const MAX_CONFIGURED_BYTES = 16 * 1024 * 1024
const SSE_RECORD_OVERHEAD_BYTES = 16

export type HostAgentReplayBufferErrorCode =
  | 'buffer_disposed'
  | 'event_too_large'
  | 'invalid_cursor'
  | 'replay_gap'

export class HostAgentReplayBufferError extends Error {
  constructor(
    readonly code: HostAgentReplayBufferErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'HostAgentReplayBufferError'
  }
}

export interface HostAgentReplayRecord<T> {
  readonly id: string
  readonly value: T
  readonly encoded: string
}

export interface HostAgentReplayBufferOptions<T> {
  readonly maxEvents?: number
  readonly maxBytes?: number
  readonly encode?: (value: T) => string
}

interface StoredRecord<T> extends HostAgentReplayRecord<T> {
  readonly sequence: number
  readonly bytes: number
}

/**
 * Keeps a bounded, contiguous suffix of public Host Agent events. A stale SSE
 * cursor fails explicitly instead of silently skipping module-visible events.
 */
export class HostAgentReplayBuffer<T> {
  private readonly maxEvents: number
  private readonly maxBytes: number
  private readonly encode: (value: T) => string
  private readonly records: StoredRecord<T>[] = []
  private nextSequence = 1
  private retainedBytes = 0
  private disposed = false

  constructor(options: HostAgentReplayBufferOptions<T> = {}) {
    this.maxEvents = boundedInteger(
      options.maxEvents ?? DEFAULT_MAX_EVENTS,
      'maxEvents',
      MAX_CONFIGURED_EVENTS,
    )
    this.maxBytes = boundedInteger(
      options.maxBytes ?? DEFAULT_MAX_BYTES,
      'maxBytes',
      MAX_CONFIGURED_BYTES,
    )
    this.encode = options.encode ?? defaultEncode
  }

  append(value: T): HostAgentReplayRecord<T> {
    return this.appendWithId(() => value)
  }

  appendWithId(createValue: (id: string, sequence: number) => T): HostAgentReplayRecord<T> {
    this.assertOpen()
    if (!Number.isSafeInteger(this.nextSequence)) {
      throw new HostAgentReplayBufferError(
        'event_too_large',
        'Host Agent event sequence is exhausted',
      )
    }

    const sequence = this.nextSequence
    const id = String(sequence)
    const value = createValue(id, sequence)
    const encoded = this.encode(value)
    if (typeof encoded !== 'string') {
      throw new TypeError('Host Agent event encoder must return a string')
    }

    const bytes = Buffer.byteLength(encoded, 'utf8')
      + Buffer.byteLength(id, 'utf8')
      + SSE_RECORD_OVERHEAD_BYTES

    if (bytes > this.maxBytes) {
      throw new HostAgentReplayBufferError(
        'event_too_large',
        'Host Agent event exceeds the replay byte budget',
      )
    }

    const record = Object.freeze({ id, value, encoded, sequence, bytes })
    this.nextSequence += 1
    this.records.push(record)
    this.retainedBytes += bytes
    this.evictOldestRecords()
    return record
  }

  readAfter(lastEventId?: string): readonly HostAgentReplayRecord<T>[] {
    this.assertOpen()
    if (this.records.length === 0) {
      if (lastEventId === undefined || parseCursor(lastEventId) === 0) return []
      throw new HostAgentReplayBufferError(
        'invalid_cursor',
        'Last-Event-ID does not exist',
      )
    }

    const oldest = this.records[0]!
    const latest = this.records[this.records.length - 1]!
    const cursor = lastEventId === undefined ? oldest.sequence - 1 : parseCursor(lastEventId)

    if (cursor > latest.sequence) {
      throw new HostAgentReplayBufferError(
        'invalid_cursor',
        'Last-Event-ID is newer than the latest event',
      )
    }
    if (cursor < oldest.sequence - 1) {
      throw new HostAgentReplayBufferError(
        'replay_gap',
        'Last-Event-ID is older than the retained event window',
      )
    }

    const firstIndex = Math.max(0, cursor - oldest.sequence + 1)
    return this.records.slice(firstIndex)
  }

  latestEventId(): string | undefined {
    this.assertOpen()
    return this.records.at(-1)?.id
  }

  size(): { readonly events: number; readonly bytes: number } {
    this.assertOpen()
    return Object.freeze({ events: this.records.length, bytes: this.retainedBytes })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.records.length = 0
    this.retainedBytes = 0
  }

  private evictOldestRecords(): void {
    while (this.records.length > this.maxEvents || this.retainedBytes > this.maxBytes) {
      const removed = this.records.shift()
      if (!removed) return
      this.retainedBytes -= removed.bytes
    }
  }

  private assertOpen(): void {
    if (this.disposed) {
      throw new HostAgentReplayBufferError(
        'buffer_disposed',
        'Host Agent replay buffer is disposed',
      )
    }
  }
}

function defaultEncode<T>(value: T): string {
  const encoded = JSON.stringify(value)
  if (encoded === undefined) {
    throw new TypeError('Host Agent event is not JSON serializable')
  }
  return encoded
}

function boundedInteger(value: number, name: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new RangeError(`${name} must be an integer between 1 and ${maximum}`)
  }
  return value
}

function parseCursor(value: string): number {
  if (!/^(?:0|[1-9]\d*)$/.test(value)) {
    throw new HostAgentReplayBufferError(
      'invalid_cursor',
      'Last-Event-ID must be a canonical non-negative integer',
    )
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) {
    throw new HostAgentReplayBufferError(
      'invalid_cursor',
      'Last-Event-ID is outside the supported range',
    )
  }
  return parsed
}
