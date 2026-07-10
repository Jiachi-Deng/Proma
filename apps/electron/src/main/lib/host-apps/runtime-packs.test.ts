import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { HostAppPackageDependency } from '@proma/shared'
import {
  RUNTIME_VERSION_PROBE_TIMEOUT_MS,
  resolveRuntimePackDependencies,
  selectRuntimePackCatalogArtifact,
} from './runtime-packs'

let tempDir: string | null = null

afterEach(() => {
  if (!tempDir) return
  rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('host app runtime pack resolver contract', () => {
  test('Given runtime artifacts for multiple platforms When selecting Then it uses the exact platformArch', () => {
    const artifact = {
      downloadUrl: 'https://example.com/bun.zip', archiveType: 'zip' as const,
      sha256: 'a'.repeat(64), sizeBytes: 42,
    }
    const selection = selectRuntimePackCatalogArtifact({
      schemaVersion: 'host-app-module-catalog-v0', packages: [],
      runtimePacks: [{ id: 'bun', version: '1.3.5', resourceDirectoryName: 'bun', manifestFileName: 'RUNTIME_PACK_MANIFEST.json', artifacts: { 'darwin-arm64': artifact } }],
    }, 'bun', { platform: 'darwin', arch: 'arm64' })
    expect(selection).toEqual({ pack: expect.any(Object), artifact, platformArch: 'darwin-arm64' })
    expect(selectRuntimePackCatalogArtifact({
      schemaVersion: 'host-app-module-catalog-v0', packages: [],
      runtimePacks: [{ id: 'bun', version: '1.3.5', resourceDirectoryName: 'bun', manifestFileName: 'RUNTIME_PACK_MANIFEST.json', artifacts: { 'darwin-arm64': artifact } }],
    }, 'bun', { platform: 'linux', arch: 'x64' })).toBeNull()
  })
  test('Given runtime version probing When configuring runtime discovery Then it allows a bounded first-run window', () => {
    expect(RUNTIME_VERSION_PROBE_TIMEOUT_MS).toBe(15_000)
  })

  test('Given Node and Bun runtime dependency declarations When resolving runtime packs Then returns required pack ids, version ranges, and path prefixes', () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    const nodePathPrefix = writeRuntimeBinary(resourcesDir, 'node24', 'node', 'v24.11.1')
    const bunPathPrefix = writeRuntimeBinary(resourcesDir, 'bun', 'bun', '1.3.5')

    const resolution = resolveRuntimePackDependencies([
      createRuntimeDependency('node', 'Node.js', '>=24.0.0 <25.0.0'),
      createRuntimeDependency('bun', 'Bun', '>=1.3.5'),
    ], {
      resourcesDirs: [resourcesDir],
      platform: 'darwin',
      arch: 'arm64',
    })

    expect(resolution.missingRequired).toEqual([])
    expect(resolution.pathPrefixes).toEqual([bunPathPrefix, nodePathPrefix].sort())

    const nodeStatus = resolution.dependencies.find((item) => item.dependency.id === 'node')
    expect(nodeStatus?.required).toBe(true)
    expect(nodeStatus?.available).toBe(true)
    expect(nodeStatus?.dependency.version).toBe('>=24.0.0 <25.0.0')
    expect(nodeStatus?.pack?.id).toBe('node24')
    expect(nodeStatus?.pack?.version).toBe('v24.11.1')
    expect(nodeStatus?.pack?.pathPrefixes).toEqual([nodePathPrefix])

    const bunStatus = resolution.dependencies.find((item) => item.dependency.id === 'bun')
    expect(bunStatus?.required).toBe(true)
    expect(bunStatus?.available).toBe(true)
    expect(bunStatus?.dependency.version).toBe('>=1.3.5')
    expect(bunStatus?.pack?.id).toBe('bun')
    expect(bunStatus?.pack?.version).toBe('1.3.5')
    expect(bunStatus?.pack?.pathPrefixes).toEqual([bunPathPrefix])
  })

  test('Given a required Node runtime pack is missing When resolving runtime packs Then marks the dependency unavailable with diagnostics', () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    const bunPathPrefix = writeRuntimeBinary(resourcesDir, 'bun', 'bun', '1.3.5')

    const resolution = resolveRuntimePackDependencies([
      createRuntimeDependency('node', 'Node.js', '>=24.0.0 <25.0.0'),
      createRuntimeDependency('bun', 'Bun', '>=1.3.5'),
    ], {
      resourcesDirs: [resourcesDir],
      platform: 'darwin',
      arch: 'arm64',
    })

    expect(resolution.pathPrefixes).toEqual([bunPathPrefix])
    expect(resolution.missingRequired.map((item) => item.dependency.id)).toEqual(['node'])

    const nodeStatus = resolution.dependencies.find((item) => item.dependency.id === 'node')
    expect(nodeStatus?.required).toBe(true)
    expect(nodeStatus?.available).toBe(false)
    expect(nodeStatus?.pack?.id).toBe('node24')
    expect(nodeStatus?.pack?.available).toBe(false)
    expect(nodeStatus?.reason).toContain('No usable Node.js 24 binary found in declared runtime pack resources')
  })

  test('Given a module asks for an incompatible runtime version When resolving runtime packs Then required dependency is unavailable', () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    writeRuntimeBinary(resourcesDir, 'node24', 'node', 'v24.11.1')

    const resolution = resolveRuntimePackDependencies([
      createRuntimeDependency('node', 'Node.js', '>=26.0.0'),
    ], {
      resourcesDirs: [resourcesDir],
      platform: 'darwin',
      arch: 'arm64',
    })

    expect(resolution.pathPrefixes).toEqual([])
    expect(resolution.missingRequired.map((item) => item.dependency.id)).toEqual(['node'])
    expect(resolution.missingRequired[0]?.pack?.id).toBe('node24')
    expect(resolution.missingRequired[0]?.pack?.available).toBe(true)
    expect(resolution.missingRequired[0]?.reason).toContain('Node.js 24 version v24.11.1 does not satisfy node >=26.0.0')
  })

  test('Given a catalog uses major-only range syntax When resolving runtime packs Then it matches the bundled runtime', () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    const nodePathPrefix = writeRuntimeBinary(resourcesDir, 'node24', 'node', 'v24.11.1')

    const resolution = resolveRuntimePackDependencies([
      createRuntimeDependency('node', 'Node.js', '>=24 <25'),
    ], {
      resourcesDirs: [resourcesDir],
      platform: 'darwin',
      arch: 'arm64',
    })

    expect(resolution.missingRequired).toEqual([])
    expect(resolution.pathPrefixes).toEqual([nodePathPrefix])
    expect(resolution.dependencies[0]?.available).toBe(true)
  })

  test('Given an earlier runtime candidate has the wrong version When a later candidate matches Then it uses the later candidate', () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    const platformBinDir = path.join(resourcesDir, 'runtimes', 'node24', 'darwin-arm64', 'bin')
    const fallbackBinDir = path.join(resourcesDir, 'runtimes', 'node24', 'bin')
    mkdirSync(platformBinDir, { recursive: true })
    mkdirSync(fallbackBinDir, { recursive: true })
    writeExecutable(path.join(platformBinDir, 'node'), '#!/bin/sh\necho v22.21.1\n')
    writeExecutable(path.join(fallbackBinDir, 'node'), '#!/bin/sh\necho v24.12.0\n')

    const resolution = resolveRuntimePackDependencies([
      createRuntimeDependency('node', 'Node.js', '>=24.0.0 <25.0.0'),
    ], {
      resourcesDirs: [resourcesDir],
      platform: 'darwin',
      arch: 'arm64',
    })

    expect(resolution.missingRequired).toEqual([])
    expect(resolution.pathPrefixes).toEqual([fallbackBinDir])
    expect(resolution.dependencies[0]?.pack?.binaryPath).toBe(path.join(fallbackBinDir, 'node'))
  })

  test('Given a matching runtime exists only on system PATH When resolving runtime packs Then it does not fall back to that PATH entry', () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    const systemBin = path.join(root, 'system-bin')
    mkdirSync(systemBin, { recursive: true })
    writeExecutable(path.join(systemBin, 'node'), '#!/bin/sh\necho v24.11.1\n')

    const originalPath = process.env.PATH
    process.env.PATH = systemBin
    try {
      const resolution = resolveRuntimePackDependencies([
        createRuntimeDependency('node', 'Node.js', '>=24.0.0 <25.0.0'),
      ], {
        resourcesDirs: [resourcesDir],
        platform: 'darwin',
        arch: 'arm64',
      })

      expect(resolution.pathPrefixes).toEqual([])
      expect(resolution.pathPrefixes).not.toContain(systemBin)
      expect(resolution.missingRequired.map((item) => item.dependency.id)).toEqual(['node'])
      expect(resolution.missingRequired[0]?.reason).toContain('declared runtime pack resources')
      expect(resolution.missingRequired[0]?.reason).not.toContain(systemBin)
    } finally {
      if (originalPath === undefined) delete process.env.PATH
      else process.env.PATH = originalPath
    }
  })
})

function createRuntimeDependency(
  id: string,
  name: string,
  version: string,
): HostAppPackageDependency {
  return {
    id,
    name,
    version,
    required: true,
  }
}

function makeTempRoot(): string {
  tempDir = mkdtempSync(path.join(tmpdir(), 'proma-runtime-packs-'))
  return tempDir
}

function writeRuntimeBinary(
  resourcesDir: string,
  runtimeDirectoryName: string,
  binaryName: string,
  versionOutput: string,
): string {
  const pathPrefix = path.join(resourcesDir, 'runtimes', runtimeDirectoryName, 'darwin-arm64', 'bin')
  mkdirSync(pathPrefix, { recursive: true })
  writeExecutable(path.join(pathPrefix, binaryName), `#!/bin/sh\necho ${versionOutput}\n`)
  return pathPrefix
}

function writeExecutable(filePath: string, content: string): void {
  writeFileSync(filePath, content, 'utf-8')
  chmodSync(filePath, 0o755)
}
