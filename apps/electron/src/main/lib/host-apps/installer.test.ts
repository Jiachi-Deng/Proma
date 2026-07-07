import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'
import JSZip from 'jszip'
import type { HostAppManifest } from '@proma/shared'
import { HostAppRuntimeManager } from './runtime-manager'
import { installHostAppPackage } from './installer'

let tempDir: string | null = null

afterEach(() => {
  if (!tempDir) return
  rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('host app installer', () => {
  test('Given downloadable zip When install package Then workspace path becomes available on disk', async () => {
    const root = makeTempRoot()
    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"open-design"}',
      'open-design/src/index.ts': 'export {}',
    })
    const manifest = createManifest(pathToFileURL(archivePath).toString(), {
      sha256: sha256File(archivePath),
      sizeBytes: readFileSync(archivePath).byteLength,
      expectedRootMarkers: ['package.json'],
    })

    const result = await installHostAppPackage({
      manifest,
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
    })

    expect(result.installedPath).toBe(path.join(root, 'vendor', 'open-design'))
    expect(existsSync(path.join(root, 'vendor', 'open-design', 'package.json'))).toBe(true)
    expect(readFileSync(path.join(root, 'vendor', 'open-design', 'package.json'), 'utf-8')).toContain('open-design')
  })

  test('Given zip entry escapes target When install package Then rejects the archive', async () => {
    const root = makeTempRoot()
    const archivePath = await createUnsafeZip(root)
    const manifest = createManifest(pathToFileURL(archivePath).toString())

    await expect(installHostAppPackage({
      manifest,
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
    })).rejects.toThrow('非法路径')

    expect(existsSync(path.join(root, 'evil.txt'))).toBe(false)
  })

  test('Given runtime manager with missing downloadable module When install succeeds Then state refreshes to available', async () => {
    const root = makeTempRoot()
    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"open-design"}',
    })
    const manifest = createManifest(pathToFileURL(archivePath).toString())
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [manifest],
    })

    expect(manager.list()[0]?.installation?.state).toBe('not-installed')

    const result = await manager.install('open-design')

    expect(result.ok).toBe(true)
    expect(result.app?.status).toBe('stopped')
    expect(result.app?.installation?.state).toBe('available')
    expect(manager.list()[0]?.installation?.state).toBe('available')
  })

  test('Given required root marker is missing When install package Then rejects the archive', async () => {
    const root = makeTempRoot()
    const archivePath = createZip(root, {
      'open-design/README.md': 'missing package',
    })
    const manifest = createManifest(pathToFileURL(archivePath).toString(), {
      expectedRootMarkers: ['package.json'],
    })

    await expect(installHostAppPackage({
      manifest,
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
    })).rejects.toThrow('缺少必要文件')
  })
})

function makeTempRoot(): string {
  tempDir = mkdtempSync(path.join(tmpdir(), 'proma-host-app-installer-'))
  return tempDir
}

function createZip(root: string, entries: Record<string, string>): string {
  const zip = new AdmZip()
  for (const [entryName, content] of Object.entries(entries)) {
    zip.addFile(entryName, Buffer.from(content, 'utf-8'))
  }
  const archivePath = path.join(root, 'module.zip')
  zip.writeZip(archivePath)
  return archivePath
}

async function createUnsafeZip(root: string): Promise<string> {
  const zip = new JSZip()
  zip.file('../evil.txt', 'bad')
  const archivePath = path.join(root, 'unsafe.zip')
  const buffer = await zip.generateAsync({ type: 'nodebuffer' })
  await Bun.write(archivePath, buffer)
  return archivePath
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function createManifest(
  downloadUrl: string,
  installationOverrides: Partial<NonNullable<HostAppManifest['installation']>> = {},
): HostAppManifest {
  return {
    schemaVersion: 'module-manifest-v0',
    id: 'open-design',
    name: 'OpenDesign',
    kind: 'external-workspace',
    workspacePath: 'vendor/open-design',
    adapter: {
      type: 'open-design-sidecars',
      packageManager: 'pnpm',
      command: 'pnpm',
      args: ['dev'],
    },
    ui: {
      mode: 'embedded-localhost',
      route: '/host-apps/open-design',
      title: 'OpenDesign',
    },
    permissions: {
      filesystem: { read: ['workspace'], write: ['workspace'] },
      network: { loopback: true, external: 'ask' },
      secrets: 'host-only',
      process: { spawn: 'host-only' },
      hostApi: { allowedMethods: [] },
    },
    lifecycle: {
      autostart: false,
      restartPolicy: 'manual',
      shutdown: 'host-managed',
    },
    installation: {
      source: 'downloadable',
      downloadUrl,
      archiveType: 'zip',
      ...installationOverrides,
    },
  }
}
