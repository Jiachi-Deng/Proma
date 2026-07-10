import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, rename, rm } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import type {
  CodexRedactingRotatingLoggerFactory,
  CodexRedactingRotatingLogSink as CodexRedactingRotatingLogSinkContract,
} from './app-server-supervisor'

export const DEFAULT_CODEX_STDERR_LOG_MAX_FILE_BYTES = 1024 * 1024
export const DEFAULT_CODEX_STDERR_LOG_MAX_BACKUPS = 3
export const CODEX_STDERR_LOG_FILE_NAME = 'stderr.log'
export const CODEX_LOG_REDACTION_MARKER = '[REDACTED]'

export interface CodexRedactingRotatingLoggerFactoryOptions {
  rootDir: string
  maxFileBytes?: number
  maxBackups?: number
}

export interface CodexRedactingRotatingLogSinkOptions
  extends CodexRedactingRotatingLoggerFactoryOptions {
  profileId: string
}

export type CodexRedactingLogSinkErrorCode =
  | 'closed'
  | 'invalid_input'
  | 'invalid_options'
  | 'invalid_path'
  | 'io_error'

export class CodexRedactingLogSinkError extends Error {
  constructor(
    readonly code: CodexRedactingLogSinkErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'CodexRedactingLogSinkError'
  }
}

const fileOperationTails = new Map<string, Promise<void>>()
const safePathSegment = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const windowsReservedName = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i
const sensitiveFieldSuffixes = Object.freeze([
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'apikey',
  'password',
  'secret',
] as const)
const MAX_FIELD_CANDIDATE_LENGTH = 64

const isNodeError = (error: unknown): error is NodeJS.ErrnoException =>
  error instanceof Error && 'code' in error

function sinkError(
  error: unknown,
  code: CodexRedactingLogSinkErrorCode,
  message: string,
): CodexRedactingLogSinkError {
  return error instanceof CodexRedactingLogSinkError
    ? error
    : new CodexRedactingLogSinkError(code, message)
}

function enqueueFileOperation<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = fileOperationTails.get(key) ?? Promise.resolve()
  const result = previous.then(operation)
  const tail = result.then(
    () => undefined,
    () => undefined,
  )

  fileOperationTails.set(key, tail)
  void tail.then(() => {
    if (fileOperationTails.get(key) === tail) fileOperationTails.delete(key)
  })
  return result
}

function assertPositiveSafeInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new CodexRedactingLogSinkError(
      'invalid_options',
      `${label} must be a positive safe integer`,
    )
  }
}

function assertMaxBackups(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > DEFAULT_CODEX_STDERR_LOG_MAX_BACKUPS) {
    throw new CodexRedactingLogSinkError(
      'invalid_options',
      `maxBackups must be an integer between 0 and ${DEFAULT_CODEX_STDERR_LOG_MAX_BACKUPS}`,
    )
  }
}

function assertSafeProfileId(profileId: string): void {
  if (
    typeof profileId !== 'string'
    || !safePathSegment.test(profileId)
    || profileId.endsWith('.')
    || windowsReservedName.test(profileId)
  ) {
    throw new CodexRedactingLogSinkError(
      'invalid_path',
      'Codex log profile id must be a safe path segment',
    )
  }
}

async function ensurePrivateDirectory(directory: string, label: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const metadata = await lstat(directory)
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new CodexRedactingLogSinkError(
      'invalid_path',
      `${label} must be a real directory`,
    )
  }
  await chmod(directory, 0o700)
}

async function inspectPrivateFile(filePath: string): Promise<number | undefined> {
  try {
    const metadata = await lstat(filePath)
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new CodexRedactingLogSinkError(
        'invalid_path',
        'Codex stderr log path must be a regular file',
      )
    }
    await chmod(filePath, 0o600)
    return metadata.size
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return undefined
    throw error
  }
}

async function appendPrivateFile(filePath: string, data: Buffer): Promise<void> {
  const handle = await open(
    filePath,
    constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  )
  try {
    await handle.chmod(0o600)
    await handle.writeFile(data)
  } finally {
    await handle.close()
  }
}

function backupPath(logFilePath: string, index: number): string {
  return `${logFilePath}.${index}`
}

async function rotateFiles(logFilePath: string, maxBackups: number): Promise<void> {
  const paths = [
    logFilePath,
    ...Array.from(
      { length: DEFAULT_CODEX_STDERR_LOG_MAX_BACKUPS },
      (_, index) => backupPath(logFilePath, index + 1),
    ),
  ]
  const existing = await Promise.all(paths.map(path => inspectPrivateFile(path)))

  if (maxBackups === 0) {
    await rm(logFilePath, { force: true })
    return
  }

  for (let index = maxBackups; index >= 1; index -= 1) {
    const destination = backupPath(logFilePath, index)
    const source = index === 1 ? logFilePath : backupPath(logFilePath, index - 1)
    await rm(destination, { force: true })
    if (existing[index - 1] !== undefined) await rename(source, destination)
  }
}

