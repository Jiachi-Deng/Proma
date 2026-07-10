import {
  AGENT_PRESENTATION_PROJECTION_VERSION,
  AGENT_PRESENTATION_SCHEMA_VERSION,
  isAgentPresentationItem,
  type AgentPresentationItem,
} from '@proma/shared'
import { randomBytes } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { isAbsolute, parse, relative, resolve, sep } from 'node:path'
import { types as nodeUtilTypes } from 'node:util'

export const PRESENTATION_SIDECAR_FILE_NAME = 'presentation.jsonl'
export const DEFAULT_PRESENTATION_SIDECAR_MAX_LINE_BYTES = 8 * 1024 * 1024
export const DEFAULT_PRESENTATION_SIDECAR_MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024

export type AgentPresentationSidecarSourceKind =
  | 'claude-sdk-message'
  | 'codex-runtime-event'

export interface AgentPresentationSidecarHeader {
  readonly schemaVersion: typeof AGENT_PRESENTATION_SCHEMA_VERSION
  readonly sourceKind: AgentPresentationSidecarSourceKind
  readonly sourceFingerprint: string
  readonly sourceRecordCount: number
  readonly projectionVersion: typeof AGENT_PRESENTATION_PROJECTION_VERSION
}

export interface AgentPresentationSidecarSnapshot {
  readonly header: AgentPresentationSidecarHeader
  readonly items: readonly AgentPresentationItem[]
}

export interface PresentationSidecarStoreFaultHooks {
  /** Test-only failure point after the temporary file is durable and before rename. */
  readonly beforeRename?: () => void | Promise<void>
  /** Test-only failure point after read metadata validation and before bounded reads. */
  readonly afterReadMetadata?: () => void | Promise<void>
}

export interface PresentationSidecarStoreOptions {
  readonly rootDir: string
  readonly maxLineBytes?: number
  readonly maxSnapshotBytes?: number
  readonly faultHooks?: PresentationSidecarStoreFaultHooks
}

export type PresentationSidecarStoreErrorCode =
  | 'corrupt_snapshot'
  | 'invalid_header'
  | 'invalid_item'
  | 'invalid_path'
  | 'line_too_large'
  | 'snapshot_too_large'
  | 'serialization_error'

export class PresentationSidecarStoreError extends Error {
  constructor(
    readonly code: PresentationSidecarStoreErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'PresentationSidecarStoreError'
  }
}

type CanonicalJsonValue =
  | null
  | boolean
  | number
  | string
  | CanonicalJsonValue[]
  | { [key: string]: CanonicalJsonValue }

interface CanonicalizationBudget {
  remainingNodes: number
  remainingStringBytes: number
}

interface OpenedPath {
  handle: FileHandle
  metadata: Stats
}

interface FileFingerprint {
  dev: number
  ino: number
  size: number
  mtimeMs: number
  ctimeMs: number
}

interface NormalizedStoreOptions {
  rootDir: string
  maxLineBytes: number
  maxSnapshotBytes: number
  beforeRename?: () => void | Promise<void>
  afterReadMetadata?: () => void | Promise<void>
}

class UnsafeDataError extends Error {}
class CanonicalStringBudgetError extends UnsafeDataError {}

const MAX_CANONICAL_DEPTH = 256
const MAX_CANONICAL_NODES = 100_000
const MAX_CONTAINER_ENTRIES = 50_000
const sidecarTails = new Map<string, Promise<void>>()
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })
const safePathSegment = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/
const windowsReservedName = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i
const sha256Hex = /^[a-f0-9]{64}$/
const headerFields = new Set([
  'schemaVersion',
  'sourceKind',
  'sourceFingerprint',
  'sourceRecordCount',
  'projectionVersion',
])
const optionFields = new Set([
  'rootDir',
  'maxLineBytes',
  'maxSnapshotBytes',
  'faultHooks',
])
const faultHookFields = new Set(['beforeRename', 'afterReadMetadata'])

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error
}

function isMissingError(error: unknown): boolean {
  return isNodeError(error) && error.code === 'ENOENT'
}

function isSafePathSegment(value: unknown): value is string {
  return typeof value === 'string'
    && safePathSegment.test(value)
    && !value.endsWith('.')
    && !windowsReservedName.test(value)
}

