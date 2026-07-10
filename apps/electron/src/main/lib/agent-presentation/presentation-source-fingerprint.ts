import { createHash } from 'node:crypto'
import { types as nodeUtilTypes } from 'node:util'

const MAX_SOURCE_RECORD_BYTES = 8 * 1024 * 1024
const MAX_SOURCE_RECORD_COUNT = 100_000
const MAX_SOURCE_TOTAL_BYTES = 512 * 1024 * 1024
const SOURCE_FINGERPRINT_DOMAIN = Buffer.from(
  'proma-agent-presentation-source-fingerprint-v1\0',
  'utf8',
)
const NUL_BYTE = Buffer.from([0])

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype) as object
const typedArrayBufferGetter = Object.getOwnPropertyDescriptor(
  typedArrayPrototype,
  'buffer',
)?.get
const typedArrayByteOffsetGetter = Object.getOwnPropertyDescriptor(
  typedArrayPrototype,
  'byteOffset',
)?.get
const typedArrayByteLengthGetter = Object.getOwnPropertyDescriptor(
  typedArrayPrototype,
  'byteLength',
)?.get

export type PresentationSourceKind =
  | 'claude-sdk-message'
  | 'codex-runtime-event'

export interface PresentationSourceFingerprint {
  readonly sourceFingerprint: string
  readonly sourceRecordCount: number
}

interface SourceRecordSnapshot {
  readonly bytes: Buffer
  readonly byteLength: number
}

/** Fingerprints the exact ordered source-record bytes without retaining them. */
export function createPresentationSourceFingerprint(
  sourceKind: PresentationSourceKind,
  sourceRecords: readonly (Uint8Array | Buffer)[],
): PresentationSourceFingerprint {
  if (sourceKind !== 'claude-sdk-message' && sourceKind !== 'codex-runtime-event') {
    throw invalidSourceRecords()
  }

  const records = snapshotSourceRecords(sourceRecords)
  const framing = Buffer.allocUnsafe(8)
  const hash = createHash('sha256')
  hash.update(SOURCE_FINGERPRINT_DOMAIN)
  hash.update(sourceKind, 'utf8')
  hash.update(NUL_BYTE)
  framing.writeBigUInt64BE(BigInt(records.length))
  hash.update(framing)

  for (const record of records) {
    framing.writeBigUInt64BE(BigInt(record.byteLength))
    hash.update(framing)
    hash.update(record.bytes)
  }

  return {
    sourceFingerprint: hash.digest('hex'),
    sourceRecordCount: records.length,
  }
}

function snapshotSourceRecords(value: unknown): SourceRecordSnapshot[] {
  if (typeof value !== 'object'
    || value === null
    || nodeUtilTypes.isProxy(value)
    || !Array.isArray(value)) {
    throw invalidSourceRecords()
  }

  let prototype: object | null
  let lengthDescriptor: PropertyDescriptor | undefined
  try {
    prototype = Object.getPrototypeOf(value)
    lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length')
  } catch {
    throw invalidSourceRecords()
  }
  if (prototype !== Array.prototype
    || !lengthDescriptor
    || !('value' in lengthDescriptor)
    || typeof lengthDescriptor.value !== 'number'
    || !Number.isSafeInteger(lengthDescriptor.value)
    || lengthDescriptor.value < 0
    || lengthDescriptor.value > MAX_SOURCE_RECORD_COUNT) {
    throw invalidSourceRecords()
  }

  const length = lengthDescriptor.value
  let descriptors: Record<PropertyKey, PropertyDescriptor | undefined>
  try {
    descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<
      PropertyKey,
      PropertyDescriptor | undefined
    >
  } catch {
    throw invalidSourceRecords()
  }

  const keys = Reflect.ownKeys(descriptors)
  if (keys.length !== length + 1
    || !keys.every(key => isExpectedArrayKey(key, length))) {
    throw invalidSourceRecords()
  }

  const records: SourceRecordSnapshot[] = []
  let totalBytes = 0
  for (let index = 0; index < length; index += 1) {
    const descriptor = descriptors[String(index)]
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
      throw invalidSourceRecords()
    }

    const record = snapshotSourceRecord(descriptor.value)
    if (record.byteLength > MAX_SOURCE_TOTAL_BYTES - totalBytes) {
      throw invalidSourceRecords()
    }
    totalBytes += record.byteLength
    records.push(record)
  }

  return records
}

function snapshotSourceRecord(value: unknown): SourceRecordSnapshot {
  if (typeof value !== 'object'
    || value === null
    || nodeUtilTypes.isProxy(value)
    || !nodeUtilTypes.isUint8Array(value)
    || !typedArrayBufferGetter
    || !typedArrayByteOffsetGetter
    || !typedArrayByteLengthGetter) {
    throw invalidSourceRecords()
  }

  let backingBuffer: ArrayBufferLike
  let byteOffset: number
  let byteLength: number
  try {
    backingBuffer = Reflect.apply(typedArrayBufferGetter, value, []) as ArrayBufferLike
    byteOffset = Reflect.apply(typedArrayByteOffsetGetter, value, []) as number
    byteLength = Reflect.apply(typedArrayByteLengthGetter, value, []) as number
  } catch {
    throw invalidSourceRecords()
  }

  if (nodeUtilTypes.isSharedArrayBuffer(backingBuffer)
    || !nodeUtilTypes.isArrayBuffer(backingBuffer)
    || !Number.isSafeInteger(byteOffset)
    || byteOffset < 0
    || !Number.isSafeInteger(byteLength)
    || byteLength <= 0
    || byteLength > MAX_SOURCE_RECORD_BYTES) {
    throw invalidSourceRecords()
  }

  try {
    return {
      bytes: Buffer.from(backingBuffer, byteOffset, byteLength),
      byteLength,
    }
  } catch {
    throw invalidSourceRecords()
  }
}

function isExpectedArrayKey(key: PropertyKey, length: number): boolean {
  if (key === 'length') return true
  if (typeof key !== 'string') return false

  const index = Number(key)
  return Number.isSafeInteger(index)
    && index >= 0
    && index < length
    && String(index) === key
}

function invalidSourceRecords(): TypeError {
  return new TypeError('Presentation source records are invalid')
}
