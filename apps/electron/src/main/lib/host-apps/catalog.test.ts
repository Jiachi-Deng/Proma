import { afterEach, describe, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'
import type { HostAppManifest, HostAppModuleCatalog } from '@proma/shared'
import { HostAppRuntimeManager } from './runtime-manager'
import { listHostApps } from './registry'
import { loadHostAppModuleCatalog, parseHostAppModuleCatalog, refreshHostAppModuleCatalog } from './catalog'

let tempDir: string | null = null

afterEach(() => {
  if (!tempDir) return
  rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('host app module catalog', () => {
  test('Given catalog v0 runtime packs When parsing Then it preserves strict platform artifacts', () => {
    const catalog = parseHostAppModuleCatalog({
      schemaVersion: 'host-app-module-catalog-v0',
      packages: [],
      runtimePacks: [{
        id: 'bun',
        version: '1.3.5',
        resourceDirectoryName: 'bun',
        manifestFileName: 'RUNTIME_PACK_MANIFEST.json',
        artifacts: {
          'darwin-arm64': {
            downloadUrl: 'https://example.com/bun.zip',
            fallbackUrl: 'https://mirror.example.com/bun.zip',
            archiveType: 'zip',
            sha256: 'a'.repeat(64),
            sizeBytes: 1024,
          },
        },
      }],
    })
    expect(catalog.runtimePacks?.[0]?.artifacts['darwin-arm64']).toMatchObject({
      archiveType: 'zip', sha256: 'a'.repeat(64), sizeBytes: 1024,
    })
  })

  test('Given malformed runtime pack metadata When parsing Then it rejects missing integrity and unknown fields', () => {
    expect(() => parseHostAppModuleCatalog({
      schemaVersion: 'host-app-module-catalog-v0', packages: [],
      runtimePacks: [{ id: 'bun', version: '1.3.5', resourceDirectoryName: 'bun', manifestFileName: 'RUNTIME_PACK_MANIFEST.json', artifacts: {
        'darwin-arm64': { downloadUrl: 'https://example.com/bun.zip', archiveType: 'zip', sha256: 'bad', sizeBytes: 1 },
      } }],
    })).toThrow('SHA-256')
    expect(() => parseHostAppModuleCatalog({
      schemaVersion: 'host-app-module-catalog-v0', packages: [],
      runtimePacks: [{ id: 'bun', version: '1.3.5', resourceDirectoryName: 'bun', manifestFileName: 'RUNTIME_PACK_MANIFEST.json', unexpected: true, artifacts: {
        'darwin-arm64': { downloadUrl: 'https://example.com/bun.zip', archiveType: 'zip', sha256: 'a'.repeat(64), sizeBytes: 1 },
      } }],
    })).toThrow('未知字段')
  })
  test('Given catalog JSON file When load catalog Then parses package metadata', () => {
    const root = makeTempRoot()
    const catalogPath = path.join(root, 'host-app-catalog.json')
    const catalog = createCatalog('file:///tmp/open-design.zip', {
      version: '1.2.3',
      channel: 'beta',
      packageManifestPath: 'SIMULATOR_MODULE_PACKAGE.json',
      runtimeManifestPath: 'SIMULATOR_RUNTIME_MANIFEST.json',
      dependencyMaterializationReportPath: 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json',
      runtimeDependencies: [
        {
          id: 'node',
          name: 'Node.js',
          version: '>=24 <25',
          required: true,
        },
      ],
      resourceDependencies: [
        {
          id: 'open-design-resources',
          name: 'OpenDesign resources',
          version: '>=1.0.0',
          required: true,
          delivery: 'resource-pack',
          downloadUrl: 'file:///tmp/open-design-resources.zip',
          archiveType: 'zip',
          sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
          sizeBytes: 128,
          resourceDirectoryName: 'open-design-resources',
          manifestFileName: 'RESOURCE_PACK_MANIFEST.json',
          mounts: [
            {
              source: 'node_modules/.bun',
              target: 'node_modules/.bun',
            },
          ],
        },
      ],
    })
    writeFileSync(catalogPath, JSON.stringify(catalog), 'utf-8')

    const loaded = loadHostAppModuleCatalog(catalogPath)

    expect(loaded?.schemaVersion).toBe('host-app-module-catalog-v0')
    expect(loaded?.packages[0]?.id).toBe('open-design')
    expect(loaded?.packages[0]?.installation.version).toBe('1.2.3')
    expect(loaded?.packages[0]?.installation.channel).toBe('beta')
    expect(loaded?.packages[0]?.installation.downloadUrl).toBe('file:///tmp/open-design.zip')
    expect(loaded?.packages[0]?.installation.packageManifestPath).toBe('SIMULATOR_MODULE_PACKAGE.json')
    expect(loaded?.packages[0]?.installation.runtimeManifestPath).toBe('SIMULATOR_RUNTIME_MANIFEST.json')
    expect(loaded?.packages[0]?.installation.dependencyMaterializationReportPath).toBe('SIMULATOR_DEPENDENCY_MATERIALIZATION.json')
    expect(loaded?.packages[0]?.installation.runtimeDependencies?.[0]).toEqual({
      id: 'node',
      name: 'Node.js',
      version: '>=24 <25',
      required: true,
    })
    expect(loaded?.packages[0]?.installation.resourceDependencies?.[0]).toEqual({
      id: 'open-design-resources',
      name: 'OpenDesign resources',
      version: '>=1.0.0',
      required: true,
      delivery: 'resource-pack',
      downloadUrl: 'file:///tmp/open-design-resources.zip',
      archiveType: 'zip',
      sha256: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      sizeBytes: 128,
      resourceDirectoryName: 'open-design-resources',
      manifestFileName: 'RESOURCE_PACK_MANIFEST.json',
      mounts: [
        {
          source: 'node_modules/.bun',
          target: 'node_modules/.bun',
          kind: 'symlink-directory',
        },
      ],
    })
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

  test('Given catalog with unsupported release channel When load catalog Then rejects catalog', () => {
    const root = makeTempRoot()
    const catalogPath = path.join(root, 'host-app-catalog.json')
    const catalog = createCatalog('file:///tmp/open-design.zip', {
      channel: 'nightly' as NonNullable<HostAppManifest['installation']>['channel'],
    })
    writeFileSync(catalogPath, JSON.stringify(catalog), 'utf-8')

    const loaded = loadHostAppModuleCatalog(catalogPath)

    expect(loaded).toBeNull()
  })

  test('Given catalog with unsupported dependency delivery When load catalog Then rejects catalog', () => {
    const root = makeTempRoot()
    const catalogPath = path.join(root, 'host-app-catalog.json')
    const catalog = createCatalog('file:///tmp/open-design.zip', {
      resourceDependencies: [
        {
          id: 'open-design-resources',
          delivery: 'sidecar' as NonNullable<
            NonNullable<HostAppManifest['installation']>['resourceDependencies']
          >[number]['delivery'],
        },
      ],
    })
    writeFileSync(catalogPath, JSON.stringify(catalog), 'utf-8')

    const loaded = loadHostAppModuleCatalog(catalogPath)

    expect(loaded).toBeNull()
  })

  test('Given catalog with unsupported resource mount kind When load catalog Then rejects catalog', () => {
    const root = makeTempRoot()
    const catalogPath = path.join(root, 'host-app-catalog.json')
    const catalog = createCatalog('file:///tmp/open-design.zip', {
      resourceDependencies: [
        {
          id: 'open-design-runtime-deps',
          delivery: 'resource-pack',
          mounts: [
            {
              source: 'node_modules/.bun',
              target: 'node_modules/.bun',
              kind: 'copy-directory' as NonNullable<
                NonNullable<
                  NonNullable<HostAppManifest['installation']>['resourceDependencies']
                >[number]['mounts']
              >[number]['kind'],
            },
          ],
        },
      ],
    })
    writeFileSync(catalogPath, JSON.stringify(catalog), 'utf-8')

    const loaded = loadHostAppModuleCatalog(catalogPath)

    expect(loaded).toBeNull()
  })

  test('Given catalog with invalid resource mount path When load catalog Then rejects catalog', () => {
    const root = makeTempRoot()
    const catalogPath = path.join(root, 'host-app-catalog.json')
    const catalog = createCatalog('file:///tmp/open-design.zip', {
      resourceDependencies: [
        {
          id: 'open-design-runtime-deps',
          delivery: 'resource-pack',
          mounts: [
            {
              source: 'node_modules/.bun',
              target: '',
            },
          ],
        },
      ],
    })
    writeFileSync(catalogPath, JSON.stringify(catalog), 'utf-8')

    const loaded = loadHostAppModuleCatalog(catalogPath)

    expect(loaded).toBeNull()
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

  test('Given catalog detached signature When signature is valid Then loads catalog', () => {
    const root = makeTempRoot()
    const catalogPath = path.join(root, 'host-app-catalog.json')
    const catalogContent = JSON.stringify(createCatalog('file:///tmp/signed-open-design.zip'))
    writeFileSync(catalogPath, catalogContent, 'utf-8')
    const { signaturePath, publicKeyPath } = writeCatalogSignature(root, catalogContent)
    const loadOptions = { signaturePath, publicKeyPath }

    const loaded = loadHostAppModuleCatalog(catalogPath, loadOptions)

    expect(loaded?.packages[0]?.installation.downloadUrl).toBe('file:///tmp/signed-open-design.zip')
  })

  test('Given catalog detached signature When signature mismatches Then rejects catalog', () => {
    const root = makeTempRoot()
    const catalogPath = path.join(root, 'host-app-catalog.json')
    const catalogContent = JSON.stringify(createCatalog('file:///tmp/open-design.zip'))
    writeFileSync(catalogPath, catalogContent, 'utf-8')
    const { signaturePath, publicKeyPath } = writeCatalogSignature(
      root,
      JSON.stringify(createCatalog('file:///tmp/other-open-design.zip')),
    )
    const loadOptions = { signaturePath, publicKeyPath }

    const loaded = loadHostAppModuleCatalog(catalogPath, loadOptions)

    expect(loaded).toBeNull()
  })

  test('Given remote catalog URL When refresh succeeds Then writes cache', async () => {
    const root = makeTempRoot()
    const content = JSON.stringify(createCatalog('file:///tmp/open-design.zip'))
    const server = await startCatalogServer({ status: 200, body: content })
    const cachePath = path.join(root, 'cache', 'host-app-catalog.json')

    try {
      const catalog = await refreshHostAppModuleCatalog({ catalogUrl: server.url, cachePath })

      expect(catalog?.packages[0]?.id).toBe('open-design')
      expect(readFileSync(cachePath, 'utf-8')).toBe(content)
    } finally {
      await server.close()
    }
  })

  test('Given remote catalog and detached signature When refresh succeeds Then writes catalog and signature caches', async () => {
    const root = makeTempRoot()
    const content = JSON.stringify(createCatalog('file:///tmp/signed-remote-open-design.zip'))
    const { privateKey, publicKeyPath } = createCatalogSigningKey(root)
    const signatureContent = signCatalogContent(content, privateKey)
    const server = await startAssetServer({
      '/host-app-catalog.json': { status: 200, body: content, contentType: 'application/json' },
      '/host-app-catalog.sig': { status: 200, body: signatureContent, contentType: 'text/plain' },
    })
    const cachePath = path.join(root, 'cache', 'host-app-catalog.json')
    const signatureCachePath = path.join(root, 'cache', 'host-app-catalog.sig')

    try {
      const refreshOptions = {
        catalogUrl: `${server.baseUrl}/host-app-catalog.json`,
        cachePath,
        signatureUrl: `${server.baseUrl}/host-app-catalog.sig`,
        signatureCachePath,
        publicKeyPath,
      }

      const catalog = await refreshHostAppModuleCatalog(refreshOptions)

      expect(catalog?.packages[0]?.installation.downloadUrl).toBe('file:///tmp/signed-remote-open-design.zip')
      expect(readFileSync(cachePath, 'utf-8')).toBe(content)
      expect(readFileSync(signatureCachePath, 'utf-8')).toBe(signatureContent)
    } finally {
      await server.close()
    }
  })

  test('Given remote catalog fails When cache exists Then refresh falls back to cache', async () => {
    const root = makeTempRoot()
    const cachePath = path.join(root, 'host-app-catalog.json')
    writeFileSync(cachePath, JSON.stringify(createCatalog('file:///tmp/cached-open-design.zip')), 'utf-8')
    const server = await startCatalogServer({ status: 503, body: 'unavailable' })

    try {
      const catalog = await refreshHostAppModuleCatalog({ catalogUrl: server.url, cachePath })

      expect(catalog?.packages[0]?.installation.downloadUrl).toBe('file:///tmp/cached-open-design.zip')
    } finally {
      await server.close()
    }
  })

  test('Given remote catalog hash mismatches When cache exists Then keeps cached catalog', async () => {
    const root = makeTempRoot()
    const cachePath = path.join(root, 'host-app-catalog.json')
    const cachedContent = JSON.stringify(createCatalog('file:///tmp/cached-open-design.zip'))
    writeFileSync(cachePath, cachedContent, 'utf-8')
    const server = await startCatalogServer({
      status: 200,
      body: JSON.stringify(createCatalog('file:///tmp/remote-open-design.zip')),
    })
    const expectedSha256 = createHash('sha256').update(cachedContent).digest('hex')

    try {
      const catalog = await refreshHostAppModuleCatalog({
        catalogUrl: server.url,
        cachePath,
        expectedSha256,
      })

      expect(catalog?.packages[0]?.installation.downloadUrl).toBe('file:///tmp/cached-open-design.zip')
      expect(readFileSync(cachePath, 'utf-8')).toBe(cachedContent)
    } finally {
      await server.close()
    }
  })

  test('Given remote detached signature mismatches When signed cache exists Then keeps cached catalog and signature', async () => {
    const root = makeTempRoot()
    const cachePath = path.join(root, 'host-app-catalog.json')
    const signatureCachePath = path.join(root, 'host-app-catalog.sig')
    const cachedContent = JSON.stringify(createCatalog('file:///tmp/cached-signed-open-design.zip'))
    const remoteContent = JSON.stringify(createCatalog('file:///tmp/remote-signed-open-design.zip'))
    const { privateKey, publicKeyPath } = createCatalogSigningKey(root)
    const cachedSignatureContent = signCatalogContent(cachedContent, privateKey)
    const invalidRemoteSignatureContent = signCatalogContent(`${remoteContent}\n`, privateKey)
    writeFileSync(cachePath, cachedContent, 'utf-8')
    writeFileSync(signatureCachePath, cachedSignatureContent, 'utf-8')
    const server = await startAssetServer({
      '/host-app-catalog.json': { status: 200, body: remoteContent, contentType: 'application/json' },
      '/host-app-catalog.sig': { status: 200, body: invalidRemoteSignatureContent, contentType: 'text/plain' },
    })

    try {
      const refreshOptions = {
        catalogUrl: `${server.baseUrl}/host-app-catalog.json`,
        cachePath,
        signatureUrl: `${server.baseUrl}/host-app-catalog.sig`,
        signatureCachePath,
        publicKeyPath,
      }

      const catalog = await refreshHostAppModuleCatalog(refreshOptions)

      expect(catalog?.packages[0]?.installation.downloadUrl).toBe('file:///tmp/cached-signed-open-design.zip')
      expect(readFileSync(cachePath, 'utf-8')).toBe(cachedContent)
      expect(readFileSync(signatureCachePath, 'utf-8')).toBe(cachedSignatureContent)
    } finally {
      await server.close()
    }
  })

  test('Given catalog package metadata When listing host apps Then manifest installation is overlaid', () => {
    const root = makeTempRoot()
    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"open-design"}',
    })
    const downloadUrl = pathToFileURL(archivePath).toString()
    const catalog = createCatalog(downloadUrl, {
      version: '2.0.0',
      channel: 'stable',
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
    expect(app?.manifest?.installation?.version).toBe('2.0.0')
    expect(app?.manifest?.installation?.channel).toBe('stable')
    expect(app?.installation?.catalogChannel).toBe('stable')
    expect(app?.manifest?.installation?.downloadUrl).toBe(downloadUrl)
    expect(app?.manifest?.installation?.sha256).toBe(sha256File(archivePath))
  })

  test('Given runtime manager cached bundled manifest When module catalog changes Then list refreshes installation metadata', () => {
    const root = makeTempRoot()
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [createBaseManifest()],
    })

    const [initialApp] = manager.list()

    expect(initialApp?.status).toBe('missing')
    expect(initialApp?.installation?.state).toBe('invalid')
    expect(initialApp?.installation?.source).toBe('bundled-source')
    expect(initialApp?.installation?.action).toBe('repair')
    expect(initialApp?.manifest?.installation?.downloadUrl).toBeUndefined()

    const downloadUrl = 'file:///tmp/refreshed-open-design.zip'

    manager.setModuleCatalog(createCatalog(downloadUrl))

    const [refreshedApp] = manager.list()

    expect(refreshedApp?.manifest?.installation?.downloadUrl).toBe(downloadUrl)
    expect(refreshedApp?.installation?.state).toBe('not-installed')
    expect(refreshedApp?.installation?.source).toBe('downloadable')
    expect(refreshedApp?.installation?.action).toBe('download')
  })

  test('Given runtime manager with catalog package metadata When install Then uses catalog download URL', async () => {
    const root = makeTempRoot()
    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"open-design"}',
    })
    const catalog = createCatalog(pathToFileURL(archivePath).toString(), {
      version: '1.0.0',
      channel: 'stable',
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
    expect(result.app?.installation?.catalogVersion).toBe('1.0.0')
    expect(result.app?.installation?.catalogChannel).toBe('stable')
    expect(result.app?.installation?.installedVersion).toBe('1.0.0')
    expect(result.app?.installation?.installedChannel).toBe('stable')
    expect(result.app?.installation?.updateAvailable).toBe(false)
    expect(existsSync(path.join(root, 'vendor', 'open-design', 'package.json'))).toBe(true)

    manager.setModuleCatalog(createCatalog(pathToFileURL(archivePath).toString(), {
      version: '0.9.9',
      channel: 'stable',
      expectedRootMarkers: ['package.json'],
    }))

    const [olderCatalogApp] = manager.list()

    expect(olderCatalogApp?.installation?.catalogVersion).toBe('0.9.9')
    expect(olderCatalogApp?.installation?.catalogChannel).toBe('stable')
    expect(olderCatalogApp?.installation?.installedVersion).toBe('1.0.0')
    expect(olderCatalogApp?.installation?.installedChannel).toBe('stable')
    expect(olderCatalogApp?.installation?.updateAvailable).toBe(false)

    manager.setModuleCatalog(createCatalog(pathToFileURL(archivePath).toString(), {
      version: '2.0.0',
      channel: 'beta',
      expectedRootMarkers: ['package.json'],
    }))

    const [betaCatalogApp] = manager.list()
    expect(betaCatalogApp?.installation?.catalogVersion).toBe('2.0.0')
    expect(betaCatalogApp?.installation?.catalogChannel).toBe('beta')
    expect(betaCatalogApp?.installation?.installedVersion).toBe('1.0.0')
    expect(betaCatalogApp?.installation?.installedChannel).toBe('stable')
    expect(betaCatalogApp?.installation?.updateAvailable).toBe(false)

    manager.setModuleCatalog(createCatalog(pathToFileURL(archivePath).toString(), {
      version: '2.0.0',
      channel: 'stable',
      expectedRootMarkers: ['package.json'],
    }))

    const [updatedCatalogApp] = manager.list()
    expect(updatedCatalogApp?.installation?.catalogVersion).toBe('2.0.0')
    expect(updatedCatalogApp?.installation?.catalogChannel).toBe('stable')
    expect(updatedCatalogApp?.installation?.installedVersion).toBe('1.0.0')
    expect(updatedCatalogApp?.installation?.installedChannel).toBe('stable')
    expect(updatedCatalogApp?.installation?.updateAvailable).toBe(true)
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

function createCatalogSigningKey(root: string): { privateKey: KeyObject; publicKeyPath: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const publicKeyPath = path.join(root, 'host-app-catalog-public-key.pem')
  writeFileSync(publicKeyPath, publicKey.export({ type: 'spki', format: 'pem' }), 'utf-8')
  return { privateKey, publicKeyPath }
}

function signCatalogContent(content: string, privateKey: KeyObject): string {
  return sign(null, Buffer.from(content, 'utf-8'), privateKey).toString('base64')
}

function writeCatalogSignature(root: string, content: string): { signaturePath: string; publicKeyPath: string } {
  const { privateKey, publicKeyPath } = createCatalogSigningKey(root)
  const signaturePath = path.join(root, 'host-app-catalog.sig')
  writeFileSync(signaturePath, signCatalogContent(content, privateKey), 'utf-8')
  return { signaturePath, publicKeyPath }
}

async function startCatalogServer(options: { status: number; body: string }): Promise<{ url: string; close: () => Promise<void> }> {
  const server = await startAssetServer({
    '/host-app-catalog.json': { status: options.status, body: options.body, contentType: 'application/json' },
  })

  return {
    url: `${server.baseUrl}/host-app-catalog.json`,
    close: server.close,
  }
}

async function startAssetServer(
  routes: Record<string, { status: number; body: string; contentType?: string }>,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const route = routes[req.url ?? '/']
    if (!route) {
      res.writeHead(404, { 'Content-Type': 'text/plain' })
      res.end('not found')
      return
    }

    res.writeHead(route.status, { 'Content-Type': route.contentType ?? 'text/plain' })
    res.end(route.body)
  })

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => resolveListen())
  })

  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('测试 catalog server 启动失败')

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => closeServer(server),
  }
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolveClose, rejectClose) => {
    server.close((error) => {
      if (error) rejectClose(error)
      else resolveClose()
    })
  })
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
