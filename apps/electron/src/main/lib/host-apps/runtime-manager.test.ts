import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  test('Given OpenDesign runtime path prefix When starting Then preflight and process spawn share it', async () => {
    const root = makeTempRoot()
    const fakeBinDir = path.join(root, 'fake-runtime', 'bin')
    const markerPath = path.join(root, 'corepack-path.txt')
    mkdirSync(path.join(root, 'vendor', 'open-design'), { recursive: true })
    mkdirSync(fakeBinDir, { recursive: true })
    writeFileSync(path.join(root, 'vendor', 'open-design', 'package.json'), '{"name":"open-design"}', 'utf-8')
    writeExecutable(path.join(fakeBinDir, 'node'), '#!/bin/sh\necho v24.11.1\n')
    writeExecutable(
      path.join(fakeBinDir, 'corepack'),
      [
        '#!/bin/sh',
        `printf '%s\\n' "$PATH" > ${shellQuote(markerPath)}`,
        "trap 'exit 0' TERM INT",
        'while true; do /bin/sleep 1; done',
      ].join('\n'),
    )

    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [createOpenDesignRuntimeManifest()],
      runtimePathPrefixes: {
        'open-design': [fakeBinDir],
      },
    })

    const start = await manager.start('open-design')
    expect(start.ok).toBe(true)
    await waitForFile(markerPath)
    expect(readFileSync(markerPath, 'utf-8').trim().split(path.delimiter)[0]).toBe(fakeBinDir)

    const stop = await manager.stop('open-design')
    expect(stop.ok).toBe(true)
  })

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

function writeExecutable(filePath: string, content: string): void {
  writeFileSync(filePath, `${content}\n`, 'utf-8')
  chmodSync(filePath, 0o755)
}

async function waitForFile(filePath: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return
    await sleep(25)
  }
  throw new Error(`Timed out waiting for ${filePath}`)
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function createOpenDesignRuntimeManifest(): HostAppManifest {
  return {
    schemaVersion: 'module-manifest-v0',
    id: 'open-design',
    name: 'OpenDesign',
    kind: 'external-workspace',
    workspacePath: 'vendor/open-design',
    adapter: {
      type: 'open-design-sidecars',
      command: 'corepack',
      args: ['pnpm', 'tools-dev', 'run', 'web'],
    },
    ui: {
      mode: 'embedded-localhost',
      route: '/host-apps/open-design',
      title: 'OpenDesign',
    },
    permissions: {
      filesystem: {
        read: ['vendor/open-design'],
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
    requirements: {
      runtimes: [
        {
          name: 'Node.js',
          command: 'node',
          versionArgs: ['--version'],
          minVersion: '24.0.0',
          maxVersionExclusive: '25.0.0',
        },
      ],
    },
    health: {
      type: 'none',
      timeoutMs: 1000,
    },
  }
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
