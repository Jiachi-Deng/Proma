import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'
import type { HostAppManifest, HostAppModuleCatalog } from '@proma/shared'
import { HostAppRuntimeManager } from './runtime-manager'
import { listHostApps } from './registry'
import { loadHostAppModuleCatalog } from './catalog'

let tempDir: string | null = null

afterEach(() => {
  if (!tempDir) return
  rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('host app module catalog', () => {
  test('Given catalog JSON file When load catalog Then parses package metadata', () => {
    const root = makeTempRoot()
    const catalogPath = path.join(root, 'host-app-catalog.json')
    const catalog = createCatalog('file:///tmp/open-design.zip')
    writeFileSync(catalogPath, JSON.stringify(catalog), 'utf-8')

    const loaded = loadHostAppModuleCatalog(catalogPath)

    expect(loaded?.schemaVersion).toBe('host-app-module-catalog-v0')
    expect(loaded?.packages[0]?.id).toBe('open-design')
    expect(loaded?.packages[0]?.installation.downloadUrl).toBe('file:///tmp/open-design.zip')
  })

  test('Given catalog expected sha256 When hash matches Then loads catalog', () => {
    const root = makeTempRoot()
    const catalogPath = path.join(root, 'host-app-catalog.json')
    const catalogContent = JSON.stringify(createCatalog('file:///tmp/open-design.zip'))
    writeFileSync(catalogPath, catalogContent, 'utf-8')
    const expectedSha256 = createHash('sha256').update(catalogContent).digest('hex')

    const loaded = loadHostAppModuleCatalog(catalogPath, { expectedSha256: `sha256:${expectedSha256}` })

    expect(loaded?.packages[0]?.id).toBe('open-design')
  })

  test('Given catalog expected sha256 When hash mismatches Then rejects catalog', () => {
    const root = makeTempRoot()
    const catalogPath = path.join(root, 'host-app-catalog.json')
    writeFileSync(catalogPath, JSON.stringify(createCatalog('file:///tmp/open-design.zip')), 'utf-8')

    const loaded = loadHostAppModuleCatalog(catalogPath, {
      expectedSha256: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    })

    expect(loaded).toBeNull()
  })

  test('Given catalog package metadata When listing host apps Then manifest installation is overlaid', () => {
    const root = makeTempRoot()
    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"open-design"}',
    })
    const downloadUrl = pathToFileURL(archivePath).toString()
    const catalog = createCatalog(downloadUrl, {
      sha256: sha256File(archivePath),
      sizeBytes: readFileSync(archivePath).byteLength,
    })

    const [app] = listHostApps({
      simulatorRoot: root,
      allowedWorkspaceRoots: ['vendor'],
      manifests: [createBaseManifest()],
      moduleCatalog: catalog,
    })

    expect(app?.installation?.state).toBe('not-installed')
    expect(app?.installation?.source).toBe('downloadable')
    expect(app?.manifest?.installation?.downloadUrl).toBe(downloadUrl)
    expect(app?.manifest?.installation?.sha256).toBe(sha256File(archivePath))
  })

  test('Given runtime manager with catalog package metadata When install Then uses catalog download URL', async () => {
    const root = makeTempRoot()
    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"open-design"}',
    })
    const catalog = createCatalog(pathToFileURL(archivePath).toString(), {
      expectedRootMarkers: ['package.json'],
    })
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [createBaseManifest()],
      moduleCatalog: catalog,
    })

    expect(manager.list()[0]?.installation?.state).toBe('not-installed')

    const result = await manager.install('open-design')

    expect(result.ok).toBe(true)
    expect(result.app?.installation?.state).toBe('available')
    expect(existsSync(path.join(root, 'vendor', 'open-design', 'package.json'))).toBe(true)
  })
})

function makeTempRoot(): string {
  tempDir = mkdtempSync(path.join(tmpdir(), 'proma-host-app-catalog-'))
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

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function createCatalog(
  downloadUrl: string,
  installationOverrides: Partial<NonNullable<HostAppManifest['installation']>> = {},
): HostAppModuleCatalog {
  return {
    schemaVersion: 'host-app-module-catalog-v0',
    packages: [
      {
        id: 'open-design',
        installation: {
          source: 'downloadable',
          downloadUrl,
          archiveType: 'zip',
          ...installationOverrides,
        },
      },
    ],
  }
}

function createBaseManifest(): HostAppManifest {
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
      source: 'bundled-source',
      installHint: '基础 manifest 不包含下载地址。',
    },
  }
}
