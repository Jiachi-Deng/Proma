import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentRuntimeEvent,
  SDKMessage,
} from '@proma/shared'
import {
  PresentationRebuildCoordinator,
  type ClaudePresentationRebuildInput,
  type CodexPresentationRebuildInput,
  type PresentationSidecarStorePort,
} from './presentation-rebuild-coordinator'
import {
  PresentationSidecarStore,
  PresentationSidecarStoreError,
  type AgentPresentationSidecarSnapshot,
} from './presentation-sidecar-store'

const TIMESTAMP = 1_700_000_000_000
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function createStore(): PresentationSidecarStore {
  const root = mkdtempSync(join(tmpdir(), 'proma-presentation-rebuild-'))
  tempDirs.push(root)
  return new PresentationSidecarStore(root)
}

function claudeAssistant(text: string, uuid = 'assistant-event'): SDKMessage {
  return {
    type: 'assistant',
    message: { content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
    session_id: 'provider-session',
    uuid,
    _createdAt: TIMESTAMP + 1,
  } as unknown as SDKMessage
}

function sourceBytes(records: readonly unknown[]): Buffer[] {
  return records.map(record => Buffer.from(JSON.stringify(record), 'utf8'))
}

function claudeInput(
  sourceRecords: readonly SDKMessage[],
  sourceRecordBytes = sourceBytes(sourceRecords),
): ClaudePresentationRebuildInput {
  return {
    sourceKind: 'claude-sdk-message',
    sessionId: 'claude-session',
    fallbackTimestamp: TIMESTAMP,
    sourceRecords,
    sourceRecordBytes,
  }
}

function codexStarted(sequence: number): AgentRuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: `lifecycle-${sequence}`,
    runId: 'run-1',
    sequence,
    runtime: 'codex-app-server',
    sessionId: 'codex-session',
    type: 'run.started',
    timestamp: TIMESTAMP + sequence,
    payload: { status: 'started' },
  }
}

function codexUserMessage(sequence: number, text: string): AgentRuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: `event-${sequence}`,
    runId: 'run-1',
    sequence,
    runtime: 'codex-app-server',
    sessionId: 'codex-session',
    providerSessionId: 'thread-1',
    type: 'user.message',
    timestamp: TIMESTAMP + sequence,
    payload: {
      method: 'proma/userMessage',
      params: { threadId: 'thread-1', text },
    },
  }
}

function codexInput(
  sourceRecords: readonly AgentRuntimeEvent[],
  sourceRecordBytes = sourceBytes(sourceRecords),
): CodexPresentationRebuildInput {
  return {
    sourceKind: 'codex-runtime-event',
    sessionId: 'codex-session',
    sourceRecords,
    sourceRecordBytes,
  }
}

async function rejectionOf<TError extends Error = Error>(
  promise: Promise<unknown>,
): Promise<TError> {
  try {
    await promise
  } catch (error) {
    return error as TError
  }
  throw new Error('Expected promise to reject')
}

