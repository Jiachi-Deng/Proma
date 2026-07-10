import { createHash } from 'node:crypto'
import { types as nodeUtilTypes } from 'node:util'

const MAX_ID_PARTS = 16
const MAX_ID_PART_BYTES = 4_096
const PRESENTATION_ID_DOMAIN = Buffer.from('proma-agent-presentation-id-v1\0', 'utf8')
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/u

/** Creates a stable opaque ID from provider-neutral source correlation only. */
export function createAgentPresentationId(parts: readonly string[]): string {
  const values = snapshotParts(parts)
  const hash = createHash('sha256')
  hash.update(PRESENTATION_ID_DOMAIN)

  for (const value of values) {
    const bytes = Buffer.from(value, 'utf8')
    const length = Buffer.allocUnsafe(4)
    length.writeUInt32BE(bytes.byteLength)
    hash.update(length)
    hash.update(bytes)
  }

  return `presentation-${hash.digest('hex').slice(0, 32)}`
}

function snapshotParts(value: unknown): string[] {
  if (!Array.isArray(value)
    || nodeUtilTypes.isProxy(value)
    || Object.getPrototypeOf(value) !== Array.prototype
    || value.length === 0
    || value.length > MAX_ID_PARTS) {
    throw new TypeError('Agent Presentation ID parts are invalid')
  }

  let descriptors: Record<PropertyKey, PropertyDescriptor>
  try {
    descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<
      PropertyKey,
      PropertyDescriptor
    >
  } catch {
    throw new TypeError('Agent Presentation ID parts are invalid')
  }
  if (Reflect.ownKeys(descriptors).length !== value.length + 1
    || !('length' in descriptors)) {
    throw new TypeError('Agent Presentation ID parts are invalid')
  }

  const parts: string[] = []
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = descriptors[String(index)]
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
      throw new TypeError('Agent Presentation ID parts are invalid')
    }
    const part = descriptor.value
    if (typeof part !== 'string'
      || part.length === 0
      || part !== part.trim()
      || CONTROL_CHARACTER_PATTERN.test(part)
      || !hasWellFormedUnicode(part)
      || Buffer.byteLength(part, 'utf8') > MAX_ID_PART_BYTES) {
      throw new TypeError('Agent Presentation ID parts are invalid')
    }
    parts.push(part)
  }
  return parts
}

function hasWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index)
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!Number.isInteger(next) || next < 0xdc00 || next > 0xdfff) return false
      index += 1
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false
    }
  }
  return true
}
