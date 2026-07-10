import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AgentRuntimeBinding, AgentRuntimeEvent } from '@proma/shared'
import {
  CODEX_READ_ONLY_CAPABILITY_SET_VERSION,
} from './codex-runtime-controller'
import { CODEX_COMPAT_PROJECTION_VERSION } from './codex-compat-projector'
import { createCodexRuntimeHost } from './codex-runtime-host'

let root = ''

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = ''
})

describe('Codex runtime host composition', () => {
  test('composes private runtime services without spawning or exposing a transport', async () => {
    const { binding, host } = createHost()

    expect(host.distribution).toBeNull()
    expect(host.controller.capabilities(binding)).toMatchObject({
      textStreaming: true,
      interrupt: true,
      commandExecution: false,
      fileChanges: false,
      approvals: false,
      mcp: false,
    })
    const snapshot = await host.setup.snapshot()
    expect(snapshot).toMatchObject({
      installed: false,
      installAvailable: false,
      loginStatus: 'unknown',
    })
    expect(snapshot).not.toHaveProperty('entrypointPath')
    expect(snapshot).not.toHaveProperty('transport')

    const firstDispose = host.dispose()
    expect(host.dispose()).toBe(firstDispose)
    await firstDispose
    await expect(host.controller.run({
      sessionId: 'session-1',
      channelId: 'codex-internal',
      userMessage: 'hello',
    }, () => undefined)).rejects.toThrow('disposed')
  })

  test('creates distribution only when a release catalog is configured', async () => {
    const { host } = createHost({
      PROMA_CODEX_RUNTIME_CATALOG_URL: 'https://example.test/catalog.json',
    })
    expect(host.distribution).not.toBeNull()
    expect((await host.setup.snapshot()).installAvailable).toBe(true)
    await host.dispose()
  })

  test('wires recovery to the host runtime event store', async () => {
    const { calls, host } = createHost()
    await host.eventStore.append(userEvent('session-1', 'run-1', 'hello'))

    const recovered = await host.recoverSession('session-1')

    expect(recovered.runIds).toEqual(['run-1'])
    expect(recovered.messages).toHaveLength(1)
    expect(recovered.messages[0]).toMatchObject({
      type: 'user',
      message: { content: [{ type: 'text', text: 'hello' }] },
      session_id: 'thread-run-1',
      _codexProjectionVersion: CODEX_COMPAT_PROJECTION_VERSION,
    })
    expect(calls).toEqual({ persistMessages: 0, emit: 0 })
    await host.dispose()
  })

  test('returns an empty recovery for a session without persisted runs', async () => {
    const { calls, host } = createHost()

    expect(await host.recoverSession('empty-session')).toEqual({
      messages: [],
      runIds: [],
    })
    await expect(host.recoverSession('')).rejects.toThrow('non-empty string')
    expect(calls).toEqual({ persistMessages: 0, emit: 0 })
    await host.dispose()
  })

  test('fails closed when any persisted run log is corrupt', async () => {
    const { calls, host } = createHost()
    const sessionId = 'session-corrupt'
    await host.eventStore.append(userEvent(sessionId, 'run-good', 'good'))
    writeRunLog(
      host,
      sessionId,
      'run-bad',
      `${JSON.stringify(userEvent(sessionId, 'run-bad', 'bad'))}\n{not-json}\n`,
    )

    const error = await rejectionOf(host.recoverSession(sessionId))

    expect(error).toMatchObject({
      name: 'RuntimeEventStoreError',
      code: 'corrupt_log',
      message: expect.stringContaining('line 2'),
    })
    expect(calls).toEqual({ persistMessages: 0, emit: 0 })
    await host.dispose()
  })

  test('fails closed when a listed run has no complete events', async () => {
    const { calls, host } = createHost()
    const sessionId = 'session-empty-run'
    await host.eventStore.append(userEvent(sessionId, 'run-good', 'good'))
    writeRunLog(host, sessionId, 'run-empty', '')

    const error = await rejectionOf(host.recoverSession(sessionId))

    expect(error).toMatchObject({
      message: expect.stringContaining('run run-empty has no complete events'),
    })
    expect(calls).toEqual({ persistMessages: 0, emit: 0 })
    await host.dispose()
  })
})

function createHost(env: Readonly<NodeJS.ProcessEnv> = {}) {
  root = mkdtempSync(path.join(tmpdir(), 'proma-codex-host-'))
  const binding = createBinding()
  const calls = { persistMessages: 0, emit: 0 }
  const host = createCodexRuntimeHost({
    configDir: root,
    env,
    clientInfo: { name: 'proma-test', title: 'Proma Test', version: '0.0.0' },
    bindingForSession: () => binding,
    persistProviderSessionBinding: (_sessionId, value) => value,
    resolveRunConfig: () => ({ cwd: path.join(root, 'workspace') }),
    persistMessages: () => {
      calls.persistMessages += 1
    },
    emit: () => {
      calls.emit += 1
    },
  })
  return { binding, calls, host }
}

function userEvent(sessionId: string, runId: string, text: string): AgentRuntimeEvent {
  const threadId = `thread-${runId}`
  return {
    schemaVersion: 1,
    eventId: `${runId}-event-1`,
    runId,
    sequence: 1,
    runtime: 'codex-app-server',
    sessionId,
    providerSessionId: threadId,
    type: 'user.message',
    timestamp: 1,
    payload: {
      method: 'proma/userMessage',
      params: { threadId, text },
    },
  }
}

function writeRunLog(
  host: ReturnType<typeof createCodexRuntimeHost>,
  sessionId: string,
  runId: string,
  contents: string,
): void {
  const filePath = host.eventStore.getRunFilePath(sessionId, runId)
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, contents, 'utf8')
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('Expected recovery to reject')
}

function createBinding(): AgentRuntimeBinding {
  return {
    schemaVersion: 1,
    kind: 'codex-app-server',
    profileId: 'profile-test',
    adapterVersion: '1',
    capabilitySetVersion: CODEX_READ_ONLY_CAPABILITY_SET_VERSION,
    boundAt: 1,
    binaryVersion: '0.139.0',
    protocolVersion: '0.139.0-stable',
  }
}
