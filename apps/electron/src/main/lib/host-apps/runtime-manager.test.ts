import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { HostAppManifest } from '@proma/shared'
import { HostAppRuntimeManager } from './runtime-manager'

let tempDir: string | null = null

afterEach(() => {
  if (!tempDir) return
  rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('HostAppRuntimeManager lifecycle', () => {
  test('Given managed process is stopped When child exits Then state remains stopped', async () => {
    const root = makeTempRoot()
    mkdirSync(path.join(root, 'vendor', 'openscience'), { recursive: true })
    writeFileSync(path.join(root, 'vendor', 'openscience', 'package.json'), '{"name":"openscience"}', 'utf-8')
    const manifest = createLongRunningManifest()
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [manifest],
    })

    const start = await manager.start('openscience')
    expect(start.ok).toBe(true)
    expect(start.app?.status).toBe('running')
    expect(start.app?.runtime?.logPath).toContain(path.join(root, '.state', 'logs', 'openscience'))

    const stop = await manager.stop('openscience')

    expect(stop.ok).toBe(true)
    expect(stop.app?.status).toBe('stopped')
    await sleep(50)
    const state = manager.get('openscience')
    expect(state?.status).toBe('stopped')
    expect(state?.lastError?.code).not.toBe('HOST_APP_PROCESS_EXITED')
  })
})

function makeTempRoot(): string {
  tempDir = mkdtempSync(path.join(tmpdir(), 'proma-host-app-runtime-'))
  return tempDir
}

function createLongRunningManifest(): HostAppManifest {
  return {
    schemaVersion: 'module-manifest-v0',
    id: 'openscience',
    name: 'OpenScience',
    kind: 'external-workspace',
    workspacePath: 'vendor/openscience',
    adapter: {
      type: 'openscience-cli',
      command: 'bun',
      args: ['-e', 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000)'],
    },
    ui: {
      mode: 'embedded-localhost',
      route: '/host-apps/openscience',
      title: 'OpenScience',
    },
    permissions: {
      filesystem: {
        read: ['vendor/openscience'],
        write: [],
      },
      network: {
        loopback: true,
        external: 'ask',
      },
      secrets: 'none',
      process: {
        spawn: 'host-only',
      },
      hostApi: {
        allowedMethods: ['hostApps.status'],
      },
    },
    lifecycle: {
      autostart: false,
      restartPolicy: 'manual',
      shutdown: 'host-managed',
    },
    installation: {
      source: 'bundled-source',
    },
    health: {
      type: 'none',
      timeoutMs: 1000,
    },
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
