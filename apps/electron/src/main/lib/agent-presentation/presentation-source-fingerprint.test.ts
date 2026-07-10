import { describe, expect, test } from 'bun:test'
import {
  createPresentationSourceFingerprint,
  type PresentationSourceKind,
} from './presentation-source-fingerprint'

const MAX_RECORD_BYTES = 8 * 1024 * 1024
const MAX_RECORD_COUNT = 100_000
const MAX_TOTAL_RECORDS = 64
const oneByteRecord = Uint8Array.of(1)
const maxRecord = new Uint8Array(MAX_RECORD_BYTES)

type RuntimeSourceRecords = readonly (Uint8Array | Buffer)[]

describe('createPresentationSourceFingerprint', () => {
  test('matches the v1 framing vector and returns metadata only', () => {
    const records = [Buffer.from('alpha'), Uint8Array.from([0, 255, 1])]
    const first = createPresentationSourceFingerprint('claude-sdk-message', records)
    const second = createPresentationSourceFingerprint(
      'claude-sdk-message',
      Object.freeze([...records]),
    )

    expect(first).toEqual({
      sourceFingerprint: 'a9c6c654cab750e610346902df3c7b71b7b2713f2ba7de49d8a0411f40ef4c90',
      sourceRecordCount: 2,
    })
    expect(second).toEqual(first)
    expect(first.sourceFingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(Reflect.ownKeys(first)).toEqual(['sourceFingerprint', 'sourceRecordCount'])
  })

  test('separates source kinds, order, and record boundaries', () => {
    const ordered = [Buffer.from('ab'), Buffer.from('c')]
    const baseline = createPresentationSourceFingerprint('claude-sdk-message', ordered)

    expect(createPresentationSourceFingerprint('codex-runtime-event', ordered))
      .not.toEqual(baseline)
    expect(createPresentationSourceFingerprint('claude-sdk-message', [...ordered].reverse()))
      .not.toEqual(baseline)
    expect(createPresentationSourceFingerprint(
      'claude-sdk-message',
      [Buffer.from('a'), Buffer.from('bc')],
    )).not.toEqual(baseline)
  })

  test('hashes only the exact Buffer view range', () => {
    const backing = Buffer.from([9, 1, 2, 3, 8])
    const view = backing.subarray(1, 4)
    const viewed = createPresentationSourceFingerprint('codex-runtime-event', [view])

    expect(viewed).toEqual(createPresentationSourceFingerprint(
      'codex-runtime-event',
      [Uint8Array.from([1, 2, 3])],
    ))
    expect(viewed).not.toEqual(createPresentationSourceFingerprint(
      'codex-runtime-event',
      [backing],
    ))
  })

  test('allows zero records and enforces the inclusive per-record limit', () => {
    expect(createPresentationSourceFingerprint('claude-sdk-message', []))
      .toMatchObject({ sourceRecordCount: 0 })
    expect(createPresentationSourceFingerprint('claude-sdk-message', [maxRecord]))
      .toMatchObject({ sourceRecordCount: 1 })

    expect(() => createPresentationSourceFingerprint(
      'claude-sdk-message',
      [new Uint8Array(0)],
    )).toThrow(TypeError)
    expect(() => createPresentationSourceFingerprint(
      'claude-sdk-message',
      [new Uint8Array(MAX_RECORD_BYTES + 1)],
    )).toThrow(TypeError)
  })

  test('enforces inclusive record-count and total-byte limits', () => {
    const atCountLimit = Array<Uint8Array>(MAX_RECORD_COUNT).fill(oneByteRecord)
    expect(createPresentationSourceFingerprint('codex-runtime-event', atCountLimit))
      .toMatchObject({ sourceRecordCount: MAX_RECORD_COUNT })
    expect(() => createPresentationSourceFingerprint(
      'codex-runtime-event',
      [...atCountLimit, oneByteRecord],
    )).toThrow(TypeError)

    const atTotalLimit = Array<Uint8Array>(MAX_TOTAL_RECORDS).fill(maxRecord)
    expect(createPresentationSourceFingerprint('codex-runtime-event', atTotalLimit))
      .toMatchObject({ sourceRecordCount: MAX_TOTAL_RECORDS })
    expect(() => createPresentationSourceFingerprint(
      'codex-runtime-event',
      [...atTotalLimit, oneByteRecord],
    )).toThrow(TypeError)
  })

  test('rejects invalid kinds and non-dense or augmented outer arrays', () => {
    let getterCalls = 0
    let trapCalls = 0
    const sparse = Array(1) as Uint8Array[]
    const accessor = [oneByteRecord]
    Object.defineProperty(accessor, '0', {
      enumerable: true,
      get() {
        getterCalls += 1
        return oneByteRecord
      },
    })
    const augmented = [oneByteRecord] as Uint8Array[] & { extra?: Uint8Array }
    augmented.extra = oneByteRecord
    const symbolAugmented = [oneByteRecord]
    Object.defineProperty(symbolAugmented, Symbol('extra'), { value: oneByteRecord })
    const proxied = new Proxy([oneByteRecord], {
      get() {
        trapCalls += 1
        throw new Error('get trap must not run')
      },
      getPrototypeOf() {
        trapCalls += 1
        throw new Error('getPrototypeOf trap must not run')
      },
      getOwnPropertyDescriptor() {
        trapCalls += 1
        throw new Error('descriptor trap must not run')
      },
      ownKeys() {
        trapCalls += 1
        throw new Error('ownKeys trap must not run')
      },
    })

    expect(() => createPresentationSourceFingerprint(
      'invalid-kind' as PresentationSourceKind,
      [],
    )).toThrow(TypeError)
    for (const value of [{}, sparse, accessor, augmented, symbolAugmented, proxied]) {
      expect(() => createPresentationSourceFingerprint(
        'claude-sdk-message',
        value as RuntimeSourceRecords,
      )).toThrow(TypeError)
    }
    expect(getterCalls).toBe(0)
    expect(trapCalls).toBe(0)
  })

  test('rejects invalid, proxied, and shared-memory records without traps', () => {
    let trapCalls = 0
    const proxiedRecord = new Proxy(oneByteRecord, {
      get() {
        trapCalls += 1
        throw new Error('record trap must not run')
      },
      getPrototypeOf() {
        trapCalls += 1
        throw new Error('record prototype trap must not run')
      },
    })
    const sharedRecord = new Uint8Array(new SharedArrayBuffer(1))

    for (const value of [new DataView(new ArrayBuffer(1)), new Uint16Array(1), proxiedRecord, sharedRecord]) {
      expect(() => createPresentationSourceFingerprint(
        'codex-runtime-event',
        [value] as RuntimeSourceRecords,
      )).toThrow(TypeError)
    }
    expect(trapCalls).toBe(0)
  })

  test('does not read shadowed typed-array accessors', () => {
    let getterCalls = 0
    const record = Uint8Array.from([4, 5, 6])
    for (const property of ['buffer', 'byteOffset', 'byteLength']) {
      Object.defineProperty(record, property, {
        get() {
          getterCalls += 1
          throw new Error(`${property} getter must not run`)
        },
      })
    }

    expect(createPresentationSourceFingerprint('claude-sdk-message', [record]))
      .toEqual(createPresentationSourceFingerprint(
        'claude-sdk-message',
        [Uint8Array.from([4, 5, 6])],
      ))
    expect(getterCalls).toBe(0)
  })
})
