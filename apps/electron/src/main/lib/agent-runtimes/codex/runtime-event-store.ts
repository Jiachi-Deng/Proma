import type { AgentRuntimeEvent } from '@proma/shared'
import { constants, type Stats } from 'node:fs'
import { chmod, lstat, mkdir, open, readFile, readdir, stat } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

export const DEFAULT_RUNTIME_EVENT_MAX_LINE_BYTES = 8 * 1024 * 1024
const MAX_PRESENTATION_SOURCE_SNAPSHOT_BYTES = 512 * 1024 * 1024
const MAX_PRESENTATION_SOURCE_RECORDS = 100_000

export interface RuntimeEventStoreOptions {
  rootDir: string
  maxLineBytes?: number
}

export interface RuntimeEventSourceSnapshot {
  readonly events: readonly AgentRuntimeEvent[]
  readonly sourceRecordBytes: readonly Buffer[]
}

export type RuntimeEventStoreErrorCode =
  | 'corrupt_log'
  | 'duplicate_event_id'
  | 'invalid_event'
  | 'invalid_path'
  | 'line_too_large'
  | 'out_of_order_sequence'
  | 'serialization_error'
  | 'snapshot_too_large'

export class RuntimeEventStoreError extends Error {
  constructor(
    readonly code: RuntimeEventStoreErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'RuntimeEventStoreError'
  }
}

interface RunState {
  fingerprint: FileFingerprint | null
  lastSequence: number
  eventIds: Set<string>
}

interface FileFingerprint {
  dev: number
  ino: number
  size: number
  mtimeMs: number
  ctimeMs: number
}

interface LoadedRun {
  events: AgentRuntimeEvent[]
  state: RunState
}

interface SerializedEvent {
  event: AgentRuntimeEvent
  line: Buffer
}

const runTails = new Map<string, Promise<void>>()
const utf8Decoder = new TextDecoder('utf-8', { fatal: true })
const runtimeEventLogSuffix = '.jsonl'
const safePathSegment = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/
const windowsReservedName = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i

const hasOwn = (value: object, key: PropertyKey): boolean =>
  Object.prototype.hasOwnProperty.call(value, key)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

const isOptionalString = (value: unknown): boolean =>
  value === undefined || isNonEmptyString(value)

const isNodeError = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && 'code' in error

const isSafePathSegment = (value: unknown): value is string =>
  typeof value === 'string'
  && safePathSegment.test(value)
  && !value.endsWith('.')
  && !windowsReservedName.test(value)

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

function fingerprintFromStats(metadata: Stats): FileFingerprint {
  return {
    dev: metadata.dev,
    ino: metadata.ino,
    size: metadata.size,
    mtimeMs: metadata.mtimeMs,
    ctimeMs: metadata.ctimeMs,
  }
}

function invalidEventReason(value: unknown): string | undefined {
  if (!isRecord(value)) return 'event must be an object'
  if (value.schemaVersion !== 1) return 'schemaVersion must be 1'
  if (!isNonEmptyString(value.eventId)) return 'eventId must be a non-empty string'
  if (!isNonEmptyString(value.runId)) return 'runId must be a non-empty string'
  if (!Number.isSafeInteger(value.sequence) || (value.sequence as number) < 1) {
    return 'sequence must be a positive safe integer'
  }
  if (value.runtime !== 'codex-app-server') return 'runtime must be codex-app-server'
  if (!isNonEmptyString(value.sessionId)) return 'sessionId must be a non-empty string'
  if (!isOptionalString(value.providerSessionId)) return 'providerSessionId must be a non-empty string when present'
  if (!isOptionalString(value.turnId)) return 'turnId must be a non-empty string when present'
  if (!isOptionalString(value.itemId)) return 'itemId must be a non-empty string when present'
  if (!isNonEmptyString(value.type)) return 'type must be a non-empty string'
  if (typeof value.timestamp !== 'number' || !Number.isFinite(value.timestamp)) {
    return 'timestamp must be finite'
  }
  if (!hasOwn(value, 'payload')) return 'payload is required'
  return undefined
}