describe('PresentationRebuildCoordinator', () => {
  test('rebuilds Claude history once and reuses the exact persisted snapshot', async () => {
    const store = createStore()
    const coordinator = new PresentationRebuildCoordinator(store)
    const input = claudeInput([claudeAssistant('First answer')])

    const first = await coordinator.rebuild(input)

    expect(first.reused).toBe(false)
    expect(first.snapshot.header).toMatchObject({
      schemaVersion: 1,
      sourceKind: 'claude-sdk-message',
      sourceRecordCount: 1,
      projectionVersion: 1,
    })
    expect(first.snapshot.items).toMatchObject([{
      kind: 'message',
      durability: 'persistent',
      role: 'assistant',
      text: 'First answer',
      state: 'completed',
    }])
    expect(await store.read(input.sessionId)).toEqual(first.snapshot)
    const persistedBeforeReuse = readFileSync(store.getSessionFilePath(input.sessionId))

    const reused = await coordinator.rebuild(input)

    expect(reused).toEqual({ snapshot: first.snapshot, reused: true })
    expect(readFileSync(store.getSessionFilePath(input.sessionId)))
      .toEqual(persistedBeforeReuse)
  })

  test('rebuilds for changed source bytes and for changed records with matching bytes', async () => {
    const store = createStore()
    const coordinator = new PresentationRebuildCoordinator(store)
    const originalRecord = claudeAssistant('Original answer')
    const originalInput = claudeInput([originalRecord])
    const original = await coordinator.rebuild(originalInput)

    const changedBytes = [Buffer.concat([
      originalInput.sourceRecordBytes[0] as Buffer,
      Buffer.from('\n', 'utf8'),
    ])]
    const bytesChanged = await coordinator.rebuild(claudeInput([originalRecord], changedBytes))

    expect(bytesChanged.reused).toBe(false)
    expect(bytesChanged.snapshot.header.sourceFingerprint)
      .not.toBe(original.snapshot.header.sourceFingerprint)
    expect(bytesChanged.snapshot.items).toEqual(original.snapshot.items)

    const changedRecord = claudeAssistant('Changed answer')
    const recordChanged = await coordinator.rebuild(claudeInput([changedRecord], changedBytes))

    expect(recordChanged.reused).toBe(false)
    expect(recordChanged.snapshot.header).toEqual(bytesChanged.snapshot.header)
    expect(recordChanged.snapshot.items).toMatchObject([{
      kind: 'message',
      text: 'Changed answer',
    }])
    expect(recordChanged.snapshot.items).not.toEqual(bytesChanged.snapshot.items)
  })

  test('persists Codex history without transient projection updates', async () => {
    const store = createStore()
    const coordinator = new PresentationRebuildCoordinator(store)
    const events = [
      codexStarted(1),
      codexUserMessage(2, 'Inspect the repository'),
    ]

    const result = await coordinator.rebuild(codexInput(events))

    expect(result.reused).toBe(false)
    expect(result.snapshot.header).toMatchObject({
      sourceKind: 'codex-runtime-event',
      sourceRecordCount: 2,
    })
    expect(result.snapshot.items).toMatchObject([{
      kind: 'message',
      durability: 'persistent',
      role: 'user',
      text: 'Inspect the repository',
    }])
    expect(result.snapshot.items.every(item => item.durability === 'persistent')).toBe(true)
  })

  test('rebuilds a corrupt persisted sidecar with the real store', async () => {
    const store = createStore()
    const coordinator = new PresentationRebuildCoordinator(store)
    const input = claudeInput([claudeAssistant('Recover me')])
    const initial = await coordinator.rebuild(input)
    const filePath = store.getSessionFilePath(input.sessionId)
    writeFileSync(filePath, '{broken json}\n', 'utf8')
    chmodSync(filePath, 0o600)

    const rebuilt = await coordinator.rebuild(input)

    expect(rebuilt).toEqual({ snapshot: initial.snapshot, reused: false })
    expect(await store.read(input.sessionId)).toEqual(initial.snapshot)
  })

  test('rebuilds a matching-header sidecar truncated to its header', async () => {
    const store = createStore()
    const coordinator = new PresentationRebuildCoordinator(store)
    const input = claudeInput([claudeAssistant('Do not lose this item')])
    const initial = await coordinator.rebuild(input)
    const filePath = store.getSessionFilePath(input.sessionId)
    const headerLine = readFileSync(filePath, 'utf8').split('\n')[0]!
    writeFileSync(filePath, `${headerLine}\n`, 'utf8')
    chmodSync(filePath, 0o600)

    expect(await store.read(input.sessionId)).toEqual({
      header: initial.snapshot.header,
      items: [],
    })

    const rebuilt = await coordinator.rebuild(input)

    expect(rebuilt.reused).toBe(false)
    expect(rebuilt.snapshot).toEqual(initial.snapshot)
    expect(await store.read(input.sessionId)).toEqual(initial.snapshot)
  })

  test('propagates invalid_path instead of treating it as derived corruption', async () => {
    const invalidPath = new PresentationSidecarStoreError(
      'invalid_path',
      'Presentation sidecar path is unsafe',
    )
    let replaceCalls = 0
    const store: PresentationSidecarStorePort = {
      async read() {
        throw invalidPath
      },
      async replace() {
        replaceCalls += 1
      },
    }
    const coordinator = new PresentationRebuildCoordinator(store)

    const error = await rejectionOf(coordinator.rebuild(
      claudeInput([claudeAssistant('Never replace')]),
    ))

    expect(error).toBe(invalidPath)
    expect(replaceCalls).toBe(0)
  })

  test('fails closed on count mismatches, Proxy values, and accessors', async () => {
    let readCalls = 0
    let replaceCalls = 0
    const store: PresentationSidecarStorePort = {
      async read() {
        readCalls += 1
        return null
      },
      async replace() {
        replaceCalls += 1
      },
    }
    const coordinator = new PresentationRebuildCoordinator(store)
    const validInput = claudeInput([claudeAssistant('Validate input')])

    expect(await rejectionOf(coordinator.rebuild({
      ...validInput,
      sourceRecordBytes: [],
    }))).toMatchObject({
      name: 'TypeError',
      message: 'Presentation source records and bytes must have the same length',
    })

    let proxyTrapCalls = 0
    const hostileInput = new Proxy(validInput, {
      get() {
        proxyTrapCalls += 1
        throw new Error('input Proxy trap must not run')
      },
      getOwnPropertyDescriptor() {
        proxyTrapCalls += 1
        throw new Error('input Proxy trap must not run')
      },
      ownKeys() {
        proxyTrapCalls += 1
        throw new Error('input Proxy trap must not run')
      },
    })
    expect(await rejectionOf(coordinator.rebuild(hostileInput))).toMatchObject({
      name: 'TypeError',
      message: 'Presentation rebuild input is invalid',
    })
    expect(proxyTrapCalls).toBe(0)

    let getterCalls = 0
    const accessorInput = { ...validInput } as Record<string, unknown>
    Object.defineProperty(accessorInput, 'sourceRecords', {
      enumerable: true,
      get() {
        getterCalls += 1
        throw new Error('input getter must not run')
      },
    })
    expect(await rejectionOf(coordinator.rebuild(
      accessorInput as unknown as ClaudePresentationRebuildInput,
    ))).toMatchObject({
      name: 'TypeError',
      message: 'Presentation rebuild input is invalid',
    })
    expect(getterCalls).toBe(0)

    let storeProxyTrapCalls = 0
    const hostileStore = new Proxy(store, {
      get() {
        storeProxyTrapCalls += 1
        throw new Error('store Proxy trap must not run')
      },
    })
    expect(() => new PresentationRebuildCoordinator(hostileStore))
      .toThrow('Presentation rebuild store is invalid')
    expect(storeProxyTrapCalls).toBe(0)
    expect(readCalls).toBe(0)
    expect(replaceCalls).toBe(0)
  })

  test('throws when replace cannot be verified by the following read', async () => {
    let persisted: AgentPresentationSidecarSnapshot | null = null
    let readCalls = 0
    let replaceCalls = 0
    const store: PresentationSidecarStorePort = {
      async read() {
        readCalls += 1
        return persisted
      },
      async replace(_sessionId, header) {
        replaceCalls += 1
        persisted = { header, items: [] }
      },
    }
    const coordinator = new PresentationRebuildCoordinator(store)

    const error = await rejectionOf(coordinator.rebuild(
      claudeInput([claudeAssistant('Expected persisted item')]),
    ))

    expect(error).toMatchObject({
      message: 'Presentation sidecar verification failed after replacement',
    })
    expect(readCalls).toBe(2)
    expect(replaceCalls).toBe(1)
  })

  test('serializes concurrent rebuilds for the same session through read/replace/read', async () => {
    let persisted: AgentPresentationSidecarSnapshot | null = null
    let readCalls = 0
    let releaseFirstRead!: () => void
    let markFirstReadEntered!: () => void
    const firstReadGate = new Promise<void>((resolve) => {
      releaseFirstRead = resolve
    })
    const firstReadEntered = new Promise<void>((resolve) => {
      markFirstReadEntered = resolve
    })
    const calls: string[] = []
    const snapshotText = (snapshot: AgentPresentationSidecarSnapshot | null): string => {
      const item = snapshot?.items[0]
      return item?.kind === 'message' ? item.text : 'empty'
    }
    const store: PresentationSidecarStorePort = {
      async read() {
        readCalls += 1
        const observed = persisted
        calls.push(`read:${snapshotText(observed)}`)
        if (readCalls === 1) {
          markFirstReadEntered()
          await firstReadGate
        }
        return observed
      },
      async replace(_sessionId, header, items) {
        persisted = { header, items }
        calls.push(`replace:${snapshotText(persisted)}`)
      },
    }
    const coordinator = new PresentationRebuildCoordinator(store)
    const firstPromise = coordinator.rebuild(
      claudeInput([claudeAssistant('First concurrent answer')]),
    )
    await firstReadEntered

    const secondPromise = coordinator.rebuild(
      claudeInput([claudeAssistant('Second concurrent answer')]),
    )
    const secondReadCrossedGate = readCalls > 1
    releaseFirstRead()

    const [first, second] = await Promise.all([firstPromise, secondPromise])

    expect(secondReadCrossedGate).toBe(false)
    expect(first.reused).toBe(false)
    expect(second.reused).toBe(false)
    expect(calls).toEqual([
      'read:empty',
      'replace:First concurrent answer',
      'read:First concurrent answer',
      'read:First concurrent answer',
      'replace:Second concurrent answer',
      'read:Second concurrent answer',
    ])
    expect(snapshotText(persisted)).toBe('Second concurrent answer')
  })

  test('persists and reuses an empty source snapshot', async () => {
    const store = createStore()
    const coordinator = new PresentationRebuildCoordinator(store)
    const input = claudeInput([])

    const first = await coordinator.rebuild(input)
    const reused = await coordinator.rebuild(input)

    expect(first.reused).toBe(false)
    expect(first.snapshot).toMatchObject({
      header: {
        sourceKind: 'claude-sdk-message',
        sourceRecordCount: 0,
      },
      items: [],
    })
    expect(reused).toEqual({ snapshot: first.snapshot, reused: true })
    expect(readFileSync(store.getSessionFilePath(input.sessionId), 'utf8').split('\n'))
      .toHaveLength(2)
  })
})