function snapshotDataRecord(value: unknown): ReadonlyMap<string, unknown> | null {
  if (typeof value !== 'object'
    || value === null
    || nodeUtilTypes.isProxy(value)
    || Array.isArray(value)) return null

  let prototype: object | null
  let descriptors: Record<PropertyKey, PropertyDescriptor | undefined>
  try {
    prototype = Object.getPrototypeOf(value)
    descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<
      PropertyKey,
      PropertyDescriptor | undefined
    >
  } catch {
    return null
  }
  if (prototype !== Object.prototype && prototype !== null) return null

  const keys = Reflect.ownKeys(descriptors)
  if (keys.length > MAX_CONTAINER_ENTRIES
    || keys.some(key => typeof key !== 'string')) return null

  const snapshot = new Map<string, unknown>()
  for (const key of keys) {
    if (typeof key !== 'string') return null
    const descriptor = descriptors[key]
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null
    snapshot.set(key, descriptor.value)
  }
  return snapshot
}

function snapshotDenseArray(value: unknown): readonly unknown[] | null {
  if (typeof value !== 'object'
    || value === null
    || nodeUtilTypes.isProxy(value)
    || !Array.isArray(value)) return null

  let prototype: object | null
  let descriptors: Record<PropertyKey, PropertyDescriptor | undefined>
  try {
    prototype = Object.getPrototypeOf(value)
    descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<
      PropertyKey,
      PropertyDescriptor | undefined
    >
  } catch {
    return null
  }
  if (prototype !== Array.prototype) return null

  const keys = Reflect.ownKeys(descriptors)
  const lengthDescriptor = descriptors.length
  if (!lengthDescriptor || !('value' in lengthDescriptor)) return null
  const length = lengthDescriptor.value
  if (typeof length !== 'number'
    || !Number.isSafeInteger(length)
    || length < 0
    || length > MAX_CONTAINER_ENTRIES
    || keys.length !== length + 1) return null

  const snapshot: unknown[] = []
  for (let index = 0; index < length; index += 1) {
    const descriptor = descriptors[String(index)]
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null
    snapshot.push(descriptor.value)
  }

  return keys.every(key => (
    key === 'length'
    || (typeof key === 'string'
      && /^\d+$/.test(key)
      && Number(key) < length
      && String(Number(key)) === key)
  ))
    ? snapshot
    : null
}

function canonicalizeJsonValue(
  value: unknown,
  budget: CanonicalizationBudget = {
    remainingNodes: MAX_CANONICAL_NODES,
    remainingStringBytes: Number.MAX_SAFE_INTEGER,
  },
  ancestors = new Set<object>(),
  depth = 0,
): CanonicalJsonValue {
  if (depth > MAX_CANONICAL_DEPTH || budget.remainingNodes <= 0) {
    throw new UnsafeDataError('value exceeds structural limits')
  }
  budget.remainingNodes -= 1

  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'string') {
    debitJsonStringBytes(value, budget)
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new UnsafeDataError('number must be finite')
    return value
  }
  if (typeof value !== 'object' || nodeUtilTypes.isProxy(value)) {
    throw new UnsafeDataError('value must contain data properties only')
  }
  if (ancestors.has(value)) throw new UnsafeDataError('value must not be cyclic')

  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      const snapshot = snapshotDenseArray(value)
      if (!snapshot) throw new UnsafeDataError('array must be dense data')
      return snapshot.map(item => canonicalizeJsonValue(item, budget, ancestors, depth + 1))
    }

    const snapshot = snapshotDataRecord(value)
    if (!snapshot) throw new UnsafeDataError('object must contain enumerable data properties only')
    const result: { [key: string]: CanonicalJsonValue } = Object.create(null)
    for (const key of [...snapshot.keys()].sort()) {
      debitJsonStringBytes(key, budget)
      result[key] = canonicalizeJsonValue(snapshot.get(key), budget, ancestors, depth + 1)
    }
    return result
  } finally {
    ancestors.delete(value)
  }
}

function debitJsonStringBytes(value: string, budget: CanonicalizationBudget): void {
  const bytes = jsonStringUtf8Bytes(value)
  if (bytes > budget.remainingStringBytes) {
    throw new CanonicalStringBudgetError('value exceeds the pre-serialization string budget')
  }
  budget.remainingStringBytes -= bytes
}

function jsonStringUtf8Bytes(value: string): number {
  let bytes = 2
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index)
    if (codeUnit === 0x22 || codeUnit === 0x5c) {
      bytes += 2
    } else if (codeUnit <= 0x1f) {
      bytes += codeUnit === 0x08
        || codeUnit === 0x09
        || codeUnit === 0x0a
        || codeUnit === 0x0c
        || codeUnit === 0x0d
        ? 2
        : 6
    } else if (codeUnit <= 0x7f) {
      bytes += 1
    } else if (codeUnit <= 0x7ff) {
      bytes += 2
    } else if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        index += 1
      } else {
        bytes += 6
      }
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      bytes += 6
    } else {
      bytes += 3
    }
  }
  return bytes
}