async function ensurePrivateLogPaths(
  rootDir: string,
  profileLogDir: string,
  logFilePath: string,
  maxBackups: number,
): Promise<void> {
  await ensurePrivateDirectory(rootDir, 'Codex stderr log root')
  await ensurePrivateDirectory(profileLogDir, 'Codex stderr profile log directory')
  await inspectPrivateFile(logFilePath)
  for (let index = 1; index <= DEFAULT_CODEX_STDERR_LOG_MAX_BACKUPS; index += 1) {
    await inspectPrivateFile(backupPath(logFilePath, index))
  }
  for (
    let index = maxBackups + 1;
    index <= DEFAULT_CODEX_STDERR_LOG_MAX_BACKUPS;
    index += 1
  ) {
    await rm(backupPath(logFilePath, index), { force: true })
  }
}

async function appendWithRotation(
  rootDir: string,
  profileLogDir: string,
  logFilePath: string,
  text: string,
  maxFileBytes: number,
  maxBackups: number,
): Promise<void> {
  if (text.length === 0) return

  await ensurePrivateLogPaths(rootDir, profileLogDir, logFilePath, maxBackups)
  const data = Buffer.from(text, 'utf8')
  let offset = 0

  while (offset < data.byteLength) {
    let currentSize = await inspectPrivateFile(logFilePath) ?? 0
    if (currentSize >= maxFileBytes) {
      await rotateFiles(logFilePath, maxBackups)
      currentSize = 0
    }

    const writableBytes = Math.min(maxFileBytes - currentSize, data.byteLength - offset)
    await appendPrivateFile(logFilePath, data.subarray(offset, offset + writableBytes))
    offset += writableBytes
  }
}

type StreamRedactionState =
  | { kind: 'normal' }
  | { kind: 'after-field-key' }
  | { kind: 'before-value'; mode: 'field' | 'token' }
  | { kind: 'pending-quoted-value'; quote: '"' | "'"; mode: 'field' | 'token' }
  | { kind: 'unquoted-value'; mode: 'field' | 'token' }
  | { kind: 'quoted-value'; quote: '"' | "'"; escaped: boolean }

function isAsciiLetter(character: string): boolean {
  return /^[A-Za-z]$/.test(character)
}

function isCandidateCharacter(character: string): boolean {
  return /^[A-Za-z0-9_-]$/.test(character)
}

function isWordCharacter(character: string): boolean {
  return /^[A-Za-z0-9_]$/.test(character)
}

function isHorizontalWhitespace(character: string): boolean {
  return character === ' ' || character === '\t'
}

function isLineBreak(character: string): boolean {
  return character === '\r' || character === '\n'
}

