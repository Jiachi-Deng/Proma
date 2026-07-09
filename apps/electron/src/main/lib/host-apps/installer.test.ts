import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'
import JSZip from 'jszip'
import type { HostAppManifest } from '@proma/shared'
import { HostAppRuntimeManager } from './runtime-manager'
import { installHostAppPackage, readHostAppInstalledPackageRecord, rollbackHostAppPackage } from './installer'
import { checkHostAppRequirements } from './requirements'
import { installResourcePackDependency } from './resource-pack-installer'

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
      'open-design/SIMULATOR_MODULE_PACKAGE.json': '{"version":"1.0.0","channel":"stable"}',
      'open-design/src/index.ts': 'export {}',
    })
    const manifest = createManifest(pathToFileURL(archivePath).toString(), {
      version: '1.0.0',
      channel: 'stable',
      sha256: sha256File(archivePath),
      sizeBytes: readFileSync(archivePath).byteLength,
      expectedRootMarkers: ['package.json'],
      packageManifestPath: 'SIMULATOR_MODULE_PACKAGE.json',
    })
    const hostStateDir = path.join(root, '.state')

    const result = await installHostAppPackage({
      manifest,
      simulatorRoot: root,
      hostStateDir,
      allowedWorkspaceRoots: ['vendor'],
    })

    expect(result.installedPath).toBe(path.join(root, 'vendor', 'open-design'))
    expect(existsSync(path.join(root, 'vendor', 'open-design', 'package.json'))).toBe(true)
    expect(readFileSync(path.join(root, 'vendor', 'open-design', 'package.json'), 'utf-8')).toContain('open-design')
    expect(readHostAppInstalledPackageRecord(hostStateDir, 'open-design')).toMatchObject({
      id: 'open-design',
      version: '1.0.0',
      channel: 'stable',
      sha256: sha256File(archivePath),
      installedPath: path.join(root, 'vendor', 'open-design'),
      packageManifestPath: 'SIMULATOR_MODULE_PACKAGE.json',
    })
  })

  test('Given installed package record has unsupported channel When read record Then it is ignored', () => {
    const root = makeTempRoot()
    const hostStateDir = path.join(root, '.state')
    const recordPath = path.join(hostStateDir, 'install-state', 'open-design.json')
    mkdirSync(path.dirname(recordPath), { recursive: true })
    writeFileSync(recordPath, JSON.stringify({
      schemaVersion: 'host-app-installed-package-v0',
      id: 'open-design',
      version: '1.0.0',
      channel: 'nightly',
      installedAt: new Date().toISOString(),
      installedPath: path.join(root, 'vendor', 'open-design'),
    }), 'utf-8')

    expect(readHostAppInstalledPackageRecord(hostStateDir, 'open-design')).toBeNull()
  })

  test('Given existing module directory When install package succeeds Then atomically replaces it', async () => {
    const root = makeTempRoot()
    const hostStateDir = path.join(root, '.state')
    const installedRoot = path.join(root, 'vendor', 'open-design')
    mkdirSync(installedRoot, { recursive: true })
    writeFileSync(path.join(installedRoot, 'package.json'), '{"name":"old-open-design"}', 'utf-8')
    writeFileSync(path.join(installedRoot, 'old-only.txt'), 'old version', 'utf-8')
    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"new-open-design"}',
      'open-design/new-only.txt': 'new version',
    })
    const manifest = createManifest(pathToFileURL(archivePath).toString(), {
      sha256: sha256File(archivePath),
      expectedRootMarkers: ['package.json', 'new-only.txt'],
    })

    const result = await installHostAppPackage({
      manifest,
      simulatorRoot: root,
      hostStateDir,
      allowedWorkspaceRoots: ['vendor'],
    })

    expect(result.installedPath).toBe(installedRoot)
    expect(result.previousInstallBackupPath).toMatch(path.join(hostStateDir, 'last-known-good', 'open-design'))
    expect(readFileSync(path.join(result.previousInstallBackupPath!, 'package.json'), 'utf-8')).toContain('old-open-design')
    expect(readFileSync(path.join(result.previousInstallBackupPath!, 'old-only.txt'), 'utf-8')).toBe('old version')
    expect(readFileSync(path.join(installedRoot, 'package.json'), 'utf-8')).toContain('new-open-design')
    expect(readFileSync(path.join(installedRoot, 'new-only.txt'), 'utf-8')).toBe('new version')
    expect(existsSync(path.join(installedRoot, 'old-only.txt'))).toBe(false)
    expect(listHiddenInstallDirs(path.join(root, 'vendor'))).toEqual([])
    expect(listRetainedLastKnownGoodDirs(hostStateDir, 'open-design')).toEqual([path.basename(result.previousInstallBackupPath!)])
  })

  test('Given packaged required artifacts When install package Then artifacts resolve under installed package root', async () => {
    const root = makeTempRoot()
    const requiredArtifacts = [
      'apps/packaged/dist/headless.mjs',
      'packages/platform/dist/index.mjs',
    ] as const
    const sourceRoot = path.join(root, 'vendor', 'Proma')
    const sourceArtifactPath = path.join(sourceRoot, requiredArtifacts[0])
    mkdirSync(path.dirname(sourceArtifactPath), { recursive: true })
    writeFileSync(sourceArtifactPath, 'source tree marker', 'utf-8')

    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"open-design"}',
      ...Object.fromEntries(requiredArtifacts.map((artifact) => [
        `open-design/${artifact}`,
        `installed package marker: ${artifact}`,
      ])),
    })
    const baseManifest = createManifest(pathToFileURL(archivePath).toString(), {
      expectedRootMarkers: ['package.json', ...requiredArtifacts],
    })
    const manifest: HostAppManifest = {
      ...baseManifest,
      adapter: {
        ...baseManifest.adapter,
        profile: 'packaged-headless',
        command: 'node',
        args: ['apps/packaged/dist/headless.mjs'],
        requiredArtifacts: [...requiredArtifacts],
      },
    }

    const result = await installHostAppPackage({
      manifest,
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
    })

    const installRoot = path.join(root, 'vendor', 'open-design')
    expect(result.installedPath).toBe(installRoot)
    expect(isPathInside(result.installedPath, sourceRoot)).toBe(false)

    for (const artifact of manifest.adapter.requiredArtifacts ?? []) {
      const artifactPath = path.join(result.installedPath, artifact)
      expect(isPathInside(artifactPath, result.installedPath)).toBe(true)
      expect(isPathInside(artifactPath, sourceRoot)).toBe(false)
      expect(readFileSync(artifactPath, 'utf-8')).toContain(`installed package marker: ${artifact}`)
    }

    const installRootError = await checkHostAppRequirements(manifest, {
      cwd: result.installedPath,
      env: process.env,
      workspaceRoot: result.installedPath,
    })
    const sourceRootError = await checkHostAppRequirements(manifest, {
      cwd: sourceRoot,
      env: process.env,
      workspaceRoot: sourceRoot,
    })

    expect(installRootError).toBeNull()
    expect(sourceRootError?.code).toBe('HOST_APP_ARTIFACTS_MISSING')
    expect(sourceRootError?.details).toContain(requiredArtifacts[1])
    expect(readFileSync(sourceArtifactPath, 'utf-8')).toBe('source tree marker')
  })

  test('Given HTTP download fails once When install package retries Then installs package', async () => {
    const root = makeTempRoot()
    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"open-design"}',
      'open-design/src/index.ts': 'export {}',
    })
    const archiveBody = readFileSync(archivePath)
    const server = await startFlakyZipServer(archiveBody)
    const manifest = createManifest(server.url, {
      sha256: sha256File(archivePath),
      sizeBytes: archiveBody.byteLength,
      expectedRootMarkers: ['package.json'],
    })

    try {
      const result = await installHostAppPackage({
        manifest,
        simulatorRoot: root,
        hostStateDir: path.join(root, '.state'),
        allowedWorkspaceRoots: ['vendor'],
      })

      expect(server.requestCount()).toBeGreaterThanOrEqual(2)
      expect(result.installedPath).toBe(path.join(root, 'vendor', 'open-design'))
      expect(existsSync(path.join(root, 'vendor', 'open-design', 'package.json'))).toBe(true)
    } finally {
      await server.close()
    }
  })

  test('Given install progress callback When install package Then emits ordered stages', async () => {
    const root = makeTempRoot()
    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"open-design"}',
    })
    const stages: string[] = []
    const manifest = createManifest(pathToFileURL(archivePath).toString())

    await installHostAppPackage({
      manifest,
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      onProgress: (payload) => {
        if (stages[stages.length - 1] !== payload.stage) stages.push(payload.stage)
      },
    })

    expect(stages).toEqual(['downloading', 'verifying', 'extracting', 'installing', 'complete'])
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
    manifest.installation = {
      ...manifest.installation!,
      version: '1.2.0',
    }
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
    expect(result.app?.installation?.catalogVersion).toBe('1.2.0')
    expect(result.app?.installation?.installedVersion).toBe('1.2.0')
    expect(result.app?.installation?.installedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(manager.list()[0]?.installation?.state).toBe('available')
    expect(manager.list()[0]?.installation?.installedVersion).toBe('1.2.0')
  })

  test('Given runtime manager with available module When install is not forced Then it does not replace files', async () => {
    const root = makeTempRoot()
    const installedRoot = path.join(root, 'vendor', 'open-design')
    mkdirSync(installedRoot, { recursive: true })
    writeFileSync(path.join(installedRoot, 'package.json'), '{"name":"stable-open-design"}', 'utf-8')
    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"new-open-design"}',
    })
    const manifest = createManifest(pathToFileURL(archivePath).toString())
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [manifest],
    })

    expect(manager.list()[0]?.installation?.state).toBe('available')

    const result = await manager.install('open-design')

    expect(result.ok).toBe(true)
    expect(readFileSync(path.join(installedRoot, 'package.json'), 'utf-8')).toContain('stable-open-design')
  })

  test('Given runtime manager with available module When force install succeeds Then it replaces files', async () => {
    const root = makeTempRoot()
    const hostStateDir = path.join(root, '.state')
    const installedRoot = path.join(root, 'vendor', 'open-design')
    mkdirSync(installedRoot, { recursive: true })
    writeFileSync(path.join(installedRoot, 'package.json'), '{"name":"stable-open-design"}', 'utf-8')
    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"new-open-design"}',
    })
    const manifest = createManifest(pathToFileURL(archivePath).toString(), {
      expectedRootMarkers: ['package.json'],
    })
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir,
      allowedWorkspaceRoots: ['vendor'],
      manifests: [manifest],
    })

    const result = await manager.install('open-design', { force: true })

    expect(result.ok).toBe(true)
    expect(result.app?.installation?.state).toBe('available')
    expect(readFileSync(path.join(installedRoot, 'package.json'), 'utf-8')).toContain('new-open-design')
    expect(listHiddenInstallDirs(path.join(root, 'vendor'))).toEqual([])
    const retainedBackups = listRetainedLastKnownGoodDirs(hostStateDir, 'open-design')
    expect(retainedBackups.length).toBe(1)
    expect(readFileSync(path.join(hostStateDir, 'last-known-good', 'open-design', retainedBackups[0]!, 'package.json'), 'utf-8')).toContain('stable-open-design')
  })

  test('Given repeated successful replacements When install package succeeds Then only latest last-known-good is retained', async () => {
    const root = makeTempRoot()
    const hostStateDir = path.join(root, '.state')
    const installedRoot = path.join(root, 'vendor', 'open-design')
    mkdirSync(installedRoot, { recursive: true })
    writeFileSync(path.join(installedRoot, 'package.json'), '{"name":"v1-open-design"}', 'utf-8')

    const v2ArchivePath = createZip(root, {
      'open-design/package.json': '{"name":"v2-open-design"}',
    })

    const v2Result = await installHostAppPackage({
      manifest: createManifest(pathToFileURL(v2ArchivePath).toString(), {
        expectedRootMarkers: ['package.json'],
      }),
      simulatorRoot: root,
      hostStateDir,
      allowedWorkspaceRoots: ['vendor'],
    })
    const v2BackupPath = v2Result.previousInstallBackupPath

    const v3ArchivePath = createZip(root, {
      'open-design/package.json': '{"name":"v3-open-design"}',
    })

    const v3Result = await installHostAppPackage({
      manifest: createManifest(pathToFileURL(v3ArchivePath).toString(), {
        expectedRootMarkers: ['package.json'],
      }),
      simulatorRoot: root,
      hostStateDir,
      allowedWorkspaceRoots: ['vendor'],
    })

    expect(readFileSync(path.join(installedRoot, 'package.json'), 'utf-8')).toContain('v3-open-design')
    expect(v2BackupPath).toBeDefined()
    expect(v3Result.previousInstallBackupPath).toBeDefined()
    expect(existsSync(v2BackupPath!)).toBe(false)
    expect(readFileSync(path.join(v3Result.previousInstallBackupPath!, 'package.json'), 'utf-8')).toContain('v2-open-design')
    expect(listRetainedLastKnownGoodDirs(hostStateDir, 'open-design')).toEqual([path.basename(v3Result.previousInstallBackupPath!)])
    expect(listHiddenInstallDirs(path.join(root, 'vendor'))).toEqual([])
  })

  test('Given last-known-good backup exists When rollback package Then restores it as active install root', async () => {
    const root = makeTempRoot()
    const hostStateDir = path.join(root, '.state')
    const installedRoot = path.join(root, 'vendor', 'open-design')
    mkdirSync(installedRoot, { recursive: true })
    writeFileSync(path.join(installedRoot, 'package.json'), '{"name":"v1-open-design"}', 'utf-8')

    const v2ArchivePath = createZip(root, {
      'open-design/package.json': '{"name":"v2-open-design"}',
      'open-design/SIMULATOR_MODULE_PACKAGE.json': '{"version":"2.0.0","channel":"stable"}',
      'open-design/version.txt': 'v2',
    })
    await installHostAppPackage({
      manifest: createManifest(pathToFileURL(v2ArchivePath).toString(), {
        version: '2.0.0',
        channel: 'stable',
        packageManifestPath: 'SIMULATOR_MODULE_PACKAGE.json',
        expectedRootMarkers: ['package.json', 'SIMULATOR_MODULE_PACKAGE.json', 'version.txt'],
      }),
      simulatorRoot: root,
      hostStateDir,
      allowedWorkspaceRoots: ['vendor'],
    })

    const v3ArchivePath = createZip(root, {
      'open-design/package.json': '{"name":"v3-open-design"}',
      'open-design/SIMULATOR_MODULE_PACKAGE.json': '{"version":"3.0.0","channel":"beta"}',
      'open-design/version.txt': 'v3',
    })
    const v3Manifest = createManifest(pathToFileURL(v3ArchivePath).toString(), {
      version: '3.0.0',
      channel: 'beta',
      packageManifestPath: 'SIMULATOR_MODULE_PACKAGE.json',
      expectedRootMarkers: ['package.json', 'SIMULATOR_MODULE_PACKAGE.json', 'version.txt'],
    })
    const v3Result = await installHostAppPackage({
      manifest: v3Manifest,
      simulatorRoot: root,
      hostStateDir,
      allowedWorkspaceRoots: ['vendor'],
    })

    expect(readFileSync(path.join(installedRoot, 'version.txt'), 'utf-8')).toBe('v3')
    expect(v3Result.previousInstallBackupPath).toBeDefined()
    const previousInstallBackupPath = v3Result.previousInstallBackupPath
    if (!previousInstallBackupPath) throw new Error('expected previous install backup path')
    expect(readFileSync(path.join(previousInstallBackupPath, 'version.txt'), 'utf-8')).toBe('v2')

    const rollback = await rollbackHostAppPackage({
      manifest: v3Manifest,
      simulatorRoot: root,
      hostStateDir,
      allowedWorkspaceRoots: ['vendor'],
    })

    expect(rollback.installedPath).toBe(installedRoot)
    expect(rollback.restoredFromBackupPath).toBe(previousInstallBackupPath)
    expect(readFileSync(path.join(installedRoot, 'package.json'), 'utf-8')).toContain('v2-open-design')
    expect(readFileSync(path.join(installedRoot, 'version.txt'), 'utf-8')).toBe('v2')
    expect(readHostAppInstalledPackageRecord(hostStateDir, 'open-design')).toMatchObject({
      version: '2.0.0',
      channel: 'stable',
      packageManifestPath: 'SIMULATOR_MODULE_PACKAGE.json',
    })
    expect(existsSync(previousInstallBackupPath)).toBe(false)
    expect(listRetainedLastKnownGoodDirs(hostStateDir, 'open-design')).toEqual([])
    expect(listHiddenInstallDirs(path.join(root, 'vendor'))).toEqual([])
  })

  test('Given no last-known-good backup When rollback package Then rejects without changing active install root', async () => {
    const root = makeTempRoot()
    const hostStateDir = path.join(root, '.state')
    const installedRoot = path.join(root, 'vendor', 'open-design')
    mkdirSync(installedRoot, { recursive: true })
    writeFileSync(path.join(installedRoot, 'package.json'), '{"name":"current-open-design"}', 'utf-8')
    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"unused-open-design"}',
    })
    const manifest = createManifest(pathToFileURL(archivePath).toString())

    await expect(rollbackHostAppPackage({
      manifest,
      simulatorRoot: root,
      hostStateDir,
      allowedWorkspaceRoots: ['vendor'],
    })).rejects.toThrow('没有可回滚的 last-known-good')

    expect(readFileSync(path.join(installedRoot, 'package.json'), 'utf-8')).toContain('current-open-design')
    expect(listHiddenInstallDirs(path.join(root, 'vendor'))).toEqual([])
  })

  test('Given runtime manager install is cancelled When cancel install Then install resolves as cancelled', async () => {
    const root = makeTempRoot()
    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"open-design"}',
    })
    const server = await startDelayedZipServer(readFileSync(archivePath))
    const manifest = createManifest(server.url)
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [manifest],
    })

    try {
      const installPromise = manager.install('open-design')
      await sleep(50)

      expect(manager.cancelInstall('open-design')).toBe(true)
      const result = await installPromise

      expect(result.ok).toBe(false)
      expect(result.error?.code).toBe('HOST_APP_INSTALL_CANCELLED')
      expect(result.app?.lastError?.code).not.toBe('HOST_APP_INSTALL_CANCELLED')
      expect(manager.list()[0]?.installation?.state).toBe('not-installed')
      expect(manager.list()[0]?.lastError?.code).not.toBe('HOST_APP_INSTALL_CANCELLED')
    } finally {
      await server.close()
    }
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

  test('Given package metadata path is declared but missing When install package Then rejects the archive', async () => {
    const root = makeTempRoot()
    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"open-design"}',
    })
    const manifest = createManifest(pathToFileURL(archivePath).toString(), {
      packageManifestPath: 'SIMULATOR_MODULE_PACKAGE.json',
      runtimeManifestPath: 'SIMULATOR_RUNTIME_MANIFEST.json',
    })

    await expect(installHostAppPackage({
      manifest,
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
    })).rejects.toThrow('缺少 package metadata 文件')
  })

  test('Given package metadata path escapes payload root When install package Then rejects the archive', async () => {
    const root = makeTempRoot()
    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"open-design"}',
    })
    const manifest = createManifest(pathToFileURL(archivePath).toString(), {
      packageManifestPath: '../SIMULATOR_MODULE_PACKAGE.json',
    })

    await expect(installHostAppPackage({
      manifest,
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
    })).rejects.toThrow('metadata 路径越界')
  })

  test('Given runtime manifest command points to package binary When install package Then restores executable permission', async () => {
    const root = makeTempRoot()
    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"open-design"}',
      'open-design/SIMULATOR_RUNTIME_MANIFEST.json': JSON.stringify({
        runtime: {
          command: ['./backend/cli/bin/openscience', '--version'],
        },
      }),
      'open-design/backend/cli/bin/openscience': '#!/bin/sh\necho openscience\n',
    })
    const manifest = createManifest(pathToFileURL(archivePath).toString(), {
      sha256: sha256File(archivePath),
      expectedRootMarkers: [
        'package.json',
        'SIMULATOR_RUNTIME_MANIFEST.json',
        'backend/cli/bin/openscience',
      ],
      runtimeManifestPath: 'SIMULATOR_RUNTIME_MANIFEST.json',
    })

    const result = await installHostAppPackage({
      manifest,
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
    })

    const executablePath = path.join(result.installedPath, 'backend/cli/bin/openscience')
    expect(existsSync(executablePath)).toBe(true)
    if (process.platform !== 'win32') {
      expect(lstatSync(executablePath).mode & 0o111).not.toBe(0)
    }
  })

  test('Given dependency materialization report When install package Then runs allowed offline install before activation', async () => {
    const root = makeTempRoot()
    const archivePath = createZip(root, {
      'open-design/package.json': JSON.stringify({
        name: 'open-design',
        private: true,
      }),
      'open-design/SIMULATOR_DEPENDENCY_MATERIALIZATION.json': JSON.stringify({
        schemaVersion: 'simulator-openscience-dependency-materialization-v0',
        installRoot: '.',
        isolatedInstallRootVerification: {
          installCommand: ['bun', 'install', '--offline'],
        },
      }),
    })
    const manifest = createManifest(pathToFileURL(archivePath).toString(), {
      expectedRootMarkers: ['package.json', 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json'],
      dependencyMaterializationReportPath: 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json',
    })

    const result = await installHostAppPackage({
      manifest,
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
    })

    expect(result.installedPath).toBe(path.join(root, 'vendor', 'open-design'))
    expect(existsSync(path.join(result.installedPath, 'node_modules'))).toBe(true)
  })

  test('Given Bun production frozen materialization report When install package Then runs production frozen install with safe env passthrough', async () => {
    const root = makeTempRoot()
    const fakeBinDir = path.join(root, 'fake-bin')
    const markerPath = path.join(root, 'bun-materialized.json')
    mkdirSync(fakeBinDir, { recursive: true })
    const fakeBunPath = path.join(fakeBinDir, process.platform === 'win32' ? 'bun.exe' : 'bun')
    writeFileSync(fakeBunPath, [
      '#!/usr/bin/env node',
      "import { mkdirSync, writeFileSync } from 'node:fs'",
      "import path from 'node:path'",
      'if (process.argv.slice(2).join(" ") !== "install --production --frozen-lockfile") process.exit(17)',
      "mkdirSync(path.join(process.cwd(), 'node_modules'), { recursive: true })",
      `writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({
        cwd: process.cwd(),
        args: process.argv.slice(2),
        path: process.env.PATH,
        bunInstall: process.env.BUN_INSTALL,
        httpsProxy: process.env.HTTPS_PROXY,
        nodeExtraCaCerts: process.env.NODE_EXTRA_CA_CERTS,
        npmRegistry: process.env.npm_config_registry,
        npmToken: process.env.NPM_TOKEN,
      }))`,
    ].join('\n'), 'utf-8')
    chmodSync(fakeBunPath, 0o755)

    const previousEnv = {
      BUN_INSTALL: process.env.BUN_INSTALL,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
      NPM_TOKEN: process.env.NPM_TOKEN,
      npm_config_registry: process.env.npm_config_registry,
    }
    process.env.BUN_INSTALL = path.join(root, 'bun-install')
    process.env.HTTPS_PROXY = 'https://proxy.example.test'
    process.env.NODE_EXTRA_CA_CERTS = path.join(root, 'ca.pem')
    process.env.NPM_TOKEN = 'must-not-leak'
    process.env.npm_config_registry = 'https://registry.example.test'

    try {
      const archivePath = createZip(root, {
        'open-design/package.json': JSON.stringify({
          name: 'open-design',
          private: true,
        }),
        'open-design/SIMULATOR_DEPENDENCY_MATERIALIZATION.json': JSON.stringify({
          schemaVersion: 'simulator-openscience-dependency-materialization-v0',
          installRoot: '.',
          isolatedInstallRootVerification: {
            installCommand: ['bun', 'install', '--production', '--frozen-lockfile'],
          },
        }),
      })
      const manifest = createManifest(pathToFileURL(archivePath).toString(), {
        expectedRootMarkers: ['package.json', 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json'],
        dependencyMaterializationReportPath: 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json',
      })

      const result = await installHostAppPackage({
        manifest,
        simulatorRoot: root,
        hostStateDir: path.join(root, '.state'),
        allowedWorkspaceRoots: ['vendor'],
        runtimePathPrefixes: [fakeBinDir],
      })

      expect(result.installedPath).toBe(path.join(root, 'vendor', 'open-design'))
      expect(existsSync(path.join(result.installedPath, 'node_modules'))).toBe(true)
      const marker = JSON.parse(readFileSync(markerPath, 'utf-8')) as {
        cwd: string
        args: string[]
        path: string
        bunInstall?: string
        httpsProxy?: string
        nodeExtraCaCerts?: string
        npmRegistry?: string
        npmToken?: string
      }
      expect(marker.args).toEqual(['install', '--production', '--frozen-lockfile'])
      expect(marker.path.split(path.delimiter)[0]).toBe(fakeBinDir)
      expect(marker.bunInstall).toBe(path.join(root, 'bun-install'))
      expect(marker.httpsProxy).toBe('https://proxy.example.test')
      expect(marker.nodeExtraCaCerts).toBe(path.join(root, 'ca.pem'))
      expect(marker.npmRegistry).toBe('https://registry.example.test')
      expect(marker.npmToken).toBeUndefined()
    } finally {
      restoreEnvValue('BUN_INSTALL', previousEnv.BUN_INSTALL)
      restoreEnvValue('HTTPS_PROXY', previousEnv.HTTPS_PROXY)
      restoreEnvValue('NODE_EXTRA_CA_CERTS', previousEnv.NODE_EXTRA_CA_CERTS)
      restoreEnvValue('NPM_TOKEN', previousEnv.NPM_TOKEN)
      restoreEnvValue('npm_config_registry', previousEnv.npm_config_registry)
    }
  })

  test('Given bundled node_modules symlink manifest When install package Then restores symlinks and skips materialization', async () => {
    const root = makeTempRoot()
    const archivePath = createZip(root, {
      'open-design/package.json': JSON.stringify({
        name: 'open-design',
        private: true,
      }),
      'open-design/node_modules/.bun/yargs@18.0.0/node_modules/yargs/package.json': '{"name":"yargs"}',
      'open-design/SIMULATOR_PACKAGE_SYMLINKS.json': JSON.stringify({
        schemaVersion: 'simulator-package-symlinks-v0',
        links: [
          {
            path: 'node_modules/yargs',
            target: '.bun/yargs@18.0.0/node_modules/yargs',
          },
        ],
      }),
      'open-design/SIMULATOR_DEPENDENCY_MATERIALIZATION.json': JSON.stringify({
        schemaVersion: 'simulator-openscience-dependency-materialization-v0',
        installRoot: '.',
        nodeModulesBundled: true,
        isolatedInstallRootVerification: {
          installCommand: ['bun', 'install', '--offline'],
        },
      }),
    })
    const manifest = createManifest(pathToFileURL(archivePath).toString(), {
      expectedRootMarkers: ['package.json', 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json'],
      dependencyMaterializationReportPath: 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json',
    })

    const result = await installHostAppPackage({
      manifest,
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
    })

    const linkPath = path.join(result.installedPath, 'node_modules/yargs')
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true)
    expect(readlinkSync(linkPath)).toBe('.bun/yargs@18.0.0/node_modules/yargs')
    expect(existsSync(path.join(linkPath, 'package.json'))).toBe(true)
  })

  test('Given resource pack mount and package symlink manifest When install package Then restores symlinks through mounted resource pack', async () => {
    const root = makeTempRoot()
    const hostStateDir = path.join(root, '.state')
    const runtimeArchivePath = createZip(root, {
      'openscience-runtime-deps/RESOURCE_PACK_MANIFEST.json': JSON.stringify({
        schemaVersion: 'host-app-resource-pack-v0',
        id: 'openscience-runtime-deps',
        version: '1.0.0',
      }),
      'openscience-runtime-deps/node_modules/.bun/yargs@18.0.0/node_modules/yargs/package.json': '{"name":"yargs"}',
    }, 'runtime-deps.zip')
    await installResourcePackDependency({
      dependency: {
        id: 'openscience-runtime-deps',
        delivery: 'resource-pack',
        downloadUrl: pathToFileURL(runtimeArchivePath).toString(),
        archiveType: 'zip',
        resourceDirectoryName: 'openscience-runtime-deps',
        manifestFileName: 'RESOURCE_PACK_MANIFEST.json',
      },
      resourcesDir: path.join(hostStateDir, 'resources'),
      hostStateDir,
    })

    const archivePath = createZip(root, {
      'open-design/package.json': JSON.stringify({
        name: 'open-design',
        private: true,
      }),
      'open-design/SIMULATOR_PACKAGE_SYMLINKS.json': JSON.stringify({
        schemaVersion: 'simulator-package-symlinks-v0',
        links: [
          {
            path: 'node_modules/yargs',
            target: '.bun/yargs@18.0.0/node_modules/yargs',
          },
        ],
      }),
    })
    const manifest = createManifest(pathToFileURL(archivePath).toString(), {
      expectedRootMarkers: ['package.json', 'SIMULATOR_PACKAGE_SYMLINKS.json'],
      resourceDependencies: [
        {
          id: 'openscience-runtime-deps',
          required: true,
          delivery: 'resource-pack',
          mounts: [
            {
              source: 'node_modules/.bun',
              target: 'node_modules/.bun',
            },
          ],
        },
      ],
    })

    const result = await installHostAppPackage({
      manifest,
      simulatorRoot: root,
      hostStateDir,
      allowedWorkspaceRoots: ['vendor'],
    })

    const mountedStorePath = path.join(result.installedPath, 'node_modules/.bun')
    const linkPath = path.join(result.installedPath, 'node_modules/yargs')
    expect(lstatSync(mountedStorePath).isSymbolicLink()).toBe(true)
    expect(readlinkSync(mountedStorePath)).toBe(
      path.join(hostStateDir, 'resources', 'resource-packs', 'openscience-runtime-deps', 'node_modules/.bun'),
    )
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true)
    expect(readlinkSync(linkPath)).toBe('.bun/yargs@18.0.0/node_modules/yargs')
    expect(existsSync(path.join(linkPath, 'package.json'))).toBe(true)
  })

  test('Given resource pack mount target escapes package root When install package Then rejects before activation', async () => {
    const root = makeTempRoot()
    const hostStateDir = path.join(root, '.state')
    const runtimeArchivePath = createZip(root, {
      'openscience-runtime-deps/RESOURCE_PACK_MANIFEST.json': JSON.stringify({
        schemaVersion: 'host-app-resource-pack-v0',
        id: 'openscience-runtime-deps',
        version: '1.0.0',
      }),
      'openscience-runtime-deps/node_modules/.bun/yargs@18.0.0/node_modules/yargs/package.json': '{"name":"yargs"}',
    }, 'runtime-deps.zip')
    await installResourcePackDependency({
      dependency: {
        id: 'openscience-runtime-deps',
        delivery: 'resource-pack',
        downloadUrl: pathToFileURL(runtimeArchivePath).toString(),
        archiveType: 'zip',
        resourceDirectoryName: 'openscience-runtime-deps',
        manifestFileName: 'RESOURCE_PACK_MANIFEST.json',
      },
      resourcesDir: path.join(hostStateDir, 'resources'),
      hostStateDir,
    })

    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"open-design","private":true}',
    })
    const manifest = createManifest(pathToFileURL(archivePath).toString(), {
      expectedRootMarkers: ['package.json'],
      resourceDependencies: [
        {
          id: 'openscience-runtime-deps',
          required: true,
          delivery: 'resource-pack',
          mounts: [
            {
              source: 'node_modules/.bun',
              target: '../escaped-node-modules',
            },
          ],
        },
      ],
    })

    await expect(installHostAppPackage({
      manifest,
      simulatorRoot: root,
      hostStateDir,
      allowedWorkspaceRoots: ['vendor'],
    })).rejects.toThrow('mount target 越界')

    expect(existsSync(path.join(root, 'vendor', 'open-design'))).toBe(false)
    expect(existsSync(path.join(root, 'vendor', 'escaped-node-modules'))).toBe(false)
    expect(listHiddenInstallDirs(path.join(root, 'vendor'))).toEqual([])
  })

  test('Given pnpm dependency materialization report When install package Then runs fixed pnpm prod install with runtime path prefix', async () => {
    const root = makeTempRoot()
    const fakeBinDir = path.join(root, 'fake-bin')
    const markerPath = path.join(root, 'pnpm-materialized.json')
    mkdirSync(fakeBinDir, { recursive: true })
    const fakeCorepackPath = path.join(fakeBinDir, 'corepack')
    writeFileSync(fakeCorepackPath, [
      '#!/usr/bin/env bun',
      "import { mkdirSync, writeFileSync } from 'node:fs'",
      "import path from 'node:path'",
      'if (process.argv.slice(2).join(" ") !== "pnpm install --prod --no-frozen-lockfile") process.exit(17)',
      "mkdirSync(path.join(process.cwd(), 'node_modules'), { recursive: true })",
      `writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify({
        cwd: process.cwd(),
        path: process.env.PATH,
        args: process.argv.slice(2),
        home: process.env.HOME,
        xdgConfigHome: process.env.XDG_CONFIG_HOME,
        xdgDataHome: process.env.XDG_DATA_HOME,
        xdgCacheHome: process.env.XDG_CACHE_HOME,
        xdgStateHome: process.env.XDG_STATE_HOME,
        corepackHome: process.env.COREPACK_HOME,
        pnpmHome: process.env.PNPM_HOME,
        npmCache: process.env.npm_config_cache,
        npmStore: process.env.npm_config_store_dir,
        hostStateDir: process.env.PROMA_HOST_STATE_DIR,
        hostAppId: process.env.PROMA_HOST_APP_ID,
      }))`,
    ].join('\n'), 'utf-8')
    chmodSync(fakeCorepackPath, 0o755)

    const archivePath = createZip(root, {
      'open-design/package.json': JSON.stringify({
        name: 'open-design',
        private: true,
      }),
      'open-design/SIMULATOR_DEPENDENCY_MATERIALIZATION.json': JSON.stringify({
        schemaVersion: 'simulator-open-design-dependency-materialization-v0',
        installRoot: '.',
        isolatedInstallRootVerification: {
          installCommand: ['corepack', 'pnpm', 'install', '--prod', '--no-frozen-lockfile'],
        },
      }),
    })
    const manifest = createManifest(pathToFileURL(archivePath).toString(), {
      expectedRootMarkers: ['package.json', 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json'],
      dependencyMaterializationReportPath: 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json',
    })

    const result = await installHostAppPackage({
      manifest,
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      runtimePathPrefixes: [fakeBinDir],
    })

    expect(result.installedPath).toBe(path.join(root, 'vendor', 'open-design'))
    expect(existsSync(path.join(result.installedPath, 'node_modules'))).toBe(true)
    const marker = JSON.parse(readFileSync(markerPath, 'utf-8')) as {
      cwd: string
      path: string
      args: string[]
      home: string
      xdgConfigHome: string
      xdgDataHome: string
      xdgCacheHome: string
      xdgStateHome: string
      corepackHome: string
      pnpmHome: string
      npmCache: string
      npmStore: string
      hostStateDir: string
      hostAppId: string
    }
    expect(marker.cwd).toContain(`${path.sep}vendor${path.sep}.open-design.installing-`)
    expect(marker.args).toEqual(['pnpm', 'install', '--prod', '--no-frozen-lockfile'])
    expect(marker.path.split(path.delimiter)[0]).toBe(fakeBinDir)
    expect(marker.hostStateDir).toBe(path.join(root, '.state'))
    expect(marker.hostAppId).toBe('open-design')
    for (const dir of [
      marker.home,
      marker.xdgConfigHome,
      marker.xdgDataHome,
      marker.xdgCacheHome,
      marker.xdgStateHome,
      marker.corepackHome,
      marker.pnpmHome,
      marker.npmCache,
      marker.npmStore,
    ]) {
      expect(isPathInside(dir, marker.cwd)).toBe(false)
      expect(isPathInside(dir, path.join(root, '.state', 'install-env', 'open-design'))).toBe(true)
    }
  })

  test('Given dependency materialization command is unsupported When install package Then rejects before activation', async () => {
    const root = makeTempRoot()
    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"open-design","private":true}',
      'open-design/SIMULATOR_DEPENDENCY_MATERIALIZATION.json': JSON.stringify({
        installRoot: '.',
        isolatedInstallRootVerification: {
          installCommand: ['sh', '-c', 'touch bad'],
        },
      }),
    })
    const manifest = createManifest(pathToFileURL(archivePath).toString(), {
      expectedRootMarkers: ['package.json', 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json'],
      dependencyMaterializationReportPath: 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json',
    })

    await expect(installHostAppPackage({
      manifest,
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
    })).rejects.toThrow('dependency materialization 命令不受支持')

    expect(existsSync(path.join(root, 'vendor', 'open-design'))).toBe(false)
  })

  test('Given existing module directory When replacement package fails Then keeps previous version', async () => {
    const root = makeTempRoot()
    const installedRoot = path.join(root, 'vendor', 'open-design')
    mkdirSync(installedRoot, { recursive: true })
    writeFileSync(path.join(installedRoot, 'package.json'), '{"name":"stable-open-design"}', 'utf-8')
    writeFileSync(path.join(installedRoot, 'stable.txt'), 'stable version', 'utf-8')
    const archivePath = createZip(root, {
      'open-design/package.json': '{"name":"broken-open-design","private":true}',
      'open-design/broken.txt': 'broken version',
      'open-design/SIMULATOR_DEPENDENCY_MATERIALIZATION.json': JSON.stringify({
        installRoot: '.',
        isolatedInstallRootVerification: {
          installCommand: ['sh', '-c', 'touch bad'],
        },
      }),
    })
    const manifest = createManifest(pathToFileURL(archivePath).toString(), {
      expectedRootMarkers: ['package.json', 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json'],
      dependencyMaterializationReportPath: 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json',
    })

    await expect(installHostAppPackage({
      manifest,
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
    })).rejects.toThrow('dependency materialization 命令不受支持')

    expect(readFileSync(path.join(installedRoot, 'package.json'), 'utf-8')).toContain('stable-open-design')
    expect(readFileSync(path.join(installedRoot, 'stable.txt'), 'utf-8')).toBe('stable version')
    expect(existsSync(path.join(installedRoot, 'broken.txt'))).toBe(false)
    expect(listHiddenInstallDirs(path.join(root, 'vendor'))).toEqual([])
  })
})