function enqueueRunOperation<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = runTails.get(key) ?? Promise.resolve()
  const result = previous.then(operation)
  const tail = result.then(
    () => undefined,
    () => undefined,
  )

  runTails.set(key, tail)
  void tail.then(() => {
    if (runTails.get(key) === tail) runTails.delete(key)
  })
  return result
}

function detachedRecordBytes(record: Buffer): Buffer {
  const detached = Buffer.allocUnsafeSlow(record.byteLength)
  record.copy(detached)
  return detached
}

async function appendAndSync(filePath: string, data: Buffer): Promise<void> {
  const handle = await open(
    filePath,
    constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  )
  try {
    await handle.chmod(0o600)
    await handle.writeFile(data)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function truncateAndSync(filePath: string, size: number): Promise<void> {
  const handle = await open(filePath, constants.O_RDWR | constants.O_NOFOLLOW)
  try {
    await handle.truncate(size)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export class RuntimeEventStore {
  readonly rootDir: string
  readonly maxLineBytes: number

  private readonly states = new Map<string, RunState>()

  constructor(options: RuntimeEventStoreOptions | string) {
    const rootDir = typeof options === 'string' ? options : options.rootDir
    const maxLineBytes = typeof options === 'string'
      ? DEFAULT_RUNTIME_EVENT_MAX_LINE_BYTES
      : options.maxLineBytes ?? DEFAULT_RUNTIME_EVENT_MAX_LINE_BYTES

    if (!isNonEmptyString(rootDir)) {
      throw new TypeError('rootDir must be a non-empty string')
    }
    if (!Number.isSafeInteger(maxLineBytes) || maxLineBytes < 1) {
      throw new TypeError('maxLineBytes must be a positive safe integer')
    }

    this.rootDir = resolve(rootDir)
    this.maxLineBytes = maxLineBytes
  }

  getRunFilePath(sessionId: string, runId: string): string {
    this.assertSafePathSegment(sessionId, 'sessionId')
    this.assertSafePathSegment(runId, 'runId')

    const filePath = resolve(this.rootDir, sessionId, `${runId}.jsonl`)
    const childPath = relative(this.rootDir, filePath)
    if (
      childPath.length === 0
      || childPath === '..'
      || childPath.startsWith(`..${sep}`)
      || isAbsolute(childPath)
    ) {
      throw new RuntimeEventStoreError(
        'invalid_path',
        'Runtime event path must remain inside rootDir',
      )
    }
    return filePath
  }

  async append(event: AgentRuntimeEvent): Promise<void> {
    const serialized = this.serialize(event)
    const filePath = this.getRunFilePath(
      serialized.event.sessionId,
      serialized.event.runId,
    )

    await enqueueRunOperation(filePath, async () => {
      const state = await this.currentState(
        filePath,
        serialized.event.sessionId,
        serialized.event.runId,
      )

      if (state.eventIds.has(serialized.event.eventId)) {
        throw new RuntimeEventStoreError(
          'duplicate_event_id',
          `Runtime eventId is already persisted for this run: ${serialized.event.eventId}`,
        )
      }

      const expectedSequence = state.lastSequence + 1
      if (serialized.event.sequence !== expectedSequence) {
        throw new RuntimeEventStoreError(
          'out_of_order_sequence',
          `Runtime event sequence must be ${expectedSequence}, received ${serialized.event.sequence}`,
        )
      }

      await this.ensurePrivateRunDirectory(dirname(filePath))
      await appendAndSync(filePath, serialized.line)

      state.eventIds.add(serialized.event.eventId)
      state.lastSequence = serialized.event.sequence
      state.fingerprint = await this.requireFingerprint(filePath, 'after append')
      this.states.set(filePath, state)
    })
  }

  async replay(sessionId: string, runId: string): Promise<AgentRuntimeEvent[]> {
    const filePath = this.getRunFilePath(sessionId, runId)
    return enqueueRunOperation(filePath, async () => {
      const loaded = await this.loadRun(filePath, sessionId, runId)
      this.states.set(filePath, loaded.state)
      return loaded.events
    })
  }

  async readPresentationSourceSnapshot(
    sessionId: string,
    runId: string,
  ): Promise<RuntimeEventSourceSnapshot> {
    const filePath = this.getRunFilePath(sessionId, runId)
    return enqueueRunOperation(filePath, () => (
      this.loadPresentationSourceSnapshot(filePath, sessionId, runId)
    ))
  }

  async listRunIds(sessionId: string): Promise<string[]> {
    this.assertSafePathSegment(sessionId, 'sessionId')

    const sessionPath = this.resolveChildPath(
      this.rootDir,
      sessionId,
      'invalid_path',
      'Runtime event session path must remain inside rootDir',
    )
    const rootMetadata = await this.realDirectoryMetadata(this.rootDir, 'root')
    if (!rootMetadata) return []
    const sessionMetadata = await this.realDirectoryMetadata(sessionPath, 'session path')
    if (!sessionMetadata) return []

    let entryNames: string[]
    try {
      entryNames = await readdir(sessionPath)
    } catch {
      throw new RuntimeEventStoreError(
        'invalid_path',
        'Runtime event session path could not be enumerated safely',
      )
    }
    const runIds: string[] = []

    for (const entryName of entryNames) {
      const entryPath = this.resolveChildPath(
        sessionPath,
        entryName,
        'corrupt_log',
        'Runtime event entry path must remain inside session path',
      )
      const runId = this.parseRunIdFromFilename(entryName)

      let metadata: Stats
      try {
        metadata = await lstat(entryPath)
      } catch {
        throw new RuntimeEventStoreError(
          'corrupt_log',
          'Runtime event session entry could not be inspected safely',
        )
      }

      if (!metadata.isFile() || metadata.isSymbolicLink()) {
        throw new RuntimeEventStoreError(
          'corrupt_log',
          'Runtime event session entries must be regular files',
        )
      }
      runIds.push(runId)
    }

    await this.assertDirectoryUnchanged(this.rootDir, rootMetadata, 'root')
    await this.assertDirectoryUnchanged(sessionPath, sessionMetadata, 'session path')
    return runIds.sort()
  }

  private assertSafePathSegment(value: string, label: 'sessionId' | 'runId'): void {
    if (!isSafePathSegment(value)) {
      throw new RuntimeEventStoreError(
        'invalid_path',
        `${label} is not a safe path segment`,
      )
    }
  }

  private resolveChildPath(
    parentPath: string,
    childName: string,
    errorCode: 'corrupt_log' | 'invalid_path',
    message: string,
  ): string {
    const childPath = resolve(parentPath, childName)
    const relativePath = relative(parentPath, childPath)
    if (
      relativePath.length === 0
      || relativePath === '..'
      || relativePath.startsWith(`..${sep}`)
      || isAbsolute(relativePath)
    ) {
      throw new RuntimeEventStoreError(errorCode, message)
    }
    return childPath
  }

  private parseRunIdFromFilename(fileName: string): string {
    if (!fileName.endsWith(runtimeEventLogSuffix)) {
      throw new RuntimeEventStoreError(
        'corrupt_log',
        'Runtime event session contains an unexpected file name',
      )
    }

    const runId = fileName.slice(0, -runtimeEventLogSuffix.length)
    if (!isSafePathSegment(runId)) {
      throw new RuntimeEventStoreError(
        'corrupt_log',
        'Runtime event session contains an invalid runId file name',
      )
    }
    return runId
  }

  private async realDirectoryMetadata(
    directoryPath: string,
    label: 'root' | 'session path',
  ): Promise<Stats | null> {
    let metadata: Stats
    try {
      metadata = await lstat(directoryPath)
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return null
      throw new RuntimeEventStoreError(
        'invalid_path',
        `Runtime event ${label} could not be inspected safely`,
      )
    }

    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new RuntimeEventStoreError(
        'invalid_path',
        `Runtime event ${label} must be a real directory`,
      )
    }
    return metadata
  }

  private async assertDirectoryUnchanged(
    directoryPath: string,
    expected: Stats,
    label: 'root' | 'session path',
  ): Promise<void> {
    const current = await this.realDirectoryMetadata(directoryPath, label)
    if (current && current.dev === expected.dev && current.ino === expected.ino) return
    throw new RuntimeEventStoreError(
      'invalid_path',
      `Runtime event ${label} changed during enumeration`,
    )
  }

  private serialize(event: AgentRuntimeEvent): SerializedEvent {
    const invalidReason = invalidEventReason(event)
    if (invalidReason) {
      throw new RuntimeEventStoreError('invalid_event', invalidReason)
    }

    let json: string
    try {
      json = JSON.stringify(event)
    } catch {
      throw new RuntimeEventStoreError(
        'serialization_error',
        'Runtime event is not JSON serializable',
      )
    }

    let roundTripped: unknown
    try {
      roundTripped = JSON.parse(json)
    } catch {
      throw new RuntimeEventStoreError(
        'serialization_error',
        'Serialized runtime event is not valid JSON',
      )
    }

    const roundTripReason = invalidEventReason(roundTripped)
    if (roundTripReason || !isRecord(roundTripped)) {
      throw new RuntimeEventStoreError(
        'serialization_error',
        roundTripReason ?? 'Serialized runtime event must be an object',
      )
    }

    if (
      roundTripped.eventId !== event.eventId
      || roundTripped.runId !== event.runId
      || roundTripped.sequence !== event.sequence
      || roundTripped.sessionId !== event.sessionId
    ) {
      throw new RuntimeEventStoreError(
        'serialization_error',
        'Runtime event identity changed during serialization',
      )
    }

    const lineBytes = Buffer.byteLength(json, 'utf8')
    if (lineBytes > this.maxLineBytes) {
      throw new RuntimeEventStoreError(
        'line_too_large',
        `Runtime event line exceeds ${this.maxLineBytes} bytes`,
      )
    }

    return {
      event: roundTripped as unknown as AgentRuntimeEvent,
      line: Buffer.from(`${json}\n`, 'utf8'),
    }
  }

  private async currentState(
    filePath: string,
    sessionId: string,
    runId: string,
  ): Promise<RunState> {
    const cached = this.states.get(filePath)
    const fingerprint = await this.fileFingerprint(filePath)
    if (cached && sameFingerprint(cached.fingerprint, fingerprint)) return cached

    const loaded = await this.loadRun(filePath, sessionId, runId)
    this.states.set(filePath, loaded.state)
    return loaded.state
  }

  private async ensurePrivateRunDirectory(runDirectory: string): Promise<void> {
    await mkdir(this.rootDir, { recursive: true, mode: 0o700 })
    const rootMetadata = await lstat(this.rootDir)
    if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) {
      throw new RuntimeEventStoreError('invalid_path', 'Runtime event root must be a real directory')
    }
    await chmod(this.rootDir, 0o700)
    await mkdir(runDirectory, { recursive: true, mode: 0o700 })
    const runMetadata = await lstat(runDirectory)
    if (!runMetadata.isDirectory() || runMetadata.isSymbolicLink()) {
      throw new RuntimeEventStoreError('invalid_path', 'Runtime event session path must be a real directory')
    }
    await chmod(runDirectory, 0o700)
  }

  private async fileFingerprint(filePath: string): Promise<FileFingerprint | null> {
    try {
      const metadata = await stat(filePath)
      return {
        dev: metadata.dev,
        ino: metadata.ino,
        size: metadata.size,
        mtimeMs: metadata.mtimeMs,
        ctimeMs: metadata.ctimeMs,
      }
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return null
      throw error
    }
  }

  private async requireFingerprint(filePath: string, context: string): Promise<FileFingerprint> {
    const fingerprint = await this.fileFingerprint(filePath)
    if (fingerprint) return fingerprint
    throw new RuntimeEventStoreError(
      'corrupt_log',
      `Runtime event log disappeared ${context}`,
    )
  }

  private async loadRun(
    filePath: string,
    sessionId: string,
    runId: string,
  ): Promise<LoadedRun> {
    let contents: Buffer
    try {
      const metadata = await lstat(filePath)
      if (!metadata.isFile() || metadata.isSymbolicLink()) {
        throw new RuntimeEventStoreError('corrupt_log', 'Runtime event log must be a regular file')
      }
      contents = await readFile(filePath)
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        return {
          events: [],
          state: { fingerprint: null, lastSequence: 0, eventIds: new Set() },
        }
      }
      throw error
    }

    const events: AgentRuntimeEvent[] = []
    const eventIds = new Set<string>()
    let lineStart = 0
    let lineNumber = 0

    for (let index = 0; index < contents.byteLength; index += 1) {
      if (contents[index] !== 0x0a) continue
      lineNumber += 1
      const event = this.parseCompleteLine(
        contents.subarray(lineStart, index),
        lineNumber,
      )
      this.validatePersistedEvent(event, sessionId, runId, events.length + 1, eventIds, lineNumber)
      events.push(event)
      eventIds.add(event.eventId)
      lineStart = index + 1
    }

    if (lineStart < contents.byteLength) {
      lineNumber += 1
      const finalLine = contents.subarray(lineStart)
      this.assertLineSize(finalLine, lineNumber)
      const parsed = this.tryParseJson(finalLine)

      if (parsed === undefined) {
        await truncateAndSync(filePath, lineStart)
      } else {
        const event = this.persistedEventFrom(parsed, lineNumber)
        this.validatePersistedEvent(event, sessionId, runId, events.length + 1, eventIds, lineNumber)
        events.push(event)
        eventIds.add(event.eventId)
        await appendAndSync(filePath, Buffer.from('\n'))
      }
    }

    return {
      events,
      state: {
        fingerprint: await this.requireFingerprint(filePath, 'during recovery'),
        lastSequence: events.length,
        eventIds,
      },
    }
  }

  private async loadPresentationSourceSnapshot(
    filePath: string,
    sessionId: string,
    runId: string,
  ): Promise<RuntimeEventSourceSnapshot> {
    const rootMetadata = await this.realDirectoryMetadata(this.rootDir, 'root')
    if (!rootMetadata) return { events: [], sourceRecordBytes: [] }

    const sessionPath = dirname(filePath)
    const sessionMetadata = await this.realDirectoryMetadata(sessionPath, 'session path')
    if (!sessionMetadata) return { events: [], sourceRecordBytes: [] }

    let contents: Buffer
    let handle: FileHandle | undefined
    try {
      handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        return { events: [], sourceRecordBytes: [] }
      }
      if (isNodeError(error) && error.code === 'ELOOP') {
        throw new RuntimeEventStoreError(
          'corrupt_log',
          'Runtime event log must not be a symbolic link',
        )
      }
      throw error
    }

    try {
      const before = await handle.stat()
      if (!before.isFile()) {
        throw new RuntimeEventStoreError('corrupt_log', 'Runtime event log must be a regular file')
      }
      if (before.size > MAX_PRESENTATION_SOURCE_SNAPSHOT_BYTES) {
        throw new RuntimeEventStoreError(
          'snapshot_too_large',
          'Runtime event Presentation source snapshot exceeds its size limit',
        )
      }

      contents = await handle.readFile()
      const after = await handle.stat()
      const pathMetadata = await lstat(filePath)
      if (!pathMetadata.isFile()
        || pathMetadata.isSymbolicLink()
        || !sameFingerprint(fingerprintFromStats(before), fingerprintFromStats(after))
        || !sameFingerprint(fingerprintFromStats(after), fingerprintFromStats(pathMetadata))
        || contents.byteLength !== after.size) {
        throw new RuntimeEventStoreError(
          'corrupt_log',
          'Runtime event log changed while reading its Presentation source snapshot',
        )
      }
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        throw new RuntimeEventStoreError(
          'corrupt_log',
          'Runtime event log disappeared while reading its Presentation source snapshot',
        )
      }
      throw error
    } finally {
      await handle?.close()
    }

    const events: AgentRuntimeEvent[] = []
    const sourceRecordBytes: Buffer[] = []
    const eventIds = new Set<string>()
    let lineStart = 0
    let lineNumber = 0

    const addRecord = (record: Buffer): void => {
      if (events.length >= MAX_PRESENTATION_SOURCE_RECORDS) {
        throw new RuntimeEventStoreError(
          'snapshot_too_large',
          'Runtime event Presentation source snapshot has too many records',
        )
      }
      lineNumber += 1
      const event = this.parseCompleteLine(record, lineNumber)
      this.validatePersistedEvent(
        event,
        sessionId,
        runId,
        events.length + 1,
        eventIds,
        lineNumber,
      )
      events.push(event)
      sourceRecordBytes.push(detachedRecordBytes(record))
      eventIds.add(event.eventId)
    }

    for (let index = 0; index < contents.byteLength; index += 1) {
      if (contents[index] !== 0x0a) continue
      addRecord(contents.subarray(lineStart, index))
      lineStart = index + 1
    }

    if (lineStart < contents.byteLength) {
      addRecord(contents.subarray(lineStart))
    }

    await this.assertDirectoryUnchanged(this.rootDir, rootMetadata, 'root')
    await this.assertDirectoryUnchanged(sessionPath, sessionMetadata, 'session path')
    return { events, sourceRecordBytes }
  }

  private parseCompleteLine(line: Buffer, lineNumber: number): AgentRuntimeEvent {
    this.assertLineSize(line, lineNumber)
    const parsed = this.tryParseJson(line)
    if (parsed === undefined) {
      throw this.corruptLog(lineNumber, 'line is not valid UTF-8 JSON')
    }
    return this.persistedEventFrom(parsed, lineNumber)
  }

  private tryParseJson(line: Buffer): unknown | undefined {
    try {
      return JSON.parse(utf8Decoder.decode(line))
    } catch {
      return undefined
    }
  }

  private persistedEventFrom(value: unknown, lineNumber: number): AgentRuntimeEvent {
    const invalidReason = invalidEventReason(value)
    if (invalidReason) throw this.corruptLog(lineNumber, invalidReason)
    return value as AgentRuntimeEvent
  }

  private validatePersistedEvent(
    event: AgentRuntimeEvent,
    sessionId: string,
    runId: string,
    expectedSequence: number,
    eventIds: ReadonlySet<string>,
    lineNumber: number,
  ): void {
    if (event.sessionId !== sessionId || event.runId !== runId) {
      throw this.corruptLog(lineNumber, 'event does not match its session/run path')
    }
    if (event.sequence !== expectedSequence) {
      throw this.corruptLog(
        lineNumber,
        `expected sequence ${expectedSequence}, received ${event.sequence}`,
      )
    }
    if (eventIds.has(event.eventId)) {
      throw this.corruptLog(lineNumber, `duplicate eventId ${event.eventId}`)
    }
  }

  private assertLineSize(line: Buffer, lineNumber: number): void {
    if (line.byteLength <= this.maxLineBytes) return
    throw new RuntimeEventStoreError(
      'line_too_large',
      `Runtime event JSONL line ${lineNumber} exceeds ${this.maxLineBytes} bytes`,
    )
  }

  private corruptLog(lineNumber: number, reason: string): RuntimeEventStoreError {
    return new RuntimeEventStoreError(
      'corrupt_log',
      `Runtime event log is corrupt at line ${lineNumber}: ${reason}`,
    )
  }
}

export type CodexRuntimeEventStoreOptions = RuntimeEventStoreOptions
export type CodexRuntimeEventStoreErrorCode = RuntimeEventStoreErrorCode
export type CodexRuntimeEventSourceSnapshot = RuntimeEventSourceSnapshot
export {
  RuntimeEventStore as CodexRuntimeEventStore,
  RuntimeEventStoreError as CodexRuntimeEventStoreError,
}
