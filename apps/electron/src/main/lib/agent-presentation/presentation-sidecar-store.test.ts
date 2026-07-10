import { afterEach, describe, expect, test } from 'bun:test'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, parse, resolve } from 'node:path'
import {
  AGENT_PRESENTATION_PROJECTION_VERSION,
  AGENT_PRESENTATION_SCHEMA_VERSION,
  type AgentPresentationItem,
  type AgentPresentationMessageItem,
  type AgentPresentationToolItem,
} from '@proma/shared'
import {
  DEFAULT_PRESENTATION_SIDECAR_MAX_SNAPSHOT_BYTES,
  PRESENTATION_SIDECAR_FILE_NAME,
  PresentationSidecarStore,
  type AgentPresentationSidecarHeader,
  type PresentationSidecarStoreError,
} from './presentation-sidecar-store'

const tempDirs: string[] = []
const fingerprintA = 'a'.repeat(64)
const fingerprintB = 'b'.repeat(64)

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function createRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'proma-presentation-sidecar-'))
  tempDirs.push(root)
  return root
}

function header(
  overrides: Partial<AgentPresentationSidecarHeader> = {},
): AgentPresentationSidecarHeader {
  return {
    schemaVersion: AGENT_PRESENTATION_SCHEMA_VERSION,
    sourceKind: 'codex-runtime-event',
    sourceFingerprint: fingerprintA,
    sourceRecordCount: 3,
    projectionVersion: AGENT_PRESENTATION_PROJECTION_VERSION,
    ...overrides,
  }
}

function message(
  overrides: Partial<AgentPresentationMessageItem> = {},
): AgentPresentationMessageItem {
  return {
    schemaVersion: AGENT_PRESENTATION_SCHEMA_VERSION,
    projectionVersion: AGENT_PRESENTATION_PROJECTION_VERSION,
    id: 'message-1',
    kind: 'message',
    durability: 'persistent',
    timestamp: 1_700_000_000_000,
    source: {
      runtime: 'codex-app-server',
      sessionId: 'session-1',
      runId: 'run-1',
      eventId: 'event-1',
      sequence: 1,
    },
    role: 'assistant',
    text: 'Done',
    state: 'completed',
    ...overrides,
  }
}

function tool(): AgentPresentationToolItem {
  return {
    schemaVersion: AGENT_PRESENTATION_SCHEMA_VERSION,
    projectionVersion: AGENT_PRESENTATION_PROJECTION_VERSION,
    id: 'tool-1',
    kind: 'tool',
    durability: 'persistent',
    timestamp: 1_700_000_000_001,
    source: {
      runtime: 'codex-app-server',
      sessionId: 'session-1',
      runId: 'run-1',
      eventId: 'event-2',
      sequence: 2,
    },
    callId: 'call-1',
    category: 'command',
    name: 'shell',
    state: 'completed',
    input: { z: true, a: ['first', 2] },
    output: { ok: true },
  }
}

async function rejectionOf<TError extends Error = PresentationSidecarStoreError>(
  promise: Promise<unknown>,
): Promise<TError> {
  try {
    await promise
  } catch (error) {
    return error as TError
  }
  throw new Error('Expected promise to reject')
}

function writeRawSnapshot(
  store: PresentationSidecarStore,
  sessionId: string,
  contents: string | Buffer,
): string {
  const filePath = store.getSessionFilePath(sessionId)
  mkdirSync(dirname(filePath), { recursive: true })
  chmodSync(store.rootDir, 0o700)
  chmodSync(dirname(filePath), 0o700)
  writeFileSync(filePath, contents)
  chmodSync(filePath, 0o600)
  return filePath
}

