import { afterEach, describe, expect, test } from 'bun:test'
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { AgentRuntimeEvent } from '@proma/shared'
import {
  CodexRuntimeEventStore,
  RuntimeEventStore,
  type RuntimeEventStoreError,
} from './runtime-event-store'

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function createRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'proma-runtime-events-'))
  tempDirs.push(root)
  return root
}

function runtimeEvent(
  sequence: number,
  overrides: Partial<AgentRuntimeEvent> = {},
): AgentRuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: `event-${sequence}`,
    runId: 'run-1',
    sequence,
    runtime: 'codex-app-server',
    sessionId: 'session-1',
    providerSessionId: 'thread-1',
    turnId: 'turn-1',
    type: 'item/completed',
    timestamp: 1_700_000_000_000 + sequence,
    payload: { sequence },
    ...overrides,
  }
}

function sourceRecordBytes(events: readonly AgentRuntimeEvent[]): Buffer[] {
  return events.map(event => Buffer.from(JSON.stringify(event), 'utf8'))
}

async function rejectionOf(promise: Promise<unknown>): Promise<RuntimeEventStoreError> {
  try {
    await promise
  } catch (error) {
    return error as RuntimeEventStoreError
  }
  throw new Error('Expected promise to reject')
}

describe('RuntimeEventStore', () => {
  test('awaits durable append and recovers sequence state after restart', async () => {
    const root = createRoot()
    const firstStore = new RuntimeEventStore(root)
    const first = runtimeEvent(1)
    const second = runtimeEvent(2)

    await firstStore.append(first)
    const filePath = firstStore.getRunFilePath('session-1', 'run-1')
    expect(filePath).toBe(join(root, 'session-1', 'run-1.jsonl'))
    expect(readFileSync(filePath, 'utf8')).toBe(`${JSON.stringify(first)}\n`)
    expect(statSync(root).mode & 0o777).toBe(0o700)
    expect(statSync(dirname(filePath)).mode & 0o777).toBe(0o700)
    expect(statSync(filePath).mode & 0o777).toBe(0o600)

    await firstStore.append(second)
    const restartedStore = new RuntimeEventStore({ rootDir: root })
    expect(await restartedStore.replay('session-1', 'run-1')).toEqual([first, second])

    const third = runtimeEvent(3)
    await restartedStore.append(third)
    expect((await restartedStore.replay('session-1', 'run-1')).map(event => event.sequence))
      .toEqual([1, 2, 3])
  })

  test('serializes concurrent appends for the same run across store instances', async () => {
    const root = createRoot()
    const stores = [new RuntimeEventStore(root), new RuntimeEventStore(root)]
    const events = Array.from({ length: 20 }, (_, index) => runtimeEvent(index + 1))

    await Promise.all(events.map((event, index) => stores[index % stores.length]!.append(event)))

    const replayed = await stores[0]!.replay('session-1', 'run-1')
    expect(replayed).toEqual(events)
    expect(readFileSync(stores[0]!.getRunFilePath('session-1', 'run-1'), 'utf8').split('\n'))
      .toHaveLength(events.length + 1)
  })

  test('rejects duplicate eventIds without poisoning later appends', async () => {
    const root = createRoot()
    await new RuntimeEventStore(root).append(runtimeEvent(1))
    const store = new RuntimeEventStore(root)

    const duplicate = await rejectionOf(store.append(runtimeEvent(2, { eventId: 'event-1' })))
    expect(duplicate).toMatchObject({ code: 'duplicate_event_id' })

    await store.append(runtimeEvent(2))
    expect((await store.replay('session-1', 'run-1')).map(event => event.eventId))
      .toEqual(['event-1', 'event-2'])
  })

  test('rejects non-Codex runtime events', async () => {
    const store = new CodexRuntimeEventStore(createRoot())
    const error = await rejectionOf(store.append(runtimeEvent(1, {
      runtime: 'claude-sdk',
    })))

    expect(error).toMatchObject({ code: 'invalid_event' })
  })

  test('requires sequence one first and rejects gaps without poisoning the run queue', async () => {
    const store = new RuntimeEventStore(createRoot())

    expect(await rejectionOf(store.append(runtimeEvent(2))))
      .toMatchObject({ code: 'out_of_order_sequence' })
    await store.append(runtimeEvent(1))
    expect(await rejectionOf(store.append(runtimeEvent(3))))
      .toMatchObject({ code: 'out_of_order_sequence' })
    await store.append(runtimeEvent(2))

    expect((await store.replay('session-1', 'run-1')).map(event => event.sequence))
      .toEqual([1, 2])
  })

  test('ignores and repairs an unterminated truncated tail before continuing', async () => {
    const root = createRoot()
    const firstStore = new RuntimeEventStore(root)
    const first = runtimeEvent(1)
    const second = runtimeEvent(2)
    await firstStore.append(first)

    const filePath = firstStore.getRunFilePath('session-1', 'run-1')
    appendFileSync(filePath, JSON.stringify(second).slice(0, -1), 'utf8')

    const restartedStore = new RuntimeEventStore(root)
    expect(await restartedStore.replay('session-1', 'run-1')).toEqual([first])
    expect(readFileSync(filePath, 'utf8')).toBe(`${JSON.stringify(first)}\n`)

    await restartedStore.append(second)
    expect(await restartedStore.replay('session-1', 'run-1')).toEqual([first, second])
  })

  test('repairs a valid final JSON event that only lost its newline', async () => {
    const root = createRoot()
    const store = new RuntimeEventStore(root)
    const first = runtimeEvent(1)
    const filePath = store.getRunFilePath('session-1', 'run-1')

    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, JSON.stringify(first), { encoding: 'utf8', flag: 'wx' })

    expect(await store.replay('session-1', 'run-1')).toEqual([first])
    expect(readFileSync(filePath, 'utf8')).toBe(`${JSON.stringify(first)}\n`)
    await store.append(runtimeEvent(2))
  })

  test('reports a complete corrupt middle line and leaves the log untouched', async () => {
    const root = createRoot()
    const store = new RuntimeEventStore(root)
    const first = runtimeEvent(1)
    const second = runtimeEvent(2)
    const filePath = store.getRunFilePath('session-1', 'run-1')
    const corruptContents = `${JSON.stringify(first)}\n{not-json}\n${JSON.stringify(second)}\n`
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, corruptContents, 'utf8')

    const error = await rejectionOf(store.replay('session-1', 'run-1'))
    expect(error).toMatchObject({ code: 'corrupt_log' })
    expect(error.message).toContain('line 2')
    expect(readFileSync(filePath, 'utf8')).toBe(corruptContents)
  })

  test('reports persisted duplicate, sequence, and path invariant corruption', async () => {
    const cases: AgentRuntimeEvent[][] = [
      [runtimeEvent(1), runtimeEvent(2, { eventId: 'event-1' })],
      [runtimeEvent(1), runtimeEvent(3)],
      [runtimeEvent(1, { sessionId: 'session-other' })],
    ]

    for (const events of cases) {
      const store = new RuntimeEventStore(createRoot())
      const filePath = store.getRunFilePath('session-1', 'run-1')
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, `${events.map(event => JSON.stringify(event)).join('\n')}\n`, 'utf8')

      expect(await rejectionOf(store.replay('session-1', 'run-1')))
        .toMatchObject({ code: 'corrupt_log' })
    }
  })

  test('rejects oversized event lines before creating a run file', async () => {
    const root = createRoot()
    const store = new RuntimeEventStore({ rootDir: root, maxLineBytes: 256 })
    const oversized = runtimeEvent(1, { payload: { text: 'x'.repeat(1_024) } })
    const filePath = store.getRunFilePath('session-1', 'run-1')

    expect(await rejectionOf(store.append(oversized)))
      .toMatchObject({ code: 'line_too_large' })
    expect(existsSync(filePath)).toBe(false)
  })

  test('rejects traversal segments without writing outside rootDir', async () => {
    const root = createRoot()
    const store = new RuntimeEventStore(root)
    const outsidePath = resolve(root, '../escaped-session/run-1.jsonl')

    expect(() => store.getRunFilePath('../escaped-session', 'run-1'))
      .toThrow('safe path segment')
    expect(() => store.getRunFilePath('CON', 'run-1'))
      .toThrow('safe path segment')
    expect(await rejectionOf(store.append(runtimeEvent(1, {
      sessionId: '../escaped-session',
    }))))
      .toMatchObject({ code: 'invalid_path' })
    expect(await rejectionOf(store.replay('session-1', '..\\escaped-run')))
      .toMatchObject({ code: 'invalid_path' })
    expect(existsSync(outsidePath)).toBe(false)
    expect(existsSync(dirname(outsidePath))).toBe(false)
  })

  test.skipIf(process.platform === 'win32')(
    'rejects a symlinked session directory instead of following it outside storage',
    async () => {
      const root = createRoot()
      const outside = createRoot()
      symlinkSync(outside, join(root, 'session-1'))
      const store = new RuntimeEventStore(root)

      expect(await rejectionOf(store.append(runtimeEvent(1))))
        .toMatchObject({ code: 'invalid_path' })
      expect(existsSync(join(outside, 'run-1.jsonl'))).toBe(false)
    },
  )

  describe('readPresentationSourceSnapshot', () => {
    test('returns validated events with matching newline-free source bytes without modifying the log', async () => {
      const root = createRoot()
      const store = new RuntimeEventStore(root)
      const events = [runtimeEvent(1), runtimeEvent(2)]
      for (const event of events) await store.append(event)

      const filePath = store.getRunFilePath('session-1', 'run-1')
      const before = readFileSync(filePath)
      const snapshot = await store.readPresentationSourceSnapshot('session-1', 'run-1')

      expect(snapshot.events).toEqual(events)
      expect(snapshot.sourceRecordBytes).toEqual(sourceRecordBytes(events))
      expect(snapshot.sourceRecordBytes.every(record => Buffer.isBuffer(record))).toBe(true)
      expect(snapshot.sourceRecordBytes.every(record => !record.includes(0x0a))).toBe(true)
      expect(readFileSync(filePath)).toEqual(before)
    })

    test('reads a complete final JSON record without appending its missing newline', async () => {
      const root = createRoot()
      const store = new RuntimeEventStore(root)
      const events = [runtimeEvent(1), runtimeEvent(2)]
      const filePath = store.getRunFilePath('session-1', 'run-1')
      const contents = events.map(event => JSON.stringify(event)).join('\n')
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, contents, 'utf8')

      const snapshot = await store.readPresentationSourceSnapshot('session-1', 'run-1')

      expect(snapshot.events).toEqual(events)
      expect(snapshot.sourceRecordBytes).toEqual(sourceRecordBytes(events))
      expect(readFileSync(filePath, 'utf8')).toBe(contents)
    })

    test('reports a corrupt partial final record without truncating it', async () => {
      const root = createRoot()
      const store = new RuntimeEventStore(root)
      const first = runtimeEvent(1)
      const partialSecond = JSON.stringify(runtimeEvent(2)).slice(0, -1)
      const contents = `${JSON.stringify(first)}\n${partialSecond}`
      const filePath = store.getRunFilePath('session-1', 'run-1')
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, contents, 'utf8')

      const error = await rejectionOf(
        store.readPresentationSourceSnapshot('session-1', 'run-1'),
      )

      expect(error).toMatchObject({ code: 'corrupt_log' })
      expect(error.message).toContain('line 2')
      expect(readFileSync(filePath, 'utf8')).toBe(contents)
    })

    test('returns detached Buffer records', async () => {
      const root = createRoot()
      const store = new RuntimeEventStore(root)
      const events = [runtimeEvent(1), runtimeEvent(2)]
      for (const event of events) await store.append(event)

      const filePath = store.getRunFilePath('session-1', 'run-1')
      const before = readFileSync(filePath)
      const snapshot = await store.readPresentationSourceSnapshot('session-1', 'run-1')
      expect(snapshot.sourceRecordBytes[0]!.buffer)
        .not.toBe(snapshot.sourceRecordBytes[1]!.buffer)

      snapshot.sourceRecordBytes[0]!.fill(0)
      const freshSnapshot = await store.readPresentationSourceSnapshot('session-1', 'run-1')

      expect(snapshot.events).toEqual(events)
      expect(snapshot.sourceRecordBytes[1]).toEqual(sourceRecordBytes(events)[1])
      expect(freshSnapshot.sourceRecordBytes).toEqual(sourceRecordBytes(events))
      expect(readFileSync(filePath)).toEqual(before)
    })

    test('waits behind concurrent appends on the shared run queue', async () => {
      const root = createRoot()
      const appendStore = new RuntimeEventStore(root)
      const snapshotStore = new RuntimeEventStore(root)
      const events = Array.from({ length: 12 }, (_, index) => runtimeEvent(index + 1))

      const appendTasks = events.map(event => appendStore.append(event))
      const snapshot = await snapshotStore.readPresentationSourceSnapshot('session-1', 'run-1')
      await Promise.all(appendTasks)

      expect(snapshot.events).toEqual(events)
      expect(snapshot.sourceRecordBytes).toEqual(sourceRecordBytes(events))
      expect(readFileSync(appendStore.getRunFilePath('session-1', 'run-1'), 'utf8'))
        .toBe(`${events.map(event => JSON.stringify(event)).join('\n')}\n`)
    })

    test('inherits invalid path and symlink protections without touching outside data', async () => {
      const root = createRoot()
      const store = new RuntimeEventStore(root)
      const outsidePath = resolve(root, '../escaped-session/run-1.jsonl')

      expect(await rejectionOf(
        store.readPresentationSourceSnapshot('../escaped-session', 'run-1'),
      )).toMatchObject({ code: 'invalid_path' })
      expect(await rejectionOf(
        store.readPresentationSourceSnapshot('session-1', '..\\escaped-run'),
      )).toMatchObject({ code: 'invalid_path' })
      expect(existsSync(outsidePath)).toBe(false)

      if (process.platform !== 'win32') {
        const outside = createRoot()
        const outsideFile = join(outside, 'run-1.jsonl')
        const outsideContents = `${JSON.stringify(runtimeEvent(1))}\n`
        writeFileSync(outsideFile, outsideContents, 'utf8')
        symlinkSync(outside, join(root, 'session-1'))

        expect(await rejectionOf(
          store.readPresentationSourceSnapshot('session-1', 'run-1'),
        )).toMatchObject({ code: 'invalid_path' })
        expect(readFileSync(outsideFile, 'utf8')).toBe(outsideContents)
      }
    })

    test('rejects a symlinked run file and an oversized sparse snapshot before reading bytes', async () => {
      if (process.platform === 'win32') return

      const root = createRoot()
      const store = new RuntimeEventStore(root)
      const filePath = store.getRunFilePath('session-1', 'run-1')
      const outside = join(createRoot(), 'outside.jsonl')
      const outsideContents = `${JSON.stringify(runtimeEvent(1))}\n`
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(outside, outsideContents, 'utf8')
      symlinkSync(outside, filePath)

      expect(await rejectionOf(
        store.readPresentationSourceSnapshot('session-1', 'run-1'),
      )).toMatchObject({ code: 'corrupt_log' })
      expect(readFileSync(outside, 'utf8')).toBe(outsideContents)

      rmSync(filePath)
      writeFileSync(filePath, '')
      truncateSync(filePath, 512 * 1024 * 1024 + 1)
      expect(await rejectionOf(
        store.readPresentationSourceSnapshot('session-1', 'run-1'),
      )).toMatchObject({ code: 'snapshot_too_large' })
    })
  })

  describe('listRunIds', () => {
    test('returns [] for missing root or session without creating directories', async () => {
      const missingRoot = join(createRoot(), 'runtime-events')
      const missingRootStore = new RuntimeEventStore(missingRoot)

      expect(await missingRootStore.listRunIds('session-1')).toEqual([])
      expect(existsSync(missingRoot)).toBe(false)

      const root = createRoot()
      const store = new RuntimeEventStore(root)

      expect(await store.listRunIds('session-1')).toEqual([])
      expect(existsSync(join(root, 'session-1'))).toBe(false)
    })

    test('returns sorted safe runIds from regular .jsonl files regardless of file contents', async () => {
      const root = createRoot()
      const sessionPath = join(root, 'session-1')
      const otherSessionPath = join(root, 'session-2')
      const maxLengthRunId = `z${'x'.repeat(127)}`
      mkdirSync(sessionPath, { recursive: true })
      mkdirSync(otherSessionPath, { recursive: true })

      writeFileSync(join(sessionPath, 'run-20.jsonl'), 'not-json', 'utf8')
      writeFileSync(join(sessionPath, 'run-3.jsonl'), '', 'utf8')
      writeFileSync(join(sessionPath, 'alpha.jsonl'), '{still:not-json}', 'utf8')
      writeFileSync(join(sessionPath, 'run_01.jsonl'), '[]', 'utf8')
      writeFileSync(join(sessionPath, `${maxLengthRunId}.jsonl`), 'max', 'utf8')
      writeFileSync(join(otherSessionPath, 'other-run.jsonl'), 'other', 'utf8')

      const store = new RuntimeEventStore(root)
      expect(await store.listRunIds('session-1')).toEqual([
        'alpha',
        'run-20',
        'run-3',
        'run_01',
        maxLengthRunId,
      ])
    })

    test('rejects invalid sessionId with invalid_path without escaping rootDir', async () => {
      const root = createRoot()
      const store = new RuntimeEventStore(root)
      const escapedSessionPath = resolve(root, '../escaped-session')

      expect(await rejectionOf(store.listRunIds('../escaped-session')))
        .toMatchObject({ code: 'invalid_path' })
      expect(await rejectionOf(store.listRunIds('CON')))
        .toMatchObject({ code: 'invalid_path' })
      expect(existsSync(escapedSessionPath)).toBe(false)
      expect(existsSync(join(root, 'CON'))).toBe(false)
    })

    test.skipIf(process.platform === 'win32')(
      'treats root and session symlinks as invalid_path and never enumerates outside content',
      async () => {
        const outsideRoot = createRoot()
        const outsideSession = join(outsideRoot, 'session-1')
        mkdirSync(outsideSession, { recursive: true })
        writeFileSync(join(outsideSession, 'outside-run.jsonl'), 'outside', 'utf8')

        const rootSymlinkPath = join(createRoot(), 'runtime-events-link')
        symlinkSync(outsideRoot, rootSymlinkPath)
        const rootSymlinkStore = new RuntimeEventStore(rootSymlinkPath)
        expect(await rejectionOf(rootSymlinkStore.listRunIds('session-1')))
          .toMatchObject({ code: 'invalid_path' })

        const root = createRoot()
        symlinkSync(outsideSession, join(root, 'session-1'))
        const sessionSymlinkStore = new RuntimeEventStore(root)
        expect(await rejectionOf(sessionSymlinkStore.listRunIds('session-1')))
          .toMatchObject({ code: 'invalid_path' })
      },
    )

    test('treats root and session plain files as invalid_path', async () => {
      const rootFilePath = join(createRoot(), 'runtime-events-file')
      writeFileSync(rootFilePath, 'not-a-directory', 'utf8')
      const rootFileStore = new RuntimeEventStore(rootFilePath)
      expect(await rejectionOf(rootFileStore.listRunIds('session-1')))
        .toMatchObject({ code: 'invalid_path' })

      const fileRoot = createRoot()
      writeFileSync(join(fileRoot, 'session-1'), 'not-a-directory', 'utf8')
      const sessionFileStore = new RuntimeEventStore(fileRoot)
      expect(await rejectionOf(sessionFileStore.listRunIds('session-1')))
        .toMatchObject({ code: 'invalid_path' })
    })

    test.each([
      ['a directory ending with .jsonl', (sessionPath: string) => {
        mkdirSync(join(sessionPath, 'run-1.jsonl'))
      }],
      ['an unknown extension', (sessionPath: string) => {
        writeFileSync(join(sessionPath, 'run-1.txt'), 'plain', 'utf8')
      }],
      ['a plain file without an extension', (sessionPath: string) => {
        writeFileSync(join(sessionPath, 'run-1'), 'plain', 'utf8')
      }],
      ['a leading-dot runId', (sessionPath: string) => {
        writeFileSync(join(sessionPath, '..evil.jsonl'), 'plain', 'utf8')
      }],
      ['a trailing-dot runId', (sessionPath: string) => {
        writeFileSync(join(sessionPath, 'run..jsonl'), 'plain', 'utf8')
      }],
      ['an overlong runId', (sessionPath: string) => {
        writeFileSync(join(sessionPath, `${'r'.repeat(129)}.jsonl`), 'plain', 'utf8')
      }],
    ] as const)('rejects %s inside a session as corrupt_log', async (_name, setup) => {
      const root = createRoot()
      const sessionPath = join(root, 'session-1')
      mkdirSync(sessionPath, { recursive: true })
      setup(sessionPath)

      const error = await rejectionOf(new RuntimeEventStore(root).listRunIds('session-1'))
      expect(error).toMatchObject({ code: 'corrupt_log' })
    })

    test.skipIf(process.platform === 'win32')(
      'rejects a symlinked .jsonl file inside a session as corrupt_log',
      async () => {
        const root = createRoot()
        const outside = createRoot()
        const sessionPath = join(root, 'session-1')
        mkdirSync(sessionPath, { recursive: true })
        writeFileSync(join(outside, 'run-1.jsonl'), 'outside', 'utf8')
        symlinkSync(join(outside, 'run-1.jsonl'), join(sessionPath, 'run-1.jsonl'))

        const error = await rejectionOf(new RuntimeEventStore(root).listRunIds('session-1'))
        expect(error).toMatchObject({ code: 'corrupt_log' })
      },
    )

    test.skipIf(process.platform === 'win32')(
      'rejects a Windows-reserved runId inside a session as corrupt_log',
      async () => {
        const root = createRoot()
        const sessionPath = join(root, 'session-1')
        mkdirSync(sessionPath, { recursive: true })
        writeFileSync(join(sessionPath, 'CON.jsonl'), 'plain', 'utf8')

        const error = await rejectionOf(new RuntimeEventStore(root).listRunIds('session-1'))
        expect(error).toMatchObject({ code: 'corrupt_log' })
      },
    )

    test('allows concurrent listRunIds with append and replay while converging on the final run log', async () => {
      const root = createRoot()
      const appendStore = new RuntimeEventStore(root)
      const replayStore = new RuntimeEventStore(root)
      const listStore = new RuntimeEventStore(root)
      const events = Array.from({ length: 6 }, (_, index) => runtimeEvent(index + 1))
      const allowedStates = [[], ['run-1']] as const

      expect(await listStore.listRunIds('session-1')).toEqual([])

      const appendTask = (async () => {
        for (const event of events) {
          await appendStore.append(event)
        }
      })()

      const listTask = (async () => {
        return Promise.all(Array.from({ length: events.length * 2 }, async () => {
          await Promise.resolve()
          const runIds = await listStore.listRunIds('session-1')
          expect(allowedStates.some(state => (
            state.length === runIds.length
            && state.every((runId, index) => runId === runIds[index])
          ))).toBe(true)
          return runIds
        }))
      })()

      const replayTask = (async () => {
        for (let index = 0; index < events.length * 2; index += 1) {
          const replayed = await replayStore.replay('session-1', 'run-1')
          expect(replayed.map(event => event.sequence)).toEqual(
            Array.from({ length: replayed.length }, (_, replayIndex) => replayIndex + 1),
          )
          await Promise.resolve()
        }
      })()

      await Promise.all([listTask, appendTask, replayTask])
      expect(await listStore.listRunIds('session-1')).toEqual(['run-1'])
      expect(await replayStore.replay('session-1', 'run-1')).toEqual(events)
      expect(readFileSync(appendStore.getRunFilePath('session-1', 'run-1'), 'utf8'))
        .toBe(`${events.map(event => JSON.stringify(event)).join('\n')}\n`)
    })
  })
})
