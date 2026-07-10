import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AgentRuntimeBinding } from '@proma/shared'
import {
  CODEX_READ_ONLY_CAPABILITY_SET_VERSION,
} from './codex-runtime-controller'
import { createCodexRuntimeHost } from './codex-runtime-host'

let root = ''

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = ''
})

describe('Codex runtime host composition', () => {
  test('composes private runtime services without spawning or exposing a transport', async () => {
    root = mkdtempSync(path.join(tmpdir(), 'proma-codex-host-'))
    const binding = createBinding()
    const host = createCodexRuntimeHost({
      configDir: root,
      env: {},
      clientInfo: { name: 'proma-test', title: 'Proma Test', version: '0.0.0' },
      bindingForSession: () => binding,
      persistProviderSessionBinding: (_sessionId, value) => value,
      resolveRunConfig: () => ({ cwd: path.join(root, 'workspace') }),
      persistMessages: () => undefined,
      emit: () => undefined,
    })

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
    root = mkdtempSync(path.join(tmpdir(), 'proma-codex-host-catalog-'))
    const binding = createBinding()
    const host = createCodexRuntimeHost({
      configDir: root,
      env: { PROMA_CODEX_RUNTIME_CATALOG_URL: 'https://example.test/catalog.json' },
      clientInfo: { name: 'proma-test', title: 'Proma Test', version: '0.0.0' },
      bindingForSession: () => binding,
      persistProviderSessionBinding: (_sessionId, value) => value,
      resolveRunConfig: () => ({ cwd: path.join(root, 'workspace') }),
      persistMessages: () => undefined,
      emit: () => undefined,
    })
    expect(host.distribution).not.toBeNull()
    expect((await host.setup.snapshot()).installAvailable).toBe(true)
    await host.dispose()
  })
})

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
