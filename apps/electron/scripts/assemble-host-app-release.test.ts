import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'

const scriptPath = path.join(import.meta.dir, 'assemble-host-app-release.ts')
const tempDirs: string[] = []

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

describe('Host app release assembler', () => {
  test('Given module catalogs and size reports When CLI runs Then it copies artifacts and writes a unified release catalog', async () => {
    const root = makeTempDir('proma-host-app-release-')
    const packageDir = path.join(root, 'packages')
    const releaseDir = path.join(root, 'release')
    const promaSourceRoot = path.join(root, 'sources', 'proma')
    const openDesignSourceRoot = path.join(root, 'sources', 'open-design')
    const openScienceSourceRoot = path.join(root, 'sources', 'openscience')
    writeJson(path.join(promaSourceRoot, 'apps/electron/package.json'), { name: '@proma/electron', version: '9.0.0' })
    writeJson(path.join(openDesignSourceRoot, 'package.json'), { name: 'open-design', version: '0.12.1', packageManager: 'pnpm@10.33.2' })
    writeJson(path.join(openScienceSourceRoot, 'package.json'), { name: 'openscience-root', packageManager: 'bun@1.3.5' })
    writeJson(path.join(openScienceSourceRoot, 'backend/cli/package.json'), { name: '@synsci/openscience', version: '1.2.3' })
    writeBinary(path.join(openScienceSourceRoot, 'backend/cli/src/provider/models-snapshot.ts'), 'export const models = {}\\n')
    const openDesignPackageProvenance = {
      schemaVersion: 'simulator-host-app-package-provenance-v0',
      source: {
        id: 'open-design',
        package: {
          name: 'open-design',
          version: '0.12.1',
          packageManager: 'pnpm@10.33.2',
        },
      },
      warnings: [],
    }
    const openSciencePackageProvenance = {
      schemaVersion: 'simulator-host-app-package-provenance-v0',
      source: {
        id: 'openscience',
        package: {
          name: 'openscience-root',
          packageManager: 'bun@1.3.5',
        },
        cliPackage: {
          name: '@synsci/openscience',
          version: '1.2.3',
        },
      },
      artifacts: {
        compiledBinarySha256: 'b'.repeat(64),
      },
      warnings: [],
    }
    const openDesignArchive = writeModulePackageArchive(
      path.join(packageDir, 'open-design.zip'),
      'open-design',
      openDesignPackageProvenance,
    )
    const openDesignResourceArchive = writeBinary(path.join(packageDir, 'open-design-runtime-node-modules.zip'), 'open-design-resource-pack')
    const openScienceArchive = writeModulePackageArchive(
      path.join(packageDir, 'openscience.zip'),
      'openscience',
      openSciencePackageProvenance,
    )
    const openDesignCatalog = writeCatalog(path.join(root, 'host-app-catalog.open-design.json'), {
      id: 'open-design',
      downloadUrl: pathToFileURL(openDesignArchive).href,
      sha256: sha256File(openDesignArchive),
      sizeBytes: statSync(openDesignArchive).size,
      resourceDependencies: [
        {
          id: 'open-design-runtime-node-modules',
          name: 'OpenDesign runtime node_modules',
          required: true,
          delivery: 'resource-pack',
          downloadUrl: pathToFileURL(openDesignResourceArchive).href,
          archiveType: 'zip',
          sha256: sha256File(openDesignResourceArchive),
          sizeBytes: statSync(openDesignResourceArchive).size,
          resourceDirectoryName: 'open-design-runtime-node-modules',
          manifestFileName: 'RESOURCE_PACK_MANIFEST.json',
        },
      ],
    })
    const openScienceCatalog = writeCatalog(path.join(root, 'host-app-catalog.openscience.json'), {
      id: 'openscience',
      downloadUrl: pathToFileURL(openScienceArchive).href,
      sha256: sha256File(openScienceArchive),
      sizeBytes: statSync(openScienceArchive).size,
    })
    const openDesignReport = writePackageSizeReport(path.join(root, 'open-design-package-size-report.json'), 'open-design', 17, 23)
    const openScienceReport = writePackageSizeReport(path.join(root, 'openscience-package-size-report.json'), 'openscience', 19, 0)

    const result = await runCli([
      '--catalog',
      openDesignCatalog,
      '--catalog',
      openScienceCatalog,
      '--report',
      openDesignReport,
      '--report',
      openScienceReport,
      '--out-dir',
      releaseDir,
      '--base-url',
      'https://cdn.example.test/simulator/host-apps/v1/',
      '--platform-arch',
      'test-os-test-arch',
      '--source-root',
      `proma=${promaSourceRoot}`,
      '--source-root',
      `open-design=${openDesignSourceRoot}`,
      '--source-root',
      `openscience=${openScienceSourceRoot}`,
      '--build-input',
      'openscience.modelsDevApiSha256=abc123',
      '--json',
    ])

    expect(result.exitCode).toBe(0)
    const output = JSON.parse(result.stdout) as {
      catalogPath: string
      catalogSha256: string
      sizeSummaryJsonPath: string
      sizeSummaryMarkdownPath: string
      platform: { platformArch: string }
      provenance: {
        builder: { name: string; sourceRoot: string; tools: Record<string, string> }
        sources: Array<{
          id: string
          sourceRoot?: string
          version?: string
          channel?: string
          dependencyMode?: string
          packageSizeReportPath?: string
          packageProvenance?: Record<string, unknown>
          package?: { name?: string; version?: string; packageManager?: string }
          openscienceCli?: { name?: string; version?: string }
          modelsDevSnapshot?: {
            risk: string
            generatedFileSha256?: string
            pinnedGeneratedFileSha256?: string
            sourceOverrideSha256?: string
          }
        }>
        buildInputs: Record<string, string>
        warnings: string[]
      }
      provenancePath: string
      artifacts: Array<{ ownerId: string; role: string; relativePath: string; url: string }>
    }
    expect(output.artifacts).toHaveLength(3)
    expect(output.catalogSha256).toBe(sha256File(output.catalogPath))
    expect(existsSync(path.join(releaseDir, 'host-app-release-manifest.json'))).toBe(true)
    expect(existsSync(output.sizeSummaryJsonPath)).toBe(true)
    expect(existsSync(output.sizeSummaryMarkdownPath)).toBe(true)
    expect(existsSync(path.join(releaseDir, 'artifacts', 'open-design', 'packages', 'open-design.zip'))).toBe(true)
    expect(existsSync(path.join(releaseDir, 'artifacts', 'open-design', 'resource-packs', 'open-design-runtime-node-modules', 'open-design-runtime-node-modules.zip'))).toBe(true)
    expect(existsSync(path.join(releaseDir, 'artifacts', 'openscience', 'packages', 'openscience.zip'))).toBe(true)
    expect(output.platform.platformArch).toBe('test-os-test-arch')
    expect(output.provenance.builder).toEqual(expect.objectContaining({
      name: '@proma/electron',
      sourceRoot: promaSourceRoot,
    }))
    expect(output.provenance.builder.tools.bun).toBeTruthy()
    expect(output.provenance.sources).toHaveLength(2)
    expect(output.provenance.sources[0]).toEqual(expect.objectContaining({
      id: 'open-design',
      sourceRoot: openDesignSourceRoot,
      version: '1.0.0',
      channel: 'stable',
      dependencyMode: 'test-mode',
      packageSizeReportPath: openDesignReport,
      package: {
        name: 'open-design',
        version: '0.12.1',
        packageManager: 'pnpm@10.33.2',
      },
      packageProvenance: openDesignPackageProvenance,
    }))
    expect(output.provenance.sources[1]).toEqual(expect.objectContaining({
      id: 'openscience',
      sourceRoot: openScienceSourceRoot,
      version: '1.0.0',
      channel: 'stable',
      dependencyMode: 'test-mode',
      packageSizeReportPath: openScienceReport,
      package: {
        name: 'openscience-root',
        packageManager: 'bun@1.3.5',
      },
      openscienceCli: {
        name: '@synsci/openscience',
        version: '1.2.3',
      },
      modelsDevSnapshot: expect.objectContaining({
        risk: 'network-fetch-if-no-override',
        generatedFileSha256: sha256File(path.join(openScienceSourceRoot, 'backend/cli/src/provider/models-snapshot.ts')),
        sourceOverrideSha256: 'abc123',
      }),
      packageProvenance: openSciencePackageProvenance,
    }))
    expect(output.provenance.buildInputs).toEqual({
      'openscience.modelsDevApiSha256': 'abc123',
    })
    expect(output.provenance.warnings).toEqual([])
    expect(JSON.parse(readFileSync(output.provenancePath, 'utf-8'))).toEqual(output.provenance)

    const catalog = JSON.parse(readFileSync(output.catalogPath, 'utf-8')) as {
      packages: Array<{
        id: string
        installation: {
          downloadUrl: string
          sha256: string
          sizeBytes: number
          resourceDependencies?: Array<{
            downloadUrl: string
            sha256: string
            sizeBytes: number
          }>
        }
      }>
    }
    expect(catalog.packages.map((entry) => entry.id)).toEqual(['open-design', 'openscience'])
    expect(catalog.packages[0]?.installation.downloadUrl).toBe(
      'https://cdn.example.test/simulator/host-apps/v1/open-design.zip',
    )
    expect(catalog.packages[0]?.installation.resourceDependencies?.[0]?.downloadUrl).toBe(
      'https://cdn.example.test/simulator/host-apps/v1/open-design-runtime-node-modules.zip',
    )
    expect(catalog.packages[1]?.installation.downloadUrl).toBe(
      'https://cdn.example.test/simulator/host-apps/v1/openscience.zip',
    )

    const summary = JSON.parse(readFileSync(output.sizeSummaryJsonPath, 'utf-8')) as {
      reports: Array<{ id: string; totalDownloadSizeBytes: number }>
    }
    expect(summary.reports).toEqual([
      expect.objectContaining({ id: 'open-design', totalDownloadSizeBytes: 40 }),
      expect.objectContaining({ id: 'openscience', totalDownloadSizeBytes: 19 }),
    ])

    const releaseManifest = JSON.parse(readFileSync(path.join(releaseDir, 'host-app-release-manifest.json'), 'utf-8')) as {
      platform: { platformArch: string }
      provenance: {
        buildInputs: Record<string, string>
        sources: Array<{ packageProvenance?: Record<string, unknown> }>
      }
    }
    expect(releaseManifest.platform.platformArch).toBe('test-os-test-arch')
    expect(releaseManifest.provenance.buildInputs['openscience.modelsDevApiSha256']).toBe('abc123')
    expect(releaseManifest.provenance.sources[0]?.packageProvenance).toEqual(openDesignPackageProvenance)
    expect(releaseManifest.provenance.sources[1]?.packageProvenance).toEqual(openSciencePackageProvenance)
  })

  test('Given a build input file When CLI runs Then it writes its sha256 to release provenance', async () => {
    const root = makeTempDir('proma-host-app-release-build-input-file-')
    const releaseDir = path.join(root, 'release')
    const buildInputFile = writeBinary(path.join(root, 'inputs', 'models-dev-api.json'), '{"models":[]}\n')
    const archive = writeModulePackageArchive(path.join(root, 'open-design.zip'), 'open-design', {
      schemaVersion: 'simulator-host-app-package-provenance-v0',
      source: { id: 'open-design' },
      warnings: [],
    })
    const catalog = writeCatalog(path.join(root, 'host-app-catalog.open-design.json'), {
      id: 'open-design',
      downloadUrl: pathToFileURL(archive).href,
      sha256: sha256File(archive),
      sizeBytes: statSync(archive).size,
    })

    const result = await runCli([
      '--catalog',
      catalog,
      '--out-dir',
      releaseDir,
      '--build-input-file',
      `openscience.modelsDevApiSha256=${buildInputFile}`,
      '--json',
    ])

    expect(result.exitCode).toBe(0)
    const releaseManifest = JSON.parse(readFileSync(path.join(releaseDir, 'host-app-release-manifest.json'), 'utf-8')) as {
      provenance: {
        buildInputs: Record<string, string>
      }
    }
    expect(releaseManifest.provenance.buildInputs['openscience.modelsDevApiSha256']).toBe(sha256File(buildInputFile))
  })

  test('Given a runtime pack When CLI runs Then manifest includes a rewritten runtime artifact', async () => {
    const root = makeTempDir('proma-host-app-release-runtime-')
    const releaseDir = path.join(root, 'release')
    const archive = writeModulePackageArchive(path.join(root, 'open-design.zip'), 'open-design', {
      schemaVersion: 'simulator-host-app-package-provenance-v0', source: { id: 'open-design' }, warnings: [],
    })
    const runtimePack = writeRuntimePack(path.join(root, 'bun-darwin-arm64.zip'), {
      id: 'bun', version: '1.3.5', platformArch: 'darwin-arm64', runtimeDirectoryName: 'bun',
    })
    const catalog = writeCatalog(path.join(root, 'host-app-catalog.open-design.json'), {
      id: 'open-design', downloadUrl: pathToFileURL(archive).href, sha256: sha256File(archive), sizeBytes: statSync(archive).size,
    })
    const baseUrl = 'https://github.com/proma-ai/Proma/releases/download/host-apps-v1.2.3/'

    const result = await runCli([
      '--catalog', catalog,
      '--out-dir', releaseDir,
      '--runtime-artifact', `open-design:bun=${runtimePack}`,
      '--base-url', baseUrl,
      '--platform-arch', 'darwin-arm64',
      '--json',
    ])

    expect(result.exitCode).toBe(0)
    const manifest = JSON.parse(result.stdout) as { artifacts: Array<Record<string, unknown>>; catalogPath: string }
    expect(manifest.artifacts).toContainEqual(expect.objectContaining({
      ownerId: 'open-design', dependencyId: 'bun', role: 'runtime-pack',
      relativePath: 'artifacts/open-design/runtime-packs/bun/open-design-bun-darwin-arm64.zip',
      url: `${baseUrl}open-design-bun-darwin-arm64.zip`,
    }))
    const releaseCatalog = JSON.parse(readFileSync(manifest.catalogPath, 'utf-8')) as { runtimePacks: unknown[] }
    expect(releaseCatalog.runtimePacks).toEqual([expect.objectContaining({
      id: 'bun', version: '1.3.5', resourceDirectoryName: 'bun', manifestFileName: 'RUNTIME_PACK_MANIFEST.json',
      artifacts: { 'darwin-arm64': expect.objectContaining({ downloadUrl: `${baseUrl}open-design-bun-darwin-arm64.zip` }) },
    })])
  })

  test('Given catalog artifact sha mismatch When CLI runs Then it fails before writing a release catalog', async () => {
    const root = makeTempDir('proma-host-app-release-mismatch-')
    const releaseDir = path.join(root, 'release')
    const archive = writeBinary(path.join(root, 'open-design.zip'), 'package')
    const catalog = writeCatalog(path.join(root, 'host-app-catalog.open-design.json'), {
      id: 'open-design',
      downloadUrl: pathToFileURL(archive).href,
      sha256: '0'.repeat(64),
      sizeBytes: statSync(archive).size,
    })

    const result = await runCli([
      '--catalog',
      catalog,
      '--out-dir',
      releaseDir,
      '--json',
    ])

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('artifact sha256 mismatch')
    expect(existsSync(path.join(releaseDir, 'host-app-catalog.json'))).toBe(false)
  })
})