function hasExactFields(
  snapshot: ReadonlyMap<string, unknown>,
  allowed: ReadonlySet<string>,
  required: readonly string[],
): boolean {
  return snapshot.size === allowed.size
    && required.every(key => snapshot.has(key))
    && [...snapshot.keys()].every(key => allowed.has(key))
}

function normalizeOptions(
  options: PresentationSidecarStoreOptions | string,
): NormalizedStoreOptions {
  let rootDir: unknown
  let maxLineBytes: unknown = DEFAULT_PRESENTATION_SIDECAR_MAX_LINE_BYTES
  let maxSnapshotBytes: unknown = DEFAULT_PRESENTATION_SIDECAR_MAX_SNAPSHOT_BYTES
  let beforeRename: (() => void | Promise<void>) | undefined
  let afterReadMetadata: (() => void | Promise<void>) | undefined

  if (typeof options === 'string') {
    rootDir = options
  } else {
    const snapshot = snapshotDataRecord(options)
    if (!snapshot
      || !snapshot.has('rootDir')
      || [...snapshot.keys()].some(key => !optionFields.has(key))) {
      throw new TypeError('Presentation sidecar options must contain data properties only')
    }
    rootDir = snapshot.get('rootDir')
    if (snapshot.has('maxLineBytes')) maxLineBytes = snapshot.get('maxLineBytes')
    if (snapshot.has('maxSnapshotBytes')) {
      maxSnapshotBytes = snapshot.get('maxSnapshotBytes')
    }

    if (snapshot.has('faultHooks')) {
      const hooks = snapshotDataRecord(snapshot.get('faultHooks'))
      if (!hooks || [...hooks.keys()].some(key => !faultHookFields.has(key))) {
        throw new TypeError('faultHooks must contain data properties only')
      }
      if (hooks.has('beforeRename')) {
        const hook = hooks.get('beforeRename')
        if (typeof hook !== 'function' || nodeUtilTypes.isProxy(hook)) {
          throw new TypeError('beforeRename must be a non-Proxy function')
        }
        beforeRename = hook as () => void | Promise<void>
      }
      if (hooks.has('afterReadMetadata')) {
        const hook = hooks.get('afterReadMetadata')
        if (typeof hook !== 'function' || nodeUtilTypes.isProxy(hook)) {
          throw new TypeError('afterReadMetadata must be a non-Proxy function')
        }
        afterReadMetadata = hook as () => void | Promise<void>
      }
    }
  }

  if (typeof rootDir !== 'string' || rootDir.trim().length === 0) {
    throw new TypeError('rootDir must be a non-empty string')
  }
  if (!Number.isSafeInteger(maxLineBytes) || (maxLineBytes as number) < 1) {
    throw new TypeError('maxLineBytes must be a positive safe integer')
  }
  if (!Number.isSafeInteger(maxSnapshotBytes) || (maxSnapshotBytes as number) < 1) {
    throw new TypeError('maxSnapshotBytes must be a positive safe integer')
  }

  const resolvedRoot = resolve(rootDir)
  if (parse(resolvedRoot).root === resolvedRoot) {
    throw new TypeError('rootDir must not be a filesystem root')
  }

  return {
    rootDir: resolvedRoot,
    maxLineBytes: maxLineBytes as number,
    maxSnapshotBytes: maxSnapshotBytes as number,
    ...(beforeRename ? { beforeRename } : {}),
    ...(afterReadMetadata ? { afterReadMetadata } : {}),
  }
}

function enqueueSidecarOperation<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = sidecarTails.get(key) ?? Promise.resolve()
  const result = previous.then(operation)
  const tail = result.then(
    () => undefined,
    () => undefined,
  )

  sidecarTails.set(key, tail)
  void tail.then(() => {
    if (sidecarTails.get(key) === tail) sidecarTails.delete(key)
  })
  return result
}

function fingerprint(metadata: Stats): FileFingerprint {
  return {
    dev: metadata.dev,
    ino: metadata.ino,
    size: metadata.size,
    mtimeMs: metadata.mtimeMs,
    ctimeMs: metadata.ctimeMs,
  }
}

function sameFingerprint(
  left: FileFingerprint | null,
  right: FileFingerprint | null,
): boolean {
  if (left === null || right === null) return left === right
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs
}