describe('PresentationSidecarStore', () => {
  test('roundtrips one closed header followed by validated presentation items', async () => {
    const root = createRoot()
    const store = new PresentationSidecarStore(root)
    const snapshotHeader = header()
    const items = [message(), tool()] as const

    await store.replace('session-1', snapshotHeader, items)

    const filePath = store.getSessionFilePath('session-1')
    expect(filePath).toBe(join(root, 'session-1', PRESENTATION_SIDECAR_FILE_NAME))
    const persisted = readFileSync(filePath, 'utf8')
    expect(persisted.endsWith('\n')).toBe(true)
    expect(persisted.split('\n')).toHaveLength(4)
    expect(persisted.split('\n')[0]).toBe(JSON.stringify(snapshotHeader))
    expect(await store.read('session-1')).toEqual({
      header: snapshotHeader,
      items,
    })
  })

  test('returns null for missing storage without creating it', async () => {
    const root = join(createRoot(), 'missing-sidecars')
    const store = new PresentationSidecarStore(root)

    expect(await store.read('session-1')).toBeNull()
    expect(existsSync(root)).toBe(false)
  })

  test('writes byte-identical snapshots on repeated replace', async () => {
    const store = new PresentationSidecarStore(createRoot())
    const items = [message(), tool()] as const

    await store.replace('session-1', header(), items)
    const filePath = store.getSessionFilePath('session-1')
    const first = readFileSync(filePath)

    await store.replace('session-1', header(), items)
    expect(readFileSync(filePath)).toEqual(first)
  })

  test.each([
    ['an unterminated final line', (valid: Buffer) => valid.subarray(0, valid.byteLength - 1)],
    ['corrupt JSON', (valid: Buffer) => {
      const [headerLine] = valid.toString('utf8').split('\n')
      return Buffer.from(`${headerLine}\n{broken}\n`, 'utf8')
    }],
    ['mixed item projection versions', (valid: Buffer) => {
      const [headerLine, itemLine] = valid.toString('utf8').split('\n')
      const item = { ...JSON.parse(itemLine!), projectionVersion: 2 }
      return Buffer.from(`${headerLine}\n${JSON.stringify(item)}\n`, 'utf8')
    }],
    ['an unknown header field', (valid: Buffer) => {
      const [headerLine, itemLine] = valid.toString('utf8').split('\n')
      const checkpoint = { ...JSON.parse(headerLine!), futureField: true }
      return Buffer.from(`${JSON.stringify(checkpoint)}\n${itemLine}\n`, 'utf8')
    }],
    ['an unknown item field', (valid: Buffer) => {
      const [headerLine, itemLine] = valid.toString('utf8').split('\n')
      const item = { ...JSON.parse(itemLine!), providerPayload: {} }
      return Buffer.from(`${headerLine}\n${JSON.stringify(item)}\n`, 'utf8')
    }],
    ['invalid UTF-8', (valid: Buffer) => {
      const [headerLine] = valid.toString('utf8').split('\n')
      return Buffer.concat([
        Buffer.from(`${headerLine}\n`, 'utf8'),
        Buffer.from([0xc3, 0x28, 0x0a]),
      ])
    }],
  ] as const)('fails closed on %s and leaves the bytes untouched', async (_name, corrupt) => {
    const store = new PresentationSidecarStore(createRoot())
    await store.replace('session-1', header(), [message()])
    const filePath = store.getSessionFilePath('session-1')
    const corrupted = corrupt(readFileSync(filePath))
    writeFileSync(filePath, corrupted)

    expect(await rejectionOf(store.read('session-1')))
      .toMatchObject({ code: 'corrupt_snapshot' })
    expect(readFileSync(filePath).toString('hex')).toBe(corrupted.toString('hex'))
  })

  test('rejects oversized lines on replace and read without rewriting them', async () => {
    const root = createRoot()
    const store = new PresentationSidecarStore({ rootDir: root, maxLineBytes: 256 })
    const oversizedItem = message({ text: 'x'.repeat(1_024) })
    const filePath = store.getSessionFilePath('session-1')

    expect(await rejectionOf(store.replace('session-1', header(), [oversizedItem])))
      .toMatchObject({ code: 'line_too_large' })
    expect(existsSync(filePath)).toBe(false)

    const oversizedBytes = Buffer.from(
      `${JSON.stringify(header())}\n${JSON.stringify(oversizedItem)}\n`,
      'utf8',
    )
    writeRawSnapshot(store, 'session-1', oversizedBytes)
    expect(await rejectionOf(store.read('session-1')))
      .toMatchObject({ code: 'line_too_large' })
    expect(readFileSync(filePath)).toEqual(oversizedBytes)
  })

  test('defaults and strictly validates the total snapshot byte budget', () => {
    const root = createRoot()
    expect(new PresentationSidecarStore(root).maxSnapshotBytes)
      .toBe(DEFAULT_PRESENTATION_SIDECAR_MAX_SNAPSHOT_BYTES)
    expect(new PresentationSidecarStore({ rootDir: root, maxSnapshotBytes: 1_024 }).maxSnapshotBytes)
      .toBe(1_024)

    for (const value of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      '64 MiB',
      undefined,
    ]) {
      expect(() => new PresentationSidecarStore({
        rootDir: root,
        maxSnapshotBytes: value as unknown as number,
      })).toThrow('maxSnapshotBytes must be a positive safe integer')
    }
  })

  test('rejects oversized total snapshots and preserves the previous bytes', async () => {
    const root = createRoot()
    const initialStore = new PresentationSidecarStore(root)
    await initialStore.replace('session-1', header(), [message()])
    const filePath = initialStore.getSessionFilePath('session-1')
    const previousBytes = readFileSync(filePath)
    const constrainedStore = new PresentationSidecarStore({
      rootDir: root,
      maxSnapshotBytes: previousBytes.byteLength + 32,
    })

    expect(await rejectionOf(constrainedStore.replace(
      'session-1',
      header(),
      [message({ text: 'x'.repeat(1_024) })],
    ))).toMatchObject({ code: 'snapshot_too_large' })
    expect(readFileSync(filePath).toString('hex')).toBe(previousBytes.toString('hex'))
    expect(readdirSync(dirname(filePath))).toEqual([PRESENTATION_SIDECAR_FILE_NAME])
  })

  test('rejects an oversized persisted snapshot before parsing and leaves it untouched', async () => {
    const root = createRoot()
    const bytes = Buffer.from('x'.repeat(1_025), 'utf8')
    const store = new PresentationSidecarStore({ rootDir: root, maxSnapshotBytes: 1_024 })
    const filePath = writeRawSnapshot(store, 'session-1', bytes)

    expect(await rejectionOf(store.read('session-1')))
      .toMatchObject({ code: 'snapshot_too_large' })
    expect(readFileSync(filePath).toString('hex')).toBe(bytes.toString('hex'))
  })

  test('bounds shared-string canonical input before JSON.stringify', async () => {
    const shared = 'x'.repeat(2 * 1024 * 1024)
    const repeated = Array<string>(50_000).fill(shared)
    const oversizedTool = { ...tool(), input: repeated }

    const lineStore = new PresentationSidecarStore(createRoot())
    expect(await rejectionOf(lineStore.replace('session-1', header(), [oversizedTool])))
      .toMatchObject({ code: 'line_too_large' })

    const snapshotStore = new PresentationSidecarStore({
      rootDir: createRoot(),
      maxLineBytes: 64 * 1024 * 1024,
      maxSnapshotBytes: 4 * 1024 * 1024,
    })
    expect(await rejectionOf(snapshotStore.replace('session-1', header(), [oversizedTool])))
      .toMatchObject({ code: 'snapshot_too_large' })
  })

  test.each([
    ['growth', (filePath: string) => appendFileSync(filePath, Buffer.alloc(64)), 'snapshot_too_large'],
    ['shrink', (filePath: string) => truncateSync(filePath, 16), 'corrupt_snapshot'],
  ] as const)('bounded reads fail closed on same-inode %s', async (_name, mutate, errorCode) => {
    const root = createRoot()
    const writer = new PresentationSidecarStore(root)
    await writer.replace('session-1', header(), [message()])
    const filePath = writer.getSessionFilePath('session-1')
    const initialSize = statSync(filePath).size
    const reader = new PresentationSidecarStore({
      rootDir: root,
      maxSnapshotBytes: initialSize + 16,
      faultHooks: {
        afterReadMetadata() {
          mutate(filePath)
        },
      },
    })

    expect(await rejectionOf(reader.read('session-1'))).toMatchObject({ code: errorCode })
  })

  test('rejects accessor and Proxy inputs without invoking provider code', async () => {
    const root = createRoot()
    const store = new PresentationSidecarStore(root)
    let getterCalls = 0
    let proxyTrapCalls = 0

    const accessorItem = { ...message() }
    Object.defineProperty(accessorItem, 'text', {
      enumerable: true,
      get() {
        getterCalls += 1
        return 'secret'
      },
    })
    expect(await rejectionOf(store.replace(
      'session-1',
      header(),
      [accessorItem as AgentPresentationItem],
    ))).toMatchObject({ code: 'invalid_item' })

    const proxyItem = new Proxy(message(), {
      get() {
        proxyTrapCalls += 1
        throw new Error('must not run')
      },
      getOwnPropertyDescriptor() {
        proxyTrapCalls += 1
        throw new Error('must not run')
      },
      ownKeys() {
        proxyTrapCalls += 1
        throw new Error('must not run')
      },
    })
    expect(await rejectionOf(store.replace('session-1', header(), [proxyItem])))
      .toMatchObject({ code: 'invalid_item' })

    const accessorHeader = { ...header() }
    Object.defineProperty(accessorHeader, 'sourceFingerprint', {
      enumerable: true,
      get() {
        getterCalls += 1
        return fingerprintA
      },
    })
    expect(await rejectionOf(store.replace(
      'session-1',
      accessorHeader as AgentPresentationSidecarHeader,
      [message()],
    ))).toMatchObject({ code: 'invalid_header' })

    expect(getterCalls).toBe(0)
    expect(proxyTrapCalls).toBe(0)
    expect(existsSync(join(root, 'session-1'))).toBe(false)
  })

  test('rejects unsafe session path segments without escaping rootDir', async () => {
    const root = createRoot()
    const store = new PresentationSidecarStore(root)
    const outsidePath = resolve(root, '../escaped-session/presentation.jsonl')

    for (const sessionId of [
      '../escaped-session',
      'nested/session',
      'nested\\session',
      '.hidden',
      'CON',
      'session.',
      `s${'x'.repeat(128)}`,
    ]) {
      expect(() => store.getSessionFilePath(sessionId)).toThrow('safe path segment')
      expect(await rejectionOf(store.read(sessionId))).toMatchObject({ code: 'invalid_path' })
      expect(await rejectionOf(store.replace(sessionId, header(), [message()])))
        .toMatchObject({ code: 'invalid_path' })
    }

    expect(existsSync(outsidePath)).toBe(false)
  })

  test.skipIf(process.platform === 'win32')(
    'rejects root, session, and target file symlinks without following them',
    async () => {
      const outside = createRoot()
      const rootLink = join(createRoot(), 'root-link')
      symlinkSync(outside, rootLink)
      const rootLinkStore = new PresentationSidecarStore(rootLink)
      expect(await rejectionOf(rootLinkStore.read('session-1')))
        .toMatchObject({ code: 'invalid_path' })
      expect(await rejectionOf(rootLinkStore.replace('session-1', header(), [message()])))
        .toMatchObject({ code: 'invalid_path' })
      expect(existsSync(join(outside, 'session-1'))).toBe(false)

      const sessionRoot = createRoot()
      symlinkSync(outside, join(sessionRoot, 'session-1'))
      const sessionLinkStore = new PresentationSidecarStore(sessionRoot)
      expect(await rejectionOf(sessionLinkStore.read('session-1')))
        .toMatchObject({ code: 'invalid_path' })
      expect(await rejectionOf(sessionLinkStore.replace('session-1', header(), [message()])))
        .toMatchObject({ code: 'invalid_path' })

      const fileRoot = createRoot()
      const sessionPath = join(fileRoot, 'session-1')
      const outsideFile = join(outside, 'outside.jsonl')
      mkdirSync(sessionPath)
      chmodSync(sessionPath, 0o700)
      writeFileSync(outsideFile, 'outside', 'utf8')
      symlinkSync(outsideFile, join(sessionPath, PRESENTATION_SIDECAR_FILE_NAME))
      const fileLinkStore = new PresentationSidecarStore(fileRoot)
      expect(await rejectionOf(fileLinkStore.read('session-1')))
        .toMatchObject({ code: 'invalid_path' })
      expect(await rejectionOf(fileLinkStore.replace('session-1', header(), [message()])))
        .toMatchObject({ code: 'invalid_path' })
      expect(readFileSync(outsideFile, 'utf8')).toBe('outside')
    },
  )

  test('rejects non-directory roots/sessions and non-regular target files', async () => {
    const rootFile = join(createRoot(), 'root-file')
    writeFileSync(rootFile, 'plain', 'utf8')
    const rootFileStore = new PresentationSidecarStore(rootFile)
    expect(await rejectionOf(rootFileStore.read('session-1')))
      .toMatchObject({ code: 'invalid_path' })

    const sessionRoot = createRoot()
    writeFileSync(join(sessionRoot, 'session-1'), 'plain', 'utf8')
    const sessionFileStore = new PresentationSidecarStore(sessionRoot)
    expect(await rejectionOf(sessionFileStore.replace('session-1', header(), [message()])))
      .toMatchObject({ code: 'invalid_path' })

    const targetRoot = createRoot()
    mkdirSync(join(targetRoot, 'session-1', PRESENTATION_SIDECAR_FILE_NAME), {
      recursive: true,
    })
    chmodSync(join(targetRoot, 'session-1'), 0o700)
    const targetDirectoryStore = new PresentationSidecarStore(targetRoot)
    expect(await rejectionOf(targetDirectoryStore.read('session-1')))
      .toMatchObject({ code: 'invalid_path' })
    expect(await rejectionOf(targetDirectoryStore.replace('session-1', header(), [message()])))
      .toMatchObject({ code: 'invalid_path' })
  })

  test('enforces private root, session, and snapshot modes', async () => {
    const root = createRoot()
    chmodSync(root, 0o755)
    const store = new PresentationSidecarStore(root)

    await store.replace('session-1', header(), [message()])

    const filePath = store.getSessionFilePath('session-1')
    expect(statSync(root).mode & 0o777).toBe(0o700)
    expect(statSync(dirname(filePath)).mode & 0o777).toBe(0o700)
    expect(statSync(filePath).mode & 0o777).toBe(0o600)
  })

  test('rejects a filesystem root before any chmod is possible', () => {
    const filesystemRoot = parse(resolve(createRoot())).root
    const modeBefore = statSync(filesystemRoot).mode

    expect(() => new PresentationSidecarStore(filesystemRoot))
      .toThrow('must not be a filesystem root')
    expect(statSync(filesystemRoot).mode).toBe(modeBefore)
  })

  test.skipIf(process.platform === 'win32')(
    'fails closed on over-permissive persisted paths and replace converges them',
    async () => {
      const root = createRoot()
      const store = new PresentationSidecarStore(root)
      await store.replace('session-1', header(), [message()])
      const filePath = store.getSessionFilePath('session-1')
      const sessionPath = dirname(filePath)

      chmodSync(filePath, 0o644)
      expect(await rejectionOf(store.read('session-1')))
        .toMatchObject({ code: 'invalid_path' })

      chmodSync(filePath, 0o600)
      chmodSync(sessionPath, 0o755)
      expect(await rejectionOf(store.read('session-1')))
        .toMatchObject({ code: 'invalid_path' })

      chmodSync(sessionPath, 0o700)
      chmodSync(root, 0o755)
      expect(await rejectionOf(store.read('session-1')))
        .toMatchObject({ code: 'invalid_path' })

      await store.replace('session-1', header(), [message()])
      expect(statSync(root).mode & 0o777).toBe(0o700)
      expect(statSync(sessionPath).mode & 0o777).toBe(0o700)
      expect(statSync(filePath).mode & 0o777).toBe(0o600)
      expect(await store.read('session-1')).not.toBeNull()
    },
  )

  test('keeps the previous snapshot readable and removes the temp file on failure before rename', async () => {
    const root = createRoot()
    const initialStore = new PresentationSidecarStore(root)
    const initialHeader = header()
    const initialItems = [message()] as const
    await initialStore.replace('session-1', initialHeader, initialItems)
    const filePath = initialStore.getSessionFilePath('session-1')
    const previousBytes = readFileSync(filePath)
    const injectedFailure = new Error('crash before rename')

    const failingStore = new PresentationSidecarStore({
      rootDir: root,
      faultHooks: {
        beforeRename() {
          throw injectedFailure
        },
      },
    })
    const error = await rejectionOf<Error>(failingStore.replace(
      'session-1',
      header({ sourceFingerprint: fingerprintB, sourceRecordCount: 4 }),
      [message({ text: 'replacement' })],
    ))

    expect(error).toBe(injectedFailure)
    expect(readFileSync(filePath)).toEqual(previousBytes)
    expect(readdirSync(dirname(filePath))).toEqual([PRESENTATION_SIDECAR_FILE_NAME])
    expect(await initialStore.read('session-1')).toEqual({
      header: initialHeader,
      items: initialItems,
    })
  })
})
