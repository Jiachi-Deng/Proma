import { convertLegacyMessage } from '@proma/session-core'
import type { AgentMessage, SDKMessage } from '@proma/shared'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import type { FileHandle } from 'node:fs/promises'
import { resolve } from 'node:path'

export const CLAUDE_PRESENTATION_SOURCE_MAX_LINE_BYTES = 8 * 1024 * 1024
export const CLAUDE_PRESENTATION_SOURCE_MAX_TOTAL_BYTES = 512 * 1024 * 1024
export const CLAUDE_PRESENTATION_SOURCE_MAX_RECORDS = 100_000

const READ_CHUNK_BYTES = 64 * 1024
const MAX_FILE_BYTES = CLAUDE_PRESENTATION_SOURCE_MAX_TOTAL_BYTES
  + CLAUDE_PRESENTATION_SOURCE_MAX_RECORDS
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export interface ClaudePresentationSourceSnapshot {
  readonly messages: readonly SDKMessage[]
  readonly sourceRecordBytes: readonly Buffer[]
}

export interface ClaudePresentationSourceFaultHooks {
  /** Test-only race point after the source inode is fixed and before reads begin. */
  readonly afterReadMetadata?: () => void | Promise<void>
}

export interface ClaudePresentationSourceReadOptions {
  readonly faultHooks?: ClaudePresentationSourceFaultHooks
}

export type ClaudePresentationSourceErrorCode =
  | 'corrupt_source'
  | 'invalid_path'
  | 'line_too_large'
  | 'source_changed'
  | 'source_too_large'
  | 'too_many_records'

export class ClaudePresentationSourceError extends Error {
  constructor(
    readonly code: ClaudePresentationSourceErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'ClaudePresentationSourceError'
  }
}

interface SourceFingerprint {
  readonly dev: bigint
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
}

/** Reads an immutable, byte-exact Claude JSONL source snapshot without repairing it. */
export async function readClaudePresentationSourceSnapshot(
  filePath: string,
  options: ClaudePresentationSourceReadOptions = {},
): Promise<ClaudePresentationSourceSnapshot> {
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('\0')) {
    throw sourceError('invalid_path', 'Claude Presentation source path is invalid')
  }
  const afterReadMetadata = parseAfterReadMetadataHook(options)
  const resolvedPath = resolve(filePath)

  let pathMetadata: BigIntStats
  try {
    pathMetadata = await lstat(resolvedPath, { bigint: true })
  } catch (error) {
    if (isMissingError(error)) return emptySnapshot()
    throw sourceError('invalid_path', 'Claude Presentation source could not be inspected safely')
  }
  assertRegularFile(pathMetadata)
  assertFileSize(pathMetadata.size)

  let handle: FileHandle
  try {
    handle = await open(resolvedPath, constants.O_RDONLY | constants.O_NOFOLLOW)
  } catch {
    throw sourceError('invalid_path', 'Claude Presentation source could not be opened safely')
  }

  try {
    let openedMetadata: BigIntStats
    try {
      openedMetadata = await handle.stat({ bigint: true })
    } catch {
      throw sourceError('source_changed', 'Claude Presentation source changed while opening')
    }
    assertRegularFile(openedMetadata)
    assertFileSize(openedMetadata.size)

    const expectedFingerprint = fingerprint(openedMetadata)
    if (!sameFingerprint(fingerprint(pathMetadata), expectedFingerprint)) {
      throw sourceError('source_changed', 'Claude Presentation source changed while opening')
    }

    await afterReadMetadata?.()
    const sourceRecordBytes = await readSourceRecords(handle, Number(openedMetadata.size))
    await assertSourceUnchanged(resolvedPath, handle, expectedFingerprint)

    const messages = sourceRecordBytes.map((record, index) => (
      parseSourceRecord(record, index + 1)
    ))
    await assertSourceUnchanged(resolvedPath, handle, expectedFingerprint)

    return { messages, sourceRecordBytes }
  } finally {
    await handle.close()
  }
}