export class PresentationSidecarStore {
  readonly rootDir: string
  readonly maxLineBytes: number
  readonly maxSnapshotBytes: number

  private readonly beforeRename?: () => void | Promise<void>
  private readonly afterReadMetadata?: () => void | Promise<void>

  constructor(options: PresentationSidecarStoreOptions | string) {
    const normalized = normalizeOptions(options)
    this.rootDir = normalized.rootDir
    this.maxLineBytes = normalized.maxLineBytes
    this.maxSnapshotBytes = normalized.maxSnapshotBytes
    this.beforeRename = normalized.beforeRename
    this.afterReadMetadata = normalized.afterReadMetadata
  }

  getSessionFilePath(sessionId: string): string {
    this.assertSafeSessionId(sessionId)
    const sessionPath = this.resolveChildPath(
      this.rootDir,
      sessionId,
      'Presentation sidecar session path must remain inside rootDir',
    )
    return this.resolveChildPath(
      sessionPath,
      PRESENTATION_SIDECAR_FILE_NAME,
      'Presentation sidecar file path must remain inside its session path',
    )
  }

  async read(sessionId: string): Promise<AgentPresentationSidecarSnapshot | null> {
    const filePath = this.getSessionFilePath(sessionId)
    const sessionPath = resolve(filePath, '..')
    const root = await this.openRealDirectory(this.rootDir, 'root', true)
    if (!root) return null

    let session: OpenedPath | null = null
    try {
      this.assertPrivateMode(root.metadata, 0o700, 'root')
      session = await this.openRealDirectory(sessionPath, 'session path', true)
      if (!session) {
        await this.assertPathMatches(this.rootDir, root.metadata, 'directory', 'root')
        return null
      }
      this.assertPrivateMode(session.metadata, 0o700, 'session path')

      await this.assertPathMatches(this.rootDir, root.metadata, 'directory', 'root')
      await this.assertPathMatches(sessionPath, session.metadata, 'directory', 'session path')
      const file = await this.openRegularFile(filePath)
      if (!file) {
        await this.assertPathMatches(sessionPath, session.metadata, 'directory', 'session path')
        return null
      }

      try {
        this.assertPrivateMode(file.metadata, 0o600, 'sidecar file')
        this.assertSnapshotSize(file.metadata.size)
        await this.assertPathMatches(this.rootDir, root.metadata, 'directory', 'root')
        await this.assertPathMatches(sessionPath, session.metadata, 'directory', 'session path')
        await this.afterReadMetadata?.()
        const contents = await this.readStableSnapshot(file)
        await this.assertPathMatches(filePath, file.metadata, 'file', 'sidecar file')
        await this.assertPathMatches(sessionPath, session.metadata, 'directory', 'session path')
        return this.parseSnapshot(contents, sessionId)
      } finally {
        await file.handle.close()
      }
    } finally {
      await Promise.all([
        ...(session ? [session.handle.close()] : []),
        root.handle.close(),
      ])
    }
  }

  async replace(
    sessionId: string,
    header: AgentPresentationSidecarHeader,
    items: readonly AgentPresentationItem[],
  ): Promise<void> {
    const filePath = this.getSessionFilePath(sessionId)
    const serialized = this.serializeSnapshot(sessionId, header, items)

    await enqueueSidecarOperation(filePath, async () => {
      const sessionPath = resolve(filePath, '..')
      const { root, session } = await this.ensurePrivateDirectories(sessionPath)
      let temporaryPath: string | undefined

      try {
        const previousFingerprint = await this.targetFingerprint(filePath)
        await this.assertPathMatches(this.rootDir, root.metadata, 'directory', 'root')
        await this.assertPathMatches(sessionPath, session.metadata, 'directory', 'session path')

        temporaryPath = resolve(
          sessionPath,
          `.${PRESENTATION_SIDECAR_FILE_NAME}.${process.pid}.${randomBytes(16).toString('hex')}.tmp`,
        )
        await this.writePrivateTemporaryFile(temporaryPath, serialized)

        await this.assertPathMatches(this.rootDir, root.metadata, 'directory', 'root')
        await this.assertPathMatches(sessionPath, session.metadata, 'directory', 'session path')
        const currentFingerprint = await this.targetFingerprint(filePath)
        if (!sameFingerprint(previousFingerprint, currentFingerprint)) {
          throw new PresentationSidecarStoreError(
            'invalid_path',
            'Presentation sidecar target changed during replacement',
          )
        }

        await this.beforeRename?.()
        await rename(temporaryPath, filePath)
        temporaryPath = undefined
        await session.handle.sync()
        await this.assertPathMatches(this.rootDir, root.metadata, 'directory', 'root')
        await this.assertPathMatches(sessionPath, session.metadata, 'directory', 'session path')
      } catch (error) {
        if (temporaryPath) await this.removeTemporaryFile(temporaryPath)
        throw error
      } finally {
        await Promise.all([session.handle.close(), root.handle.close()])
      }
    })
  }

