import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const scriptPath = path.join(import.meta.dir, 'inspect-host-app-release-readiness.ts')
const tempDirs: string[] = []

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

describe('Host app release readiness inspector', () => {
  test('Given complete release manifest When CLI runs Then it reports ready', async () => {
    const root = makeTempDir('proma-host-app-release-ready-')
    const releaseDir = path.join(root, 'release')
    const manifestPath = createReleaseFixture(releaseDir)

    const result = await runCli([
      '--manifest',
      manifestPath,
      '--require-module',
      'open-design',
      '--require-module',
      'openscience',
      '--json',
      '--fail-if-not-ready',
    ])

    expect(result.exitCode).toBe(0)
    const report = JSON.parse(result.stdout) as {
      ready: boolean
      requiredModules: string[]
      moduleIds: string[]
      artifactCount: number
      totalArtifactBytes: number
      checks: Array<{ id: string; status: string }>
    }
    expect(report.ready).toBe(true)
    expect(report.requiredModules).toEqual(['open-design', 'openscience'])
    expect(report.moduleIds).toEqual(['open-design', 'openscience'])
    expect(report.artifactCount).toBe(3)
    expect(report.totalArtifactBytes).toBeGreaterThan(0)
    expect(report.checks.find((check) => check.id === 'module.open-design.packageProvenance')?.status).toBe('pass')
    expect(report.checks.find((check) => check.id === 'module.openscience.packageProvenance')?.status).toBe('pass')
    expect(report.checks.every((check) => check.status !== 'fail')).toBe(true)
  })

  test('Given artifact total exceeds configured budget When fail guard is enabled Then CLI exits nonzero', async () => {
    const root = makeTempDir('proma-host-app-release-artifact-budget-')
    const releaseDir = path.join(root, 'release')
    const manifestPath = createReleaseFixture(releaseDir)

    const result = await runCli([
      '--manifest',
      manifestPath,
      '--max-total-artifact-mib',
      '0.000001',
      '--json',
      '--fail-if-not-ready',
    ])

    expect(result.exitCode).toBe(1)
    const report = JSON.parse(result.stdout) as {
      ready: boolean
      totalArtifactBytes: number
      checks: Array<{ id: string; status: string; message: string }>
    }
    expect(report.ready).toBe(false)
    expect(report.totalArtifactBytes).toBeGreaterThan(1)
    const failedBudgetChecks = report.checks.filter((check) =>
      check.status === 'fail' && /artifact/i.test(`${check.id} ${check.message}`) &&
        /size|budget|bytes/i.test(`${check.id} ${check.message}`),
    )
    expect(failedBudgetChecks.length).toBeGreaterThan(0)
  })

  test('Given exact-tag macOS arm64 release within module budgets When inspected Then it is ready', async () => {
    const root = makeTempDir('proma-host-app-release-policy-')
    const manifestPath = createReleaseFixture(path.join(root, 'release'))
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as Record<string, any>
    const baseUrl = 'https://github.com/proma-ai/Proma/releases/download/host-apps-v1.2.3/'
    manifest.platform.platformArch = 'macos-15-arm64'
    for (const artifact of manifest.artifacts) artifact.url = `${baseUrl}${artifact.relativePath}`
    for (const entry of JSON.parse(readFileSync(manifest.catalogPath, 'utf-8')).packages) {
      entry.installation.downloadUrl = manifest.artifacts.find((artifact: any) => artifact.ownerId === entry.id && artifact.role === 'module-package').url
    }
    const catalog = JSON.parse(readFileSync(manifest.catalogPath, 'utf-8'))
    for (const entry of catalog.packages) {
      entry.installation.downloadUrl = manifest.artifacts.find((artifact: any) => artifact.ownerId === entry.id && artifact.role === 'module-package').url
      for (const dependency of entry.installation.resourceDependencies ?? []) {
        dependency.downloadUrl = manifest.artifacts.find((artifact: any) => artifact.ownerId === entry.id && artifact.role === 'resource-pack' && artifact.dependencyId === dependency.id).url
      }
    }
    writeJson(manifest.catalogPath, catalog)
    manifest.catalogSha256 = sha256File(manifest.catalogPath)
    writeJson(manifestPath, manifest)

    const result = await runCli([
      '--manifest', manifestPath,
      '--expected-platform-arch', 'macos-15-arm64',
      '--expected-release-base-url', baseUrl,
      '--max-module-download-mib', 'open-design=180',
      '--max-module-uncompressed-mib', 'open-design=550',
      '--max-module-download-mib', 'openscience=90',
      '--max-module-uncompressed-mib', 'openscience=200',
      '--max-total-artifact-mib', '300',
      '--json', '--fail-if-not-ready',
    ])

    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout).ready).toBe(true)
  })

  test('Given OpenScience models dev API build input When CLI runs Then readiness does not fail for missing models input', async () => {
    const root = makeTempDir('proma-host-app-release-openscience-models-input-')
    const releaseDir = path.join(root, 'release')
    const manifestPath = createReleaseFixture(releaseDir, {
      buildInputs: {
        'openscience.modelsDevApiSha256': 'b'.repeat(64),
      },
    })

    const result = await runCli([
      '--manifest',
      manifestPath,
      '--require-module=openscience',
      '--json',
      '--fail-if-not-ready',
    ])

    expect(result.exitCode).toBe(0)
    const report = JSON.parse(result.stdout) as {
      ready: boolean
      checks: Array<{ id: string; status: string; message: string }>
    }
    expect(report.ready).toBe(true)
    const failedOpenScienceModelsChecks = report.checks.filter((check) =>
      check.status === 'fail' && /openscience.*models/i.test(`${check.id} ${check.message}`),
    )
    expect(failedOpenScienceModelsChecks).toEqual([])
  })

  test('Given tampered artifact When fail guard is enabled Then CLI exits nonzero', async () => {
    const root = makeTempDir('proma-host-app-release-tampered-')
    const releaseDir = path.join(root, 'release')
    const manifestPath = createReleaseFixture(releaseDir)
    writeFileSync(path.join(releaseDir, 'artifacts/open-design/packages/open-design.zip'), 'tampered')

    const result = await runCli([
      '--manifest',
      manifestPath,
      '--require-module=open-design',
      '--json',
      '--fail-if-not-ready',
    ])

    expect(result.exitCode).toBe(1)
    const report = JSON.parse(result.stdout) as {
      ready: boolean
      checks: Array<{ id: string; status: string }>
    }
    expect(report.ready).toBe(false)
    expect(report.checks).toContainEqual(expect.objectContaining({
      id: 'artifact.open-design.module-package.sha256',
      status: 'fail',
    }))
  })

  test('Given resource dependency without manifest resource pack artifact When fail guard is enabled Then CLI exits nonzero', async () => {
    const root = makeTempDir('proma-host-app-release-missing-resource-pack-')
    const releaseDir = path.join(root, 'release')
    const manifestPath = createReleaseFixture(releaseDir)
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8')) as {
      artifacts: Array<{ ownerId?: string; role?: string; dependencyId?: string }>
    }
    manifest.artifacts = manifest.artifacts.filter((artifact) =>
      !(artifact.ownerId === 'open-design' &&
        artifact.role === 'resource-pack' &&
        artifact.dependencyId === 'open-design-runtime-node-modules'),
    )
    writeJson(manifestPath, manifest)

    const result = await runCli([
      '--manifest',
      manifestPath,
      '--require-module=open-design',
      '--json',
      '--fail-if-not-ready',
    ])

    expect(result.exitCode).toBe(1)
    const report = JSON.parse(result.stdout) as {
      ready: boolean
      checks: Array<{ id: string; status: string; message: string }>
    }
    expect(report.ready).toBe(false)
    const failedResourceDependencyChecks = report.checks.filter((check) =>
      check.status === 'fail' && /resource|dependency/i.test(`${check.id} ${check.message}`),
    )
    expect(failedResourceDependencyChecks.length).toBeGreaterThan(0)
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

function createReleaseFixture(
  releaseDir: string,
  options: { buildInputs?: Record<string, string> } = {},
): string {
  const openDesignArchive = writeBinary(
    path.join(releaseDir, 'artifacts/open-design/packages/open-design.zip'),
    'open-design-package',
  )
  const openDesignResourcePack = writeBinary(
    path.join(releaseDir, 'artifacts/open-design/resource-packs/open-design-runtime-node-modules/open-design-runtime-node-modules.zip'),
    'open-design-resource-pack',
  )
  const openScienceArchive = writeBinary(
    path.join(releaseDir, 'artifacts/openscience/packages/openscience.zip'),
    'openscience-package',
  )
  const catalogPath = path.join(releaseDir, 'host-app-catalog.json')
  writeJson(catalogPath, {
    schemaVersion: 'host-app-module-catalog-v0',
    packages: [
      {
        id: 'open-design',
        installation: {
          source: 'downloadable',
          channel: 'stable',
          version: '1.0.0',
          downloadUrl: `file://${openDesignArchive}`,
          archiveType: 'zip',
          sha256: sha256File(openDesignArchive),
          sizeBytes: statSync(openDesignArchive).size,
          resourceDependencies: [
            {
              id: 'open-design-runtime-node-modules',
              delivery: 'resource-pack',
              downloadUrl: `file://${openDesignResourcePack}`,
              sha256: sha256File(openDesignResourcePack),
              sizeBytes: statSync(openDesignResourcePack).size,
            },
          ],
        },
      },
      {
        id: 'openscience',
        installation: {
          source: 'downloadable',
          channel: 'stable',
          version: '1.0.0',
          downloadUrl: `file://${openScienceArchive}`,
          archiveType: 'zip',
          sha256: sha256File(openScienceArchive),
          sizeBytes: statSync(openScienceArchive).size,
        },
      },
    ],
  })
  const manifestPath = path.join(releaseDir, 'host-app-release-manifest.json')
  writeJson(manifestPath, {
    schemaVersion: 'host-app-release-assembly-v0',
    generatedAt: new Date().toISOString(),
    outDir: releaseDir,
    catalogPath,
    catalogSha256: sha256File(catalogPath),
    platform: {
      os: process.platform,
      arch: process.arch,
      platformArch: `${process.platform}-${process.arch}`,
    },
    provenance: {
      schemaVersion: 'host-app-release-provenance-v0',
      builder: {
        name: '@proma/electron',
        script: 'assemble-host-app-release.ts',
      },
      sources: [
        {
          id: 'open-design',
          packageProvenance: {
            schemaVersion: 'simulator-host-app-package-provenance-v0',
          },
        },
        {
          id: 'openscience',
          packageProvenance: {
            schemaVersion: 'simulator-host-app-package-provenance-v0',
            artifacts: {
              compiledBinarySha256: 'a'.repeat(64),
            },
          },
        },
      ],
      buildInputs: options.buildInputs ?? {},
      warnings: [],
    },
    packageSizeSummary: {
      reports: [
        { id: 'open-design', totalDownloadSizeBytes: statSync(openDesignArchive).size + statSync(openDesignResourcePack).size, uncompressedBytes: 100 },
        { id: 'openscience', totalDownloadSizeBytes: statSync(openScienceArchive).size, uncompressedBytes: 100 },
      ],
    },
    artifacts: [
      describeArtifact('open-design', 'module-package', openDesignArchive),
      describeArtifact('open-design', 'resource-pack', openDesignResourcePack, 'open-design-runtime-node-modules'),
      describeArtifact('openscience', 'module-package', openScienceArchive),
    ],
  })
  return manifestPath
}

function describeArtifact(
  ownerId: string,
  role: string,
  artifactPath: string,
  dependencyId?: string,
): Record<string, unknown> {
  return {
    ownerId,
    role,
    ...(dependencyId ? { dependencyId } : {}),
    sourcePath: artifactPath,
    relativePath: path.relative(path.dirname(path.dirname(path.dirname(artifactPath))), artifactPath),
    path: artifactPath,
    url: `file://${artifactPath}`,
    sha256: sha256File(artifactPath),
    sizeBytes: statSync(artifactPath).size,
  }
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

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8')
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

expect(existsSync(scriptPath)).toBe(true)