async function runCli(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([
    process.execPath,
    scriptPath,
    ...args,
  ], {
    cwd: path.resolve(import.meta.dir, '..'),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

function makeTempDir(prefix: string): string {
  const tempDir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(tempDir)
  return tempDir
}

function writeBinary(filePath: string, content: string): string {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
  return filePath
}

function writeModulePackageArchive(
  filePath: string,
  id: 'open-design' | 'openscience',
  provenance: Record<string, unknown>,
): string {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const zip = new AdmZip()
  zip.addFile(`${id}/SIMULATOR_MODULE_PACKAGE.json`, Buffer.from(JSON.stringify({
    schemaVersion: 'simulator-host-app-package-v0',
    id,
    provenance,
  }, null, 2), 'utf-8'))
  zip.addFile(`${id}/SIMULATOR_RUNTIME_MANIFEST.json`, Buffer.from('{}\n', 'utf-8'))
  zip.writeZip(filePath)
  return filePath
}

function writeRuntimePack(filePath: string, manifest: Record<string, unknown>): string {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const zip = new AdmZip()
  zip.addFile(`runtimes/${manifest.runtimeDirectoryName}/${manifest.platformArch}/RUNTIME_PACK_MANIFEST.json`, Buffer.from(JSON.stringify({
    schemaVersion: 'host-app-runtime-pack-v0', ...manifest,
  })))
  zip.addFile(`runtimes/${manifest.runtimeDirectoryName}/${manifest.platformArch}/bin/runtime`, Buffer.from('runtime'))
  zip.writeZip(filePath)
  return filePath
}

function writeCatalog(filePath: string, options: {
  id: 'open-design' | 'openscience'
  downloadUrl: string
  sha256: string
  sizeBytes: number
  resourceDependencies?: unknown[]
}): string {
  writeJson(filePath, {
    schemaVersion: 'host-app-module-catalog-v0',
    packages: [
      {
        id: options.id,
        installation: {
          source: 'downloadable',
          channel: 'stable',
          version: '1.0.0',
          downloadUrl: options.downloadUrl,
          archiveType: 'zip',
          sha256: options.sha256,
          sizeBytes: options.sizeBytes,
          expectedRootMarkers: [options.id],
          packageManifestPath: 'SIMULATOR_MODULE_PACKAGE.json',
          runtimeManifestPath: 'SIMULATOR_RUNTIME_MANIFEST.json',
          ...(options.resourceDependencies ? { resourceDependencies: options.resourceDependencies } : {}),
        },
      },
    ],
  })
  return filePath
}

function writePackageSizeReport(filePath: string, id: 'open-design' | 'openscience', archiveSizeBytes: number, resourcePackArchiveSizeBytes: number): string {
  writeJson(filePath, {
    schemaVersion: id === 'open-design'
      ? 'simulator-open-design-package-size-report-v0'
      : 'simulator-openscience-package-size-report-v0',
    id,
    dependencyMode: 'test-mode',
    totals: {
      archiveSizeBytes,
      resourcePackArchiveSizeBytes,
      totalDownloadSizeBytes: archiveSizeBytes + resourcePackArchiveSizeBytes,
      uncompressedBytes: 100,
    },
    inputs: [
      {
        category: 'source-directory',
        relativePath: `${id}/dist`,
        fileCount: 1,
        uncompressedBytes: 100,
      },
    ],
    largestInputs: [
      {
        category: 'source-directory',
        relativePath: `${id}/dist`,
        fileCount: 1,
        uncompressedBytes: 100,
      },
    ],
  })
  return filePath
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8')
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}