  private assertSafeSessionId(sessionId: string): void {
    if (!isSafePathSegment(sessionId)) {
      throw new PresentationSidecarStoreError(
        'invalid_path',
        'sessionId is not a safe path segment',
      )
    }
  }

  private resolveChildPath(parentPath: string, childName: string, message: string): string {
    const childPath = resolve(parentPath, childName)
    const relativePath = relative(parentPath, childPath)
    if (
      relativePath.length === 0
      || relativePath === '..'
      || relativePath.startsWith(`..${sep}`)
      || isAbsolute(relativePath)
    ) {
      throw new PresentationSidecarStoreError('invalid_path', message)
    }
    return childPath
  }

  private serializeSnapshot(
    sessionId: string,
    headerInput: unknown,
    itemsInput: unknown,
  ): Buffer {
    const header = this.validatedHeader(headerInput, 'invalid_header')
    const itemInputs = snapshotDenseArray(itemsInput)
    if (!itemInputs) {
      throw new PresentationSidecarStoreError(
        'invalid_item',
        'Presentation sidecar items must be a dense non-Proxy array',
      )
    }

    const lines: Buffer[] = []
    let snapshotBytes = 0
    const addLine = (line: Buffer): void => {
      snapshotBytes += line.byteLength
      this.assertSnapshotSize(snapshotBytes)
      lines.push(line)
    }

    addLine(this.serializeLine(header, 1))
    for (let index = 0; index < itemInputs.length; index += 1) {
      let canonical: CanonicalJsonValue
      const remainingSnapshotBytes = Math.max(0, this.maxSnapshotBytes - snapshotBytes)
      try {
        canonical = canonicalizeJsonValue(itemInputs[index], {
          remainingNodes: MAX_CANONICAL_NODES,
          remainingStringBytes: Math.min(this.maxLineBytes, remainingSnapshotBytes),
        })
      } catch (error) {
        if (error instanceof CanonicalStringBudgetError) {
          const code = remainingSnapshotBytes < this.maxLineBytes
            ? 'snapshot_too_large'
            : 'line_too_large'
          throw new PresentationSidecarStoreError(
            code,
            code === 'snapshot_too_large'
              ? `Presentation sidecar exceeds ${this.maxSnapshotBytes} bytes`
              : `Presentation sidecar line ${index + 2} exceeds ${this.maxLineBytes} bytes`,
          )
        }
        throw new PresentationSidecarStoreError(
          'invalid_item',
          `Presentation item ${index + 1} must contain JSON data properties only`,
        )
      }
      if (!isAgentPresentationItem(canonical)) {
        throw new PresentationSidecarStoreError(
          'invalid_item',
          `Presentation item ${index + 1} does not match the shared contract`,
        )
      }
      this.assertItemContext(canonical, header, sessionId, index + 2, 'invalid_item')
      addLine(this.serializeLine(canonical, index + 2))
    }
    return Buffer.concat(lines)
  }

  private serializeLine(value: unknown, lineNumber: number): Buffer {
    let json: string
    try {
      json = JSON.stringify(value)
    } catch {
      throw new PresentationSidecarStoreError(
        'serialization_error',
        `Presentation sidecar line ${lineNumber} is not JSON serializable`,
      )
    }
    if (Buffer.byteLength(json, 'utf8') > this.maxLineBytes) {
      throw new PresentationSidecarStoreError(
        'line_too_large',
        `Presentation sidecar line ${lineNumber} exceeds ${this.maxLineBytes} bytes`,
      )
    }
    return Buffer.from(`${json}\n`, 'utf8')
  }