async function readSourceRecords(
  handle: FileHandle,
  expectedFileBytes: number,
): Promise<Buffer[]> {
  const records: Buffer[] = []
  let segments: Buffer[] = []
  let lineBytes = 0
  let totalBytes = 0
  let position = 0

  const appendSegment = (segment: Buffer): void => {
    if (segment.byteLength === 0) return
    lineBytes += segment.byteLength
    if (lineBytes > CLAUDE_PRESENTATION_SOURCE_MAX_LINE_BYTES) {
      throw sourceError(
        'line_too_large',
        `Claude Presentation source line ${records.length + 1} exceeds ${CLAUDE_PRESENTATION_SOURCE_MAX_LINE_BYTES} bytes`,
      )
    }
    segments.push(segment)
  }

  const finishRecord = (): void => {
    const lineNumber = records.length + 1
    if (lineBytes === 0) {
      throw corruptSource(lineNumber, 'record is empty')
    }
    if (records.length >= CLAUDE_PRESENTATION_SOURCE_MAX_RECORDS) {
      throw sourceError(
        'too_many_records',
        `Claude Presentation source exceeds ${CLAUDE_PRESENTATION_SOURCE_MAX_RECORDS} records`,
      )
    }
    if (lineBytes > CLAUDE_PRESENTATION_SOURCE_MAX_TOTAL_BYTES - totalBytes) {
      throw sourceError(
        'source_too_large',
        `Claude Presentation source exceeds ${CLAUDE_PRESENTATION_SOURCE_MAX_TOTAL_BYTES} record bytes`,
      )
    }

    const detached = Buffer.allocUnsafeSlow(lineBytes)
    let offset = 0
    for (const segment of segments) {
      offset += segment.copy(detached, offset)
    }
    records.push(detached)
    totalBytes += lineBytes
    segments = []
    lineBytes = 0
  }

  while (position < expectedFileBytes) {
    const readLength = Math.min(READ_CHUNK_BYTES, expectedFileBytes - position)
    const chunk = Buffer.allocUnsafe(readLength)
    let bytesRead: number
    try {
      ({ bytesRead } = await handle.read(chunk, 0, readLength, position))
    } catch {
      throw sourceError('source_changed', 'Claude Presentation source changed while being read')
    }
    if (bytesRead <= 0) {
      throw sourceError('source_changed', 'Claude Presentation source changed while being read')
    }
    position += bytesRead

    const contents = chunk.subarray(0, bytesRead)
    let segmentStart = 0
    while (segmentStart < contents.byteLength) {
      const lineBreak = contents.indexOf(0x0a, segmentStart)
      if (lineBreak < 0) break
      appendSegment(contents.subarray(segmentStart, lineBreak))
      finishRecord()
      segmentStart = lineBreak + 1
    }
    appendSegment(contents.subarray(segmentStart))
  }

  if (lineBytes > 0) finishRecord()
  return records
}

function parseSourceRecord(record: Buffer, lineNumber: number): SDKMessage {
  let text: string
  try {
    text = utf8Decoder.decode(record)
  } catch {
    throw corruptSource(lineNumber, 'record is not valid UTF-8')
  }
  if (text.trim().length === 0) {
    throw corruptSource(lineNumber, 'record is blank')
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw corruptSource(lineNumber, 'record is not complete JSON')
  }
  if (isLegacyAgentMessage(parsed)) return convertLegacyMessage(parsed)
  return parsed as SDKMessage
}

async function assertSourceUnchanged(
  filePath: string,
  handle: FileHandle,
  expected: SourceFingerprint,
): Promise<void> {
  let handleMetadata: BigIntStats
  let pathMetadata: BigIntStats
  try {
    [handleMetadata, pathMetadata] = await Promise.all([
      handle.stat({ bigint: true }),
      lstat(filePath, { bigint: true }),
    ])
  } catch {
    throw sourceError('source_changed', 'Claude Presentation source changed while being read')
  }

  if (!handleMetadata.isFile()
    || !pathMetadata.isFile()
    || pathMetadata.isSymbolicLink()
    || !sameFingerprint(fingerprint(handleMetadata), expected)
    || !sameFingerprint(fingerprint(pathMetadata), expected)) {
    throw sourceError('source_changed', 'Claude Presentation source changed while being read')
  }
}

function assertRegularFile(metadata: BigIntStats): void {
  if (metadata.isFile() && !metadata.isSymbolicLink()) return
  throw sourceError('invalid_path', 'Claude Presentation source must be a regular file')
}

function assertFileSize(size: bigint): void {
  if (size >= 0n && size <= BigInt(MAX_FILE_BYTES)) return
  throw sourceError(
    'source_too_large',
    `Claude Presentation source exceeds ${CLAUDE_PRESENTATION_SOURCE_MAX_TOTAL_BYTES} record bytes`,
  )
}

function fingerprint(metadata: BigIntStats): SourceFingerprint {
  return {
    dev: metadata.dev,
    ino: metadata.ino,
    size: metadata.size,
    mtimeNs: metadata.mtimeNs,
    ctimeNs: metadata.ctimeNs,
  }
}

function sameFingerprint(left: SourceFingerprint, right: SourceFingerprint): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs
}

function isLegacyAgentMessage(value: unknown): value is AgentMessage {
  return typeof value === 'object'
    && value !== null
    && 'role' in value
    && !('type' in value)
}

function parseAfterReadMetadataHook(
  options: ClaudePresentationSourceReadOptions,
): (() => void | Promise<void>) | undefined {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('Claude Presentation source options are invalid')
  }
  const hook = options.faultHooks?.afterReadMetadata
  if (hook !== undefined && typeof hook !== 'function') {
    throw new TypeError('Claude Presentation source options are invalid')
  }
  return hook
}

function emptySnapshot(): ClaudePresentationSourceSnapshot {
  return { messages: [], sourceRecordBytes: [] }
}

function isMissingError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function corruptSource(lineNumber: number, reason: string): ClaudePresentationSourceError {
  return sourceError(
    'corrupt_source',
    `Claude Presentation source is corrupt at line ${lineNumber}: ${reason}`,
  )
}

function sourceError(
  code: ClaudePresentationSourceErrorCode,
  message: string,
): ClaudePresentationSourceError {
  return new ClaudePresentationSourceError(code, message)
}