function makeTempRoot(): string {
  tempDir = mkdtempSync(path.join(tmpdir(), 'proma-host-app-installer-'))
  return tempDir
}

function createZip(root: string, entries: Record<string, string>, fileName = 'module.zip'): string {
  const zip = new AdmZip()
  for (const [entryName, content] of Object.entries(entries)) {
    zip.addFile(entryName, Buffer.from(content, 'utf-8'))
  }
  const archivePath = path.join(root, fileName)
  zip.writeZip(archivePath)
  return archivePath
}

async function startFlakyZipServer(
  body: Buffer,
): Promise<{ url: string; requestCount: () => number; close: () => Promise<void> }> {
  let requestCount = 0
  const server = createServer((_req, res) => {
    requestCount += 1
    if (requestCount === 1) {
      res.writeHead(503, { 'Content-Type': 'text/plain' })
      res.end('temporarily unavailable')
      return
    }

    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': body.length,
    })
    res.end(body)
  })

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => resolveListen())
  })

  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('测试服务器启动失败')

  return {
    url: `http://127.0.0.1:${address.port}/module.zip`,
    requestCount: () => requestCount,
    close: () => closeServer(server),
  }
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

function isPathInside(childPath: string, parentPath: string): boolean {
  const relativePath = path.relative(parentPath, childPath)
  return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath))
}

function listHiddenInstallDirs(parentDir: string): string[] {
  if (!existsSync(parentDir)) return []
  return readdirSync(parentDir).filter((entry) => (
    entry.includes('.open-design.installing-') ||
    entry.includes('.open-design.previous-') ||
    entry.includes('.open-design.rollback-current-')
  ))
}

function listRetainedLastKnownGoodDirs(hostStateDir: string, appId: string): string[] {
  const backupRoot = path.join(hostStateDir, 'last-known-good', appId)
  if (!existsSync(backupRoot)) return []
  return readdirSync(backupRoot).sort()
}

async function startDelayedZipServer(body: Buffer): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': body.length,
    })
    const timer = setTimeout(() => {
      res.end(body)
    }, 500)
    res.on('close', () => clearTimeout(timer))
  })

  await new Promise<void>((resolveListen) => {
    server.listen(0, '127.0.0.1', () => resolveListen())
  })

  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('测试服务器启动失败')

  return {
    url: `http://127.0.0.1:${address.port}/module.zip`,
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

function restoreEnvValue(key: string, value: string | undefined): void {
  if (value == null) delete process.env[key]
  else process.env[key] = value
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