function isValueTerminator(character: string): boolean {
  return /[\s,"'&;}\])]/.test(character)
}

function isTokenCharacter(character: string): boolean {
  return /^[A-Za-z0-9._~+/=-]$/.test(character)
}

function canonicalFieldName(candidate: string): string {
  return candidate.replaceAll('_', '').replaceAll('-', '').toLowerCase()
}

function isSensitiveField(candidate: string): boolean {
  const canonical = canonicalFieldName(candidate)
  return sensitiveFieldSuffixes.some(
    suffix => canonical === suffix || canonical.endsWith(suffix),
  )
}

class StreamingLogRedactor {
  private state: StreamRedactionState = { kind: 'normal' }
  private candidate = ''
  private previousWasWordCharacter = false
  private ended = false

  write(chunk: string): string {
    if (this.ended) {
      throw new CodexRedactingLogSinkError('closed', 'Codex stderr log sink is closed')
    }

    const output: string[] = []
    for (const character of chunk) this.consume(character, output)
    return output.join('')
  }

  end(): string {
    if (this.ended) return ''
    this.ended = true

    const output: string[] = []
    if (this.state.kind === 'normal' && this.candidate.length > 0) {
      output.push(this.candidate)
      this.candidate = ''
    } else if (this.state.kind === 'pending-quoted-value') {
      output.push(this.state.quote)
    }
    this.state = { kind: 'normal' }
    return output.join('')
  }

  private consume(character: string, output: string[]): void {
    let shouldReprocess = true

    while (shouldReprocess) {
      shouldReprocess = false

      switch (this.state.kind) {
        case 'normal':
          shouldReprocess = this.consumeNormal(character, output)
          break
        case 'after-field-key':
          shouldReprocess = this.consumeAfterFieldKey(character, output)
          break
        case 'before-value':
          shouldReprocess = this.consumeBeforeValue(character, output)
          break
        case 'pending-quoted-value':
          shouldReprocess = this.consumePendingQuotedValue(character, output)
          break
        case 'unquoted-value':
          if (
            this.state.mode === 'token'
              ? !isTokenCharacter(character)
              : isValueTerminator(character)
          ) {
            this.state = { kind: 'normal' }
            shouldReprocess = true
          } else {
            this.previousWasWordCharacter = isWordCharacter(character)
          }
          break
        case 'quoted-value':
          this.consumeQuotedValue(character, output)
          break
      }
    }
  }

  private consumeNormal(character: string, output: string[]): boolean {
    if (this.candidate.length > 0) {
      if (isCandidateCharacter(character)) {
        this.candidate += character

        if (this.candidate.toLowerCase() === 'sk-') {
          output.push(CODEX_LOG_REDACTION_MARKER)
          this.candidate = ''
          this.previousWasWordCharacter = false
          this.state = { kind: 'unquoted-value', mode: 'token' }
        } else if (this.candidate.length > MAX_FIELD_CANDIDATE_LENGTH) {
          output.push(this.candidate)
          this.previousWasWordCharacter = isWordCharacter(character)
          this.candidate = ''
        }
        return false
      }

      const candidate = this.candidate
      this.candidate = ''
      this.previousWasWordCharacter = isWordCharacter(candidate.at(-1) ?? '')

      if (isSensitiveField(candidate)) {
        output.push(candidate)
        this.state = { kind: 'after-field-key' }
        return true
      }

      if (candidate.toLowerCase() === 'bearer' && isHorizontalWhitespace(character)) {
        output.push(candidate, character)
        this.previousWasWordCharacter = false
        this.state = { kind: 'before-value', mode: 'token' }
        return false
      }

      output.push(candidate)
      return true
    }

    if (isAsciiLetter(character) && !this.previousWasWordCharacter) {
      this.candidate = character
      return false
    }

    output.push(character)
    this.previousWasWordCharacter = isWordCharacter(character)
    return false
  }

  private consumeAfterFieldKey(character: string, output: string[]): boolean {
    if (isHorizontalWhitespace(character) || character === '"' || character === "'") {
      output.push(character)
      this.previousWasWordCharacter = false
      return false
    }

    if (character === ':' || character === '=') {
      output.push(character)
      this.previousWasWordCharacter = false
      this.state = { kind: 'before-value', mode: 'field' }
      return false
    }

    if (isLineBreak(character)) {
      output.push(character)
      this.previousWasWordCharacter = false
      this.state = { kind: 'normal' }
      return false
    }

    this.state = { kind: 'normal' }
    return true
  }

  private consumeBeforeValue(character: string, output: string[]): boolean {
    if (this.state.kind !== 'before-value') return true
    const mode = this.state.mode

    if (isHorizontalWhitespace(character)) {
      output.push(character)
      this.previousWasWordCharacter = false
      return false
    }

    if (isLineBreak(character) || (isValueTerminator(character) && character !== '"' && character !== "'")) {
      output.push(character)
      this.previousWasWordCharacter = isWordCharacter(character)
      this.state = { kind: 'normal' }
      return false
    }

    if (character === '"' || character === "'") {
      this.previousWasWordCharacter = false
      this.state = { kind: 'pending-quoted-value', quote: character, mode }
      return false
    }

    output.push(CODEX_LOG_REDACTION_MARKER)
    this.state = { kind: 'unquoted-value', mode }
    return true
  }

  private consumePendingQuotedValue(character: string, output: string[]): boolean {
    if (this.state.kind !== 'pending-quoted-value') return true
    const quote = this.state.quote

    if (character === quote) {
      output.push(quote, quote)
      this.previousWasWordCharacter = false
      this.state = { kind: 'normal' }
      return false
    }

    output.push(quote, CODEX_LOG_REDACTION_MARKER)
    this.state = { kind: 'quoted-value', quote, escaped: false }
    return true
  }

  private consumeQuotedValue(character: string, output: string[]): void {
    if (this.state.kind !== 'quoted-value') return

    if (this.state.escaped) {
      this.state.escaped = false
      this.previousWasWordCharacter = isWordCharacter(character)
      return
    }
    if (character === '\\') {
      this.state.escaped = true
      this.previousWasWordCharacter = false
      return
    }
    if (character === this.state.quote) {
      output.push(character)
      this.previousWasWordCharacter = false
      this.state = { kind: 'normal' }
      return
    }
    this.previousWasWordCharacter = isWordCharacter(character)
  }
}

export class CodexRedactingRotatingFileLogSink
  implements CodexRedactingRotatingLogSinkContract {
  readonly rootDir: string
  readonly profileLogDir: string
  readonly logFilePath: string
  readonly maxFileBytes: number
  readonly maxBackups: number

  private readonly redactor = new StreamingLogRedactor()
  private operationTail: Promise<void> = Promise.resolve()
  private initialized = false
  private closing = false
  private closePromise?: Promise<void>

  constructor(options: CodexRedactingRotatingLogSinkOptions) {
    if (typeof options?.rootDir !== 'string' || options.rootDir.trim().length === 0) {
      throw new CodexRedactingLogSinkError(
        'invalid_options',
        'rootDir must be a non-empty string',
      )
    }
    assertSafeProfileId(options.profileId)

    const maxFileBytes = options.maxFileBytes ?? DEFAULT_CODEX_STDERR_LOG_MAX_FILE_BYTES
    const maxBackups = options.maxBackups ?? DEFAULT_CODEX_STDERR_LOG_MAX_BACKUPS
    assertPositiveSafeInteger(maxFileBytes, 'maxFileBytes')
    assertMaxBackups(maxBackups)

    this.rootDir = resolve(options.rootDir)
    this.profileLogDir = resolve(this.rootDir, options.profileId)
    this.logFilePath = resolve(this.profileLogDir, CODEX_STDERR_LOG_FILE_NAME)
    this.maxFileBytes = maxFileBytes
    this.maxBackups = maxBackups

    const childPath = relative(this.rootDir, this.profileLogDir)
    if (
      childPath.length === 0
      || childPath === '..'
      || childPath.startsWith(`..${sep}`)
      || isAbsolute(childPath)
    ) {
      throw new CodexRedactingLogSinkError(
        'invalid_path',
        'Codex profile log directory must remain inside rootDir',
      )
    }
  }

  initialize(): Promise<void> {
    return this.enqueue(async () => {
      if (this.initialized) return
      await enqueueFileOperation(this.logFilePath, async () => {
        await ensurePrivateLogPaths(
          this.rootDir,
          this.profileLogDir,
          this.logFilePath,
          this.maxBackups,
        )
      })
      this.initialized = true
    }, 'Failed to initialize Codex stderr log')
  }

  write(chunk: string): Promise<void> {
    if (this.closing) {
      return Promise.reject(new CodexRedactingLogSinkError(
        'closed',
        'Codex stderr log sink is closed',
      ))
    }
    if (typeof chunk !== 'string') {
      return Promise.reject(new CodexRedactingLogSinkError(
        'invalid_input',
        'Codex stderr log chunk must be a string',
      ))
    }

    return this.enqueue(async () => {
      const redacted = this.redactor.write(chunk)
      if (redacted.length === 0) return
      await this.append(redacted)
    }, 'Failed to write Codex stderr log')
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closing = true
    this.closePromise = this.enqueue(async () => {
      const finalText = this.redactor.end()
      if (finalText.length > 0) await this.append(finalText)
    }, 'Failed to close Codex stderr log')
    return this.closePromise
  }

  private append(text: string): Promise<void> {
    return enqueueFileOperation(this.logFilePath, async () => {
      await appendWithRotation(
        this.rootDir,
        this.profileLogDir,
        this.logFilePath,
        text,
        this.maxFileBytes,
        this.maxBackups,
      )
      this.initialized = true
    })
  }

  private enqueue(operation: () => Promise<void>, failureMessage: string): Promise<void> {
    const queued = this.operationTail.then(operation)
    const exposed = queued.catch((error: unknown) => {
      throw sinkError(error, 'io_error', failureMessage)
    })
    this.operationTail = exposed.then(
      () => undefined,
      () => undefined,
    )
    return exposed
  }
}

export async function createCodexRedactingRotatingLogSink(
  options: CodexRedactingRotatingLogSinkOptions,
): Promise<CodexRedactingRotatingFileLogSink> {
  const sink = new CodexRedactingRotatingFileLogSink(options)
  await sink.initialize()
  return sink
}

export function createCodexRedactingRotatingLoggerFactory(
  options: CodexRedactingRotatingLoggerFactoryOptions,
): CodexRedactingRotatingLoggerFactory {
  const configured = { ...options }
  return async profile => createCodexRedactingRotatingLogSink({
    ...configured,
    profileId: profile.id,
  })
}
