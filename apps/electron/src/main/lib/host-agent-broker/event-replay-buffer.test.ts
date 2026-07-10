import { describe, expect, test } from 'bun:test'

import {
  HostAgentReplayBuffer,
  HostAgentReplayBufferError,
} from './event-replay-buffer'

describe('HostAgentReplayBuffer', () => {
  test('assigns monotonic IDs and replays strictly after the cursor', () => {
    const buffer = new HostAgentReplayBuffer<{ message: string }>()
    const first = buffer.append({ message: 'one' })
    const second = buffer.append({ message: 'two' })
    const third = buffer.append({ message: 'three' })

    expect(first.id).toBe('1')
    expect(second.id).toBe('2')
    expect(third.id).toBe('3')
    expect(buffer.readAfter().map(record => record.id)).toEqual(['1', '2', '3'])
    expect(buffer.readAfter('1').map(record => record.id)).toEqual(['2', '3'])
    expect(buffer.readAfter('3')).toEqual([])
    expect(buffer.latestEventId()).toBe('3')
  })

  test('lets an encoded event carry the broker-owned ID and sequence', () => {
    const buffer = new HostAgentReplayBuffer<{ eventId: string; sequence: number }>()
    const record = buffer.appendWithId((eventId, sequence) => ({ eventId, sequence }))

    expect(record.id).toBe('1')
    expect(record.value).toEqual({ eventId: '1', sequence: 1 })
    expect(JSON.parse(record.encoded)).toEqual(record.value)
  })

  test('evicts by event count and reports a stale cursor as a replay gap', () => {
    const buffer = new HostAgentReplayBuffer<number>({ maxEvents: 2 })
    buffer.append(1)
    buffer.append(2)
    buffer.append(3)

    expect(buffer.readAfter('1').map(record => record.value)).toEqual([2, 3])
    expect(() => buffer.readAfter('0')).toThrow(
      new HostAgentReplayBufferError(
        'replay_gap',
        'Last-Event-ID is older than the retained event window',
      ),
    )
  })

  test('evicts by encoded byte budget while retaining a contiguous suffix', () => {
    const sample = new HostAgentReplayBuffer<string>({ maxBytes: 40 })
    sample.append('1234567890')
    sample.append('abcdefghij')

    expect(sample.size().events).toBe(1)
    expect(sample.readAfter().map(record => record.value)).toEqual(['abcdefghij'])
  })

  test('rejects one oversized event without advancing the sequence', () => {
    const buffer = new HostAgentReplayBuffer<string>({ maxBytes: 32 })

    expect(() => buffer.append('x'.repeat(64))).toThrow(
      new HostAgentReplayBufferError(
        'event_too_large',
        'Host Agent event exceeds the replay byte budget',
      ),
    )
    expect(buffer.append('ok').id).toBe('1')
  })

  test.each(['', '01', '-1', '1.0', ' 1', '1 ', '9007199254740992'])(
    'rejects hostile Last-Event-ID %p',
    (cursor) => {
      const buffer = new HostAgentReplayBuffer<number>()
      buffer.append(1)
      expect(() => buffer.readAfter(cursor)).toThrow(HostAgentReplayBufferError)
    },
  )

  test('rejects a cursor newer than the latest event', () => {
    const buffer = new HostAgentReplayBuffer<number>()
    buffer.append(1)

    expect(() => buffer.readAfter('2')).toThrow(
      new HostAgentReplayBufferError(
        'invalid_cursor',
        'Last-Event-ID is newer than the latest event',
      ),
    )
  })

  test('allows only cursor zero when the buffer has never received an event', () => {
    const buffer = new HostAgentReplayBuffer<number>()
    expect(buffer.readAfter()).toEqual([])
    expect(buffer.readAfter('0')).toEqual([])
    expect(() => buffer.readAfter('1')).toThrow(HostAgentReplayBufferError)
  })

  test('is fail-closed after disposal', () => {
    const buffer = new HostAgentReplayBuffer<number>()
    buffer.append(1)
    buffer.dispose()
    buffer.dispose()

    expect(() => buffer.append(2)).toThrow(
      new HostAgentReplayBufferError(
        'buffer_disposed',
        'Host Agent replay buffer is disposed',
      ),
    )
    expect(() => buffer.readAfter()).toThrow(HostAgentReplayBufferError)
    expect(() => buffer.size()).toThrow(HostAgentReplayBufferError)
  })

  test('validates configured bounds and encoder output', () => {
    expect(() => new HostAgentReplayBuffer({ maxEvents: 0 })).toThrow(RangeError)
    expect(() => new HostAgentReplayBuffer({ maxBytes: 16 * 1024 * 1024 + 1 }))
      .toThrow(RangeError)

    const badEncoder = new HostAgentReplayBuffer<number>({
      encode: (() => undefined) as unknown as (value: number) => string,
    })
    expect(() => badEncoder.append(1)).toThrow(TypeError)
  })
})