  private parseSnapshot(
    contents: Buffer,
    sessionId: string,
  ): AgentPresentationSidecarSnapshot {
    if (contents.byteLength === 0) {
      throw this.corruptSnapshot(1, 'header is missing')
    }
    if (contents[contents.byteLength - 1] !== 0x0a) {
      throw this.corruptSnapshot(1, 'snapshot has an unterminated final line')
    }

    const parsedLines: unknown[] = []
    let lineStart = 0
    for (let index = 0; index < contents.byteLength; index += 1) {
      if (contents[index] !== 0x0a) continue
      const lineNumber = parsedLines.length + 1
      const line = contents.subarray(lineStart, index)
      this.assertLineSize(line, lineNumber)
      if (line.byteLength === 0) throw this.corruptSnapshot(lineNumber, 'line is empty')

      try {
        parsedLines.push(JSON.parse(utf8Decoder.decode(line)))
      } catch {
        throw this.corruptSnapshot(lineNumber, 'line is not valid UTF-8 JSON')
      }
      lineStart = index + 1
    }

    const header = this.validatedHeader(parsedLines[0], 'corrupt_snapshot')
    const items: AgentPresentationItem[] = []
    for (let index = 1; index < parsedLines.length; index += 1) {
      const item = parsedLines[index]
      if (!isAgentPresentationItem(item)) {
        throw this.corruptSnapshot(index + 1, 'item does not match the shared contract')
      }
      this.assertItemContext(item, header, sessionId, index + 1, 'corrupt_snapshot')
      items.push(item)
    }
    return { header, items }
  }

  private validatedHeader(
    value: unknown,
    errorCode: 'corrupt_snapshot' | 'invalid_header',
  ): AgentPresentationSidecarHeader {
    let canonical: CanonicalJsonValue
    try {
      canonical = canonicalizeJsonValue(value, {
        remainingNodes: MAX_CANONICAL_NODES,
        remainingStringBytes: Math.min(this.maxLineBytes, this.maxSnapshotBytes),
      })
    } catch (error) {
      if (error instanceof CanonicalStringBudgetError && errorCode === 'invalid_header') {
        const code = this.maxSnapshotBytes < this.maxLineBytes
          ? 'snapshot_too_large'
          : 'line_too_large'
        throw new PresentationSidecarStoreError(
          code,
          code === 'snapshot_too_large'
            ? `Presentation sidecar exceeds ${this.maxSnapshotBytes} bytes`
            : `Presentation sidecar line 1 exceeds ${this.maxLineBytes} bytes`,
        )
      }
      throw this.headerError(errorCode, 'header must contain JSON data properties only')
    }
    const snapshot = snapshotDataRecord(canonical)
    if (!snapshot || !hasExactFields(snapshot, headerFields, [...headerFields])) {
      throw this.headerError(errorCode, 'header fields are missing or unknown')
    }

    const sourceKind = snapshot.get('sourceKind')
    const sourceFingerprint = snapshot.get('sourceFingerprint')
    const sourceRecordCount = snapshot.get('sourceRecordCount')
    if (snapshot.get('schemaVersion') !== AGENT_PRESENTATION_SCHEMA_VERSION
      || snapshot.get('projectionVersion') !== AGENT_PRESENTATION_PROJECTION_VERSION
      || (sourceKind !== 'claude-sdk-message' && sourceKind !== 'codex-runtime-event')
      || typeof sourceFingerprint !== 'string'
      || !sha256Hex.test(sourceFingerprint)
      || !Number.isSafeInteger(sourceRecordCount)
      || (sourceRecordCount as number) < 0) {
      throw this.headerError(errorCode, 'header values are invalid')
    }

    return {
      schemaVersion: AGENT_PRESENTATION_SCHEMA_VERSION,
      sourceKind,
      sourceFingerprint,
      sourceRecordCount: sourceRecordCount as number,
      projectionVersion: AGENT_PRESENTATION_PROJECTION_VERSION,
    }
  }

  private assertItemContext(
    item: AgentPresentationItem,
    header: AgentPresentationSidecarHeader,
    sessionId: string,
    lineNumber: number,
    errorCode: 'corrupt_snapshot' | 'invalid_item',
  ): void {
    const expectedRuntime = header.sourceKind === 'claude-sdk-message'
      ? 'claude-sdk'
      : 'codex-app-server'
    if (item.source.sessionId === sessionId && item.source.runtime === expectedRuntime) return

    if (errorCode === 'corrupt_snapshot') {
      throw this.corruptSnapshot(
        lineNumber,
        'item source does not match the session path and header sourceKind',
      )
    }
    throw new PresentationSidecarStoreError(
      errorCode,
      `Presentation item ${lineNumber - 1} source does not match its session/header`,
    )
  }

  private headerError(
    errorCode: 'corrupt_snapshot' | 'invalid_header',
    reason: string,
  ): PresentationSidecarStoreError {
    return errorCode === 'corrupt_snapshot'
      ? this.corruptSnapshot(1, reason)
      : new PresentationSidecarStoreError(errorCode, `Presentation sidecar ${reason}`)
  }

