import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  CODEX_STDERR_LOG_FILE_NAME,
  CodexRedactingLogSinkError,
  createCodexRedactingRotatingLoggerFactory,
  createCodexRedactingRotatingLogSink,
} from './redacting-log-sink'

const tempDirs: string[] = []

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

function createTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'proma-codex-stderr-'))
  tempDirs.push(root)
  return root
}

async function rejectionOf(promise: Promise<unknown>): Promise<CodexRedactingLogSinkError> {
  try {
    await promise
  } catch (error) {
    return error as CodexRedactingLogSinkError
  }
  throw new Error('Expected promise to reject')
}

describe('CodexRedactingRotatingFileLogSink', () => {
  test('creates isolated profile directories and hardens existing paths to private modes', async () => {
    const parent = createTempRoot()
    const rootDir = join(parent, 'logs')
    const firstDirectory = join(rootDir, 'profile-a')
    const firstLog = join(firstDirectory, CODEX_STDERR_LOG_FILE_NAME)
    const secondLog = join(rootDir, 'profile-b', CODEX_STDERR_LOG_FILE_NAME)

    mkdirSync(firstDirectory, { recursive: true, mode: 0o777 })
    chmodSync(rootDir, 0o777)
    chmodSync(firstDirectory, 0o777)
    writeFileSync(firstLog, 'existing\n', { mode: 0o666 })
    chmodSync(firstLog, 0o666)

    const createLogger = createCodexRedactingRotatingLoggerFactory({ rootDir })
    const [first, second] = await Promise.all([
      createLogger({ id: 'profile-a', codexHome: '/tmp/codex-a' }),
      createLogger({ id: 'profile-b', codexHome: '/tmp/codex-b' }),
    ])

    await Promise.all([first.write('first\n'), second.write('second\n')])
    await Promise.all([first.close(), second.close()])

    expect(readFileSync(firstLog, 'utf8')).toBe('existing\nfirst\n')
    expect(readFileSync(secondLog, 'utf8')).toBe('second\n')
    expect(statSync(rootDir).mode & 0o777).toBe(0o700)
    expect(statSync(firstDirectory).mode & 0o777).toBe(0o700)
    expect(statSync(dirname(secondLog)).mode & 0o777).toBe(0o700)
    expect(statSync(firstLog).mode & 0o777).toBe(0o600)
    expect(statSync(secondLog).mode & 0o777).toBe(0o600)
  })

  test('redacts supported credentials when every input character arrives separately', async () => {
    const rootDir = join(createTempRoot(), 'logs')
    const sink = await createCodexRedactingRotatingLogSink({
      rootDir,
      profileId: 'profile-streaming',
    })
    const input = [
      'Authorization: Bearer bearer-value\n',
      'key=sk-proj-ABC_123: rejected\n',
      '{"access_token":"access-value",',
      '"refreshToken":"refresh-value",',
      '"id-token":"id-value",',
      '"apiKey":"api-value",',
      '"password":"pass-value",',
      '"client_secret":"secret-value",',
      '"secret":""}\n',
      'secret note\n',
      'Bearer \nvisible\n',
      'ordinary api',
    ].join('')

    for (const character of input) await sink.write(character)

    const beforeClose = readFileSync(sink.logFilePath, 'utf8')
    expect(beforeClose).toEndWith('ordinary ')
    await sink.close()

    const output = readFileSync(sink.logFilePath, 'utf8')
    expect(output).toBe([
      'Authorization: Bearer [REDACTED]\n',
      'key=[REDACTED]: rejected\n',
      '{"access_token":"[REDACTED]",',
      '"refreshToken":"[REDACTED]",',
      '"id-token":"[REDACTED]",',
      '"apiKey":"[REDACTED]",',
      '"password":"[REDACTED]",',
      '"client_secret":"[REDACTED]",',
      '"secret":""}\n',
      'secret note\n',
      'Bearer \nvisible\n',
      'ordinary api',
    ].join(''))

    for (const secret of [
      'bearer-value',
      'sk-proj-ABC_123',
      'access-value',
      'refresh-value',
      'id-value',
      'api-value',
      'pass-value',
      'secret-value',
    ]) {
      expect(output).not.toContain(secret)
    }
  })

  test('serializes concurrent writes, splits oversized data, and keeps only three backups', async () => {
    const sink = await createCodexRedactingRotatingLogSink({
      rootDir: join(createTempRoot(), 'logs'),
      profileId: 'profile-rotation',
      maxFileBytes: 10,
      maxBackups: 3,
    })
    const chunks = ['0', '1', '2', '3', '4'].map(value => value.repeat(10))

    await Promise.all(chunks.map(chunk => sink.write(chunk)))
    await sink.close()

    expect(readFileSync(sink.logFilePath, 'utf8')).toBe(chunks[4]!)
    expect(readFileSync(`${sink.logFilePath}.1`, 'utf8')).toBe(chunks[3]!)
    expect(readFileSync(`${sink.logFilePath}.2`, 'utf8')).toBe(chunks[2]!)
    expect(readFileSync(`${sink.logFilePath}.3`, 'utf8')).toBe(chunks[1]!)
    expect(existsSync(`${sink.logFilePath}.4`)).toBe(false)

    for (const filePath of [
      sink.logFilePath,
      `${sink.logFilePath}.1`,
      `${sink.logFilePath}.2`,
      `${sink.logFilePath}.3`,
    ]) {
      expect(statSync(filePath).size).toBeLessThanOrEqual(10)
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
    }
  })

  test('flushes an unterminated sensitive value without exposing it', async () => {
    const sink = await createCodexRedactingRotatingLogSink({
      rootDir: join(createTempRoot(), 'logs'),
      profileId: 'profile-partial-secret',
    })

    await sink.write('password="unterminated-source-secret')
    await sink.close()

    const output = readFileSync(sink.logFilePath, 'utf8')
    expect(output).toBe('password="[REDACTED]')
    expect(output).not.toContain('unterminated-source-secret')
  })

  test('makes close idempotent, waits for queued writes, and rejects later writes safely', async () => {
    const sink = await createCodexRedactingRotatingLogSink({
      rootDir: join(createTempRoot(), 'logs'),
      profileId: 'profile-close',
    })

    const writePromise = sink.write('ordinary api')
    const firstClose = sink.close()
    const secondClose = sink.close()
    expect(secondClose).toBe(firstClose)

    await Promise.all([writePromise, firstClose])
    expect(readFileSync(sink.logFilePath, 'utf8')).toBe('ordinary api')
    await expect(sink.close()).resolves.toBeUndefined()

    const source = 'sk-source-secret-must-not-appear'
    const error = await rejectionOf(sink.write(source))
    expect(error).toMatchObject({ code: 'closed' })
    expect(error.message).not.toContain(source)
  })

  test('rejects unsafe profile segments and filesystem failures without echoing source values', async () => {
    const parent = createTempRoot()
    const rootDir = join(parent, 'logs')
    const createLogger = createCodexRedactingRotatingLoggerFactory({ rootDir })
    const unsafeSegments = [
      '../profile-source-secret',
      'profile/source-secret',
      'profile\\source-secret',
      'CON',
      'profile.',
      'profile\0source-secret',
    ]

    for (const profileId of unsafeSegments) {
      const error = await rejectionOf(Promise.resolve(createLogger({
        id: profileId,
        codexHome: '/tmp/codex',
      })))
      expect(error).toMatchObject({ code: 'invalid_path' })
      expect(error.message).not.toContain(profileId)
    }
    expect(existsSync(resolve(rootDir, '../profile-source-secret'))).toBe(false)

    const blockedRoot = join(parent, 'filesystem-source-secret')
    writeFileSync(blockedRoot, 'not a directory')
    const ioError = await rejectionOf(createCodexRedactingRotatingLogSink({
      rootDir: blockedRoot,
      profileId: 'profile-safe',
    }))
    expect(ioError).toMatchObject({ code: 'io_error' })
    expect(ioError.message).toBe('Failed to initialize Codex stderr log')
    expect(ioError.message).not.toContain('filesystem-source-secret')
  })

  test('validates injected limits without creating profile paths', async () => {
    const rootDir = join(createTempRoot(), 'logs')

    expect(() => createCodexRedactingRotatingLoggerFactory({
      rootDir,
      maxFileBytes: 0,
    })).not.toThrow()
    const invalidSizeFactory = createCodexRedactingRotatingLoggerFactory({
      rootDir,
      maxFileBytes: 0,
    })
    expect(await rejectionOf(Promise.resolve(
      invalidSizeFactory({ id: 'profile-size', codexHome: '/tmp/codex' }),
    )))
      .toMatchObject({ code: 'invalid_options' })

    const invalidBackupsFactory = createCodexRedactingRotatingLoggerFactory({
      rootDir,
      maxBackups: 4,
    })
    expect(await rejectionOf(Promise.resolve(
      invalidBackupsFactory({ id: 'profile-backups', codexHome: '/tmp/codex' }),
    )))
      .toMatchObject({ code: 'invalid_options' })
    expect(existsSync(rootDir)).toBe(false)
  })
})