  private assertLineSize(line: Buffer, lineNumber: number): void {
    if (line.byteLength <= this.maxLineBytes) return
    throw new PresentationSidecarStoreError(
      'line_too_large',
      `Presentation sidecar line ${lineNumber} exceeds ${this.maxLineBytes} bytes`,
    )
  }

  private assertSnapshotSize(size: number): void {
    if (Number.isSafeInteger(size) && size >= 0 && size <= this.maxSnapshotBytes) return
    throw new PresentationSidecarStoreError(
      'snapshot_too_large',
      `Presentation sidecar exceeds ${this.maxSnapshotBytes} bytes`,
    )
  }

  private async readStableSnapshot(file: OpenedPath): Promise<Buffer> {
    const expectedFingerprint = fingerprint(file.metadata)
    const contents = Buffer.allocUnsafe(file.metadata.size)
    let offset = 0

    while (offset < contents.byteLength) {
      const { bytesRead } = await file.handle.read(
        contents,
        offset,
        contents.byteLength - offset,
        offset,
      )
      if (bytesRead <= 0) {
        throw new PresentationSidecarStoreError(
          'corrupt_snapshot',
          'Presentation sidecar changed while being read',
        )
      }
      offset += bytesRead
    }

    const currentMetadata = await file.handle.stat()
    this.assertSnapshotSize(currentMetadata.size)
    if (!currentMetadata.isFile()
      || !sameFingerprint(expectedFingerprint, fingerprint(currentMetadata))) {
      throw new PresentationSidecarStoreError(
        'corrupt_snapshot',
        'Presentation sidecar changed while being read',
      )
    }
    return contents
  }

  private corruptSnapshot(lineNumber: number, reason: string): PresentationSidecarStoreError {
    return new PresentationSidecarStoreError(
      'corrupt_snapshot',
      `Presentation sidecar is corrupt at line ${lineNumber}: ${reason}`,
    )
  }

  private async ensurePrivateDirectories(
    sessionPath: string,
  ): Promise<{ root: OpenedPath; session: OpenedPath }> {
    try {
      await mkdir(this.rootDir, { recursive: true, mode: 0o700 })
    } catch {
      throw new PresentationSidecarStoreError(
        'invalid_path',
        'Presentation sidecar root could not be created safely',
      )
    }

    const root = await this.openRealDirectory(this.rootDir, 'root', false)
    if (!root) throw new PresentationSidecarStoreError('invalid_path', 'Root directory is missing')

    let session: OpenedPath | null = null
    try {
      await root.handle.chmod(0o700)
      try {
        await mkdir(sessionPath, { mode: 0o700 })
      } catch (error) {
        if (!isNodeError(error) || error.code !== 'EEXIST') {
          throw new PresentationSidecarStoreError(
            'invalid_path',
            'Presentation sidecar session directory could not be created safely',
          )
        }
      }

      await this.assertPathMatches(this.rootDir, root.metadata, 'directory', 'root')
      session = await this.openRealDirectory(sessionPath, 'session path', false)
      if (!session) {
        throw new PresentationSidecarStoreError('invalid_path', 'Session directory is missing')
      }
      await session.handle.chmod(0o700)
      await root.handle.sync()
      await this.assertPathMatches(this.rootDir, root.metadata, 'directory', 'root')
      await this.assertPathMatches(sessionPath, session.metadata, 'directory', 'session path')
      return { root, session }
    } catch (error) {
      if (session) await session.handle.close()
      await root.handle.close()
      throw error
    }
  }

  private async openRealDirectory(
    directoryPath: string,
    label: 'root' | 'session path',
    allowMissing: boolean,
  ): Promise<OpenedPath | null> {
    let pathMetadata: Stats
    try {
      pathMetadata = await lstat(directoryPath)
    } catch (error) {
      if (allowMissing && isMissingError(error)) return null
      throw new PresentationSidecarStoreError(
        'invalid_path',
        `Presentation sidecar ${label} could not be inspected safely`,
      )
    }
    if (!pathMetadata.isDirectory() || pathMetadata.isSymbolicLink()) {
      throw new PresentationSidecarStoreError(
        'invalid_path',
        `Presentation sidecar ${label} must be a real directory`,
      )
    }

    let handle: FileHandle
    try {
      handle = await open(
        directoryPath,
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      )
    } catch {
      throw new PresentationSidecarStoreError(
        'invalid_path',
        `Presentation sidecar ${label} could not be opened safely`,
      )
    }

    try {
      const metadata = await handle.stat()
      if (!metadata.isDirectory()
        || metadata.dev !== pathMetadata.dev
        || metadata.ino !== pathMetadata.ino) {
        throw new PresentationSidecarStoreError(
          'invalid_path',
          `Presentation sidecar ${label} changed while opening`,
        )
      }
      return { handle, metadata }
    } catch (error) {
      await handle.close()
      throw error
    }
  }

  private async openRegularFile(filePath: string): Promise<OpenedPath | null> {
    let pathMetadata: Stats
    try {
      pathMetadata = await lstat(filePath)
    } catch (error) {
      if (isMissingError(error)) return null
      throw new PresentationSidecarStoreError(
        'invalid_path',
        'Presentation sidecar file could not be inspected safely',
      )
    }
    if (!pathMetadata.isFile() || pathMetadata.isSymbolicLink()) {
      throw new PresentationSidecarStoreError(
        'invalid_path',
        'Presentation sidecar file must be a regular file',
      )
    }

    let handle: FileHandle
    try {
      handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
    } catch {
      throw new PresentationSidecarStoreError(
        'invalid_path',
        'Presentation sidecar file could not be opened safely',
      )
    }

    try {
      const metadata = await handle.stat()
      if (!metadata.isFile()
        || metadata.dev !== pathMetadata.dev
        || metadata.ino !== pathMetadata.ino) {
        throw new PresentationSidecarStoreError(
          'invalid_path',
          'Presentation sidecar file changed while opening',
        )
      }
      return { handle, metadata }
    } catch (error) {
      await handle.close()
      throw error
    }
  }

  private async assertPathMatches(
    path: string,
    expected: Stats,
    kind: 'directory' | 'file',
    label: 'root' | 'session path' | 'sidecar file',
  ): Promise<void> {
    let current: Stats
    try {
      current = await lstat(path)
    } catch {
      throw new PresentationSidecarStoreError(
        'invalid_path',
        `Presentation sidecar ${label} changed during operation`,
      )
    }
    const correctKind = kind === 'directory' ? current.isDirectory() : current.isFile()
    if (correctKind
      && !current.isSymbolicLink()
      && current.dev === expected.dev
      && current.ino === expected.ino) return

    throw new PresentationSidecarStoreError(
      'invalid_path',
      `Presentation sidecar ${label} changed during operation`,
    )
  }

  private assertPrivateMode(
    metadata: Stats,
    expectedMode: 0o600 | 0o700,
    label: 'root' | 'session path' | 'sidecar file',
  ): void {
    if (process.platform === 'win32' || (metadata.mode & 0o777) === expectedMode) return
    throw new PresentationSidecarStoreError(
      'invalid_path',
      `Presentation sidecar ${label} must have mode ${expectedMode.toString(8)}`,
    )
  }

  private async targetFingerprint(filePath: string): Promise<FileFingerprint | null> {
    let metadata: Stats
    try {
      metadata = await lstat(filePath)
    } catch (error) {
      if (isMissingError(error)) return null
      throw new PresentationSidecarStoreError(
        'invalid_path',
        'Presentation sidecar target could not be inspected safely',
      )
    }
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new PresentationSidecarStoreError(
        'invalid_path',
        'Presentation sidecar target must be a regular file',
      )
    }
    return fingerprint(metadata)
  }

  private async writePrivateTemporaryFile(filePath: string, contents: Buffer): Promise<void> {
    let handle: FileHandle
    try {
      handle = await open(
        filePath,
        constants.O_CREAT
          | constants.O_EXCL
          | constants.O_WRONLY
          | constants.O_NOFOLLOW,
        0o600,
      )
    } catch {
      throw new PresentationSidecarStoreError(
        'invalid_path',
        'Presentation sidecar temporary file could not be created safely',
      )
    }

    try {
      const metadata = await handle.stat()
      if (!metadata.isFile()) {
        throw new PresentationSidecarStoreError(
          'invalid_path',
          'Presentation sidecar temporary path must be a regular file',
        )
      }
      await handle.chmod(0o600)
      await handle.writeFile(contents)
      await handle.sync()
    } finally {
      await handle.close()
    }
  }

  private async removeTemporaryFile(filePath: string): Promise<void> {
    try {
      await unlink(filePath)
    } catch (error) {
      if (!isMissingError(error)) throw error
    }
  }
}

export type AgentPresentationSidecarStoreOptions = PresentationSidecarStoreOptions
export type AgentPresentationSidecarStoreErrorCode = PresentationSidecarStoreErrorCode
export {
  PresentationSidecarStore as AgentPresentationSidecarStore,
  PresentationSidecarStoreError as AgentPresentationSidecarStoreError,
}
