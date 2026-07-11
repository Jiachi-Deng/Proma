import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'
import { OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS } from './host-app-package-fixtures'

const scriptPath = path.join(import.meta.dir, 'package-open-design-host-app.ts')
const tempDirs: string[] = []

type DryRunPackageOutput = {
  runtimeManifest: {
    standalone: boolean
    dependencyMode: string
    runtime: { command: string[]; node: string | null; packageManager: string | null }
    adapter: { type: string; profile: string; cwd: string; readiness: string }
    installRootManifests: {
      strategy: string
      status: string
      installCommand: string[]
      workspacePackages: string[]
      removedRootDevDependencies: string[]
      prunedWorkspaceDependencies: Array<{ relativePath: string; removedDependencies: string[] }>
    }
    dependencyMaterialization: {
      strategy: string
      status: string
      standaloneReady: boolean
      installRoot: string
      nodeModulesBundled: boolean
      isolatedInstallRootVerification: {
        installCommand: string[]
        launchCommand: string[]
      }
      knownNativeDependencies: string[]
    }
    packageManifests: Array<{
      name: string
      relativePath: string
      packageDirectory: string
      dependencies: string[]
      workspaceDependencies: string[]
      externalDependencies: string[]
    }>
    dependencyLayout: {
      portable: boolean
      symlinkDependencyCount: number
      nonPortableReasons: string[]
      dependencies: Array<{
        name: string
        linkType: string
        linkTarget?: string
      }>
      copyPlan: {
        mode: string
        ready: boolean
        reason: string
        uniqueSourceCount: number
        blockedBy: string[]
        materializationPlan: {
          strategy: string
          status: string
          installRootRelativePath: string
          nodeModulesRoot: string
          directEntryPoints: Array<{
            requestedBy: string
            requestedByPath: string
            name: string
            sourcePath?: string
            destinationPath: string
            sourceKind: string
          }>
          transitiveClosure: {
            status: string
            entryPointCount: number
            dependencyNameCount: number
            resolvedPackageCount: number
            unresolvedPackageCount: number
            traversalFields: string[]
            queue: Array<{
              requestedBy: string
              requestedByPath: string
              dependencyName: string
              dependencyRange: string
              resolvedPath?: string
              destinationPath: string
              status: string
              sourceKind: string
            }>
          }
          blockedNativePackages: Array<{
            name: string
            reason: string
            packagePath?: string
            requestedBy?: string[]
          }>
          isolatedInstallRootVerification: {
            status: string
            commands: Array<{
              id: string
              cwd: string
              command: string[]
              node: string | null
              environment: Record<string, string>
              purpose: string
            }>
          }
          checklist: Array<{
            id: string
            status: string
            description: string
            command?: string[]
            dependsOn?: string[]
          }>
        }
        entries: Array<{
          name: string
          sourceKind: string
          sourcePath?: string
          destinationPath: string
          linkPath: string
          originalLinkTarget?: string
        }>
      }
    }
    standaloneReadiness: {
      status: string
      launchFromInstalledRoot: boolean
      installRootContract: {
        cwd: string
        command: string[]
        node: string | null
        dependencyModeRequired: string
      }
      copyPlanReady: boolean
      blockers: string[]
      nextSteps: string[]
    }
    unresolvedDependencies: {
      externalNodeModulesRequired: boolean
      reason: string
      copyPlanReady: boolean
      blockedBy: string[]
      nextSteps: string[]
      workspaceDependencies: string[]
      externalDependencies: string[]
    }
  }
  runtimeManifestSummary: {
    standalone: boolean
    dependencyMode: string
    externalDependencyCount: number
    installRootManifestFileCount: number
    installRootWorkspacePackageCount: number
    installRootPrunedWorkspaceDependencyCount: number
  }
}

type ResourceDependencyMetadata = {
  id: string
  name?: string
  required?: boolean
  delivery?: string
  downloadUrl?: string
  sha256?: string
  sizeBytes?: number
  mounts?: Array<{
    source: string
    target: string
    kind?: string
  }>
}

type PackageProvenance = {
  schemaVersion: string
  generatedAt: string
  platform: {
    os: string
    arch: string
    platformArch: string
  }
  builder: {
    name: string
    version?: string
    script: string
    tools: {
      bun?: string
      node?: string
    }
    git?: {
      commit: string
      describe?: string
      dirty: boolean
    }
  }
  source: {
    id: string
    package?: {
      name?: string
      version?: string
      packageManager?: string
    }
    git?: {
      commit: string
      describe?: string
      dirty: boolean
    }
  }
  warnings: string[]
}

type PackageSizeReport = {
  schemaVersion: string
  dependencyMode: string
  nodeModulesBundled: boolean
  pnpmVirtualStoreProvidedByResourcePack: boolean
  packageSymlinksProvidedByPackage: boolean
  archive?: {
    path?: string
    sizeBytes: number
    compressionRatio: number
  }
  resourcePacks: Array<{
    id: string
    name: string
    path?: string
    sizeBytes: number
    fileCount: number
    uncompressedBytes: number
    compressionRatio: number
  }>
  totals: {
    sourceFileCount: number
    sourceUncompressedBytes: number
    generatedFileCount: number
    generatedUncompressedBytes: number
    resourcePackFileCount: number
    resourcePackUncompressedBytes: number
    resourcePackArchiveSizeBytes: number
    fileCount: number
    uncompressedBytes: number
    archiveSizeBytes?: number
    totalDownloadSizeBytes?: number
    compressionRatio?: number
  }
  inputs: Array<{
    category: string
    relativePath: string
    fileCount: number
    uncompressedBytes: number
    archiveSizeBytes?: number
  }>
  largestInputs: Array<{
    category: string
    relativePath: string
    fileCount: number
    uncompressedBytes: number
    archiveSizeBytes?: number
  }>
}

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

describe('OpenDesign host app package builder', () => {
  test('Given OpenDesign required artifacts are missing When package CLI runs Then it fails with missing artifact details', async () => {
    const root = makeTempDir('proma-open-design-missing-')
    const openDesignRoot = path.join(root, 'open-design')
    const outDir = path.join(root, 'out')
    writeJson(path.join(openDesignRoot, 'package.json'), { name: 'open-design', private: true })

    const result = await runPackageCli(openDesignRoot, outDir)

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('OpenDesign packaged-headless build artifacts are missing.')
    expect(result.stderr).toContain('Missing:')
    expect(result.stderr).toContain(OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS[0])
    expect(existsSync(path.join(outDir, 'open-design-source-layout.zip'))).toBe(false)
    expect(existsSync(path.join(outDir, 'host-app-catalog.open-design.json'))).toBe(false)
  })

  test('Given OpenDesign root LICENSE is missing When package CLI runs Then it refuses to build a module archive', async () => {
    const root = makeTempDir('proma-open-design-missing-license-')
    const openDesignRoot = path.join(root, 'open-design')
    const outDir = path.join(root, 'out')
    createMinimalOpenDesignRoot(openDesignRoot)
    rmSync(path.join(openDesignRoot, 'LICENSE'))

    const result = await runPackageCli(openDesignRoot, outDir)

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('Missing: LICENSE')
    expect(existsSync(path.join(outDir, 'open-design-source-layout.zip'))).toBe(false)
  })

  test('Given minimal fake OpenDesign root with required markers When package CLI runs Then it writes catalog and source-layout zip', async () => {
    const root = makeTempDir('proma-open-design-package-')
    const openDesignRoot = path.join(root, 'open-design')
    const outDir = path.join(root, 'out')
    createMinimalOpenDesignRoot(openDesignRoot)

    const result = await runPackageCli(openDesignRoot, outDir)

    const archivePath = path.join(outDir, 'open-design-source-layout.zip')
    const catalogPath = path.join(outDir, 'host-app-catalog.open-design.json')
    const packageSizeReportPath = path.join(outDir, 'open-design-package-size-report.json')
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(existsSync(archivePath)).toBe(true)
    expect(existsSync(catalogPath)).toBe(true)
    expect(existsSync(packageSizeReportPath)).toBe(true)

    const catalog = JSON.parse(readFileSync(catalogPath, 'utf-8')) as {
      packages: Array<{
        id: string
        installation: {
          channel: string
          version?: string
          downloadUrl: string
          archiveType: string
          sha256: string
          sizeBytes: number
          expectedRootMarkers: string[]
          packageManifestPath: string
          runtimeManifestPath: string
          dependencyMaterializationReportPath: string
          runtimeDependencies: Array<{
            id: string
            name?: string
            version?: string
            required?: boolean
          }>
          resourceDependencies: Array<{
            id: string
            name?: string
            required?: boolean
            delivery?: string
          }>
        }
      }>
    }
    const installation = catalog.packages[0]?.installation
    const packageSizeReport = JSON.parse(readFileSync(packageSizeReportPath, 'utf-8')) as PackageSizeReport
    expect(catalog.packages[0]?.id).toBe('open-design')
    expect(installation?.channel).toBe('stable')
    expect(installation?.version).toBe('0.1.0')
    expect(installation?.downloadUrl).toBe(pathToFileURL(archivePath).toString())
    expect(installation?.archiveType).toBe('zip')
    expect(installation?.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(installation?.sizeBytes).toBeGreaterThan(0)
    expect(installation?.packageManifestPath).toBe('SIMULATOR_MODULE_PACKAGE.json')
    expect(installation?.runtimeManifestPath).toBe('SIMULATOR_RUNTIME_MANIFEST.json')
    expect(installation?.dependencyMaterializationReportPath).toBe('SIMULATOR_DEPENDENCY_MATERIALIZATION.json')
    expect(installation?.runtimeDependencies).toContainEqual({
      id: 'node',
      name: 'Node.js',
      version: '>=24 <25',
      required: true,
    })
    expect(installation?.resourceDependencies).toContainEqual({
      id: 'open-design-resources',
      name: 'OpenDesign resources',
      required: true,
      delivery: 'bundled',
    })
    expect(installation?.expectedRootMarkers).toContain('package.json')
    expect(installation?.expectedRootMarkers).toContain('pnpm-lock.yaml')
    expect(installation?.expectedRootMarkers).toContain('pnpm-workspace.yaml')
    expect(installation?.expectedRootMarkers).toContain('apps/daemon/bin/od.mjs')
    for (const artifact of OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS) {
      expect(installation?.expectedRootMarkers).toContain(artifact)
    }

    const entries = new AdmZip(archivePath).getEntries().map((entry) => entry.entryName)
    expect(entries.length).toBeGreaterThan(0)
    for (const entry of entries) {
      expect(entry.startsWith('open-design/')).toBe(true)
    }
    expect(entries).toContain('open-design/package.json')
    expect(entries).toContain('open-design/LICENSE')
    expect(new AdmZip(archivePath).readAsText('open-design/LICENSE')).toBe('OpenDesign license fixture\n')
    expect(entries).toContain('open-design/pnpm-lock.yaml')
    expect(entries).toContain('open-design/pnpm-workspace.yaml')
    expect(entries).toContain('open-design/apps/daemon/bin/od.mjs')
    expect(entries).toContain('open-design/apps/packaged/dist/headless.mjs')
    expect(entries).toContain('open-design/apps/web/.next/static/chunks/app.js')
    expect(entries).toContain('open-design/SIMULATOR_MODULE_PACKAGE.json')
    expect(entries).toContain('open-design/SIMULATOR_RUNTIME_MANIFEST.json')
    expect(entries).toContain('open-design/SIMULATOR_DEPENDENCY_MATERIALIZATION.json')
    const modulePackage = JSON.parse(new AdmZip(archivePath)
      .readAsText('open-design/SIMULATOR_MODULE_PACKAGE.json')) as {
      channel: string
      version?: string
      runtimeManifest: string
      dependencyMaterializationReport: string
      runtimeDependencies: Array<{ id: string }>
      resourceDependencies: Array<{ id: string; delivery?: string }>
      provenance: PackageProvenance
    }
    expect(modulePackage.channel).toBe('stable')
    expect(modulePackage.version).toBe('0.1.0')
    expect(modulePackage.runtimeManifest).toBe('SIMULATOR_RUNTIME_MANIFEST.json')
    expect(modulePackage.dependencyMaterializationReport).toBe('SIMULATOR_DEPENDENCY_MATERIALIZATION.json')
    expect(modulePackage.runtimeDependencies).toContainEqual(expect.objectContaining({ id: 'node' }))
    expect(modulePackage.resourceDependencies).toContainEqual(expect.objectContaining({
      id: 'open-design-resources',
      delivery: 'bundled',
    }))
    expect(modulePackage.provenance).toMatchObject({
      schemaVersion: 'simulator-host-app-package-provenance-v0',
      platform: {
        os: process.platform,
        arch: process.arch,
        platformArch: `${process.platform}-${process.arch}`,
      },
      builder: {
        name: '@proma/electron',
        script: 'package-open-design-host-app.ts',
      },
      source: {
        id: 'open-design',
        package: {
          name: 'open-design',
          version: '0.1.0',
          packageManager: 'pnpm@10.33.2',
        },
      },
    })
    expect(Number.isNaN(Date.parse(modulePackage.provenance.generatedAt))).toBe(false)
    expect(modulePackage.provenance.builder.tools.bun).toEqual(expect.any(String))
    if (modulePackage.provenance.builder.git) {
      expect(modulePackage.provenance.builder.git).toEqual(expect.objectContaining({
        commit: expect.stringMatching(/^[a-f0-9]{40}$/),
        dirty: expect.any(Boolean),
      }))
    }
    expect(modulePackage.provenance.source.git).toBeUndefined()
    expect(modulePackage.provenance.warnings).toContain(
      'open-design git provenance unavailable; git command failed or source root is not a git repository',
    )
    expect(JSON.stringify(modulePackage.provenance)).not.toContain(openDesignRoot)

    expect(packageSizeReport).toMatchObject({
      schemaVersion: 'simulator-open-design-package-size-report-v0',
      dependencyMode: 'install-root-pnpm-prod-materialized',
      nodeModulesBundled: false,
      pnpmVirtualStoreProvidedByResourcePack: false,
      packageSymlinksProvidedByPackage: false,
    })
    expect(packageSizeReport.archive?.path).toBe(archivePath)
    expect(packageSizeReport.archive?.sizeBytes).toBe(installation?.sizeBytes)
    expect(packageSizeReport.totals.archiveSizeBytes).toBe(installation?.sizeBytes)
    expect(packageSizeReport.totals.totalDownloadSizeBytes).toBe(installation?.sizeBytes)
    expect(packageSizeReport.totals.sourceUncompressedBytes).toBeGreaterThan(0)
    expect(packageSizeReport.totals.generatedUncompressedBytes).toBeGreaterThan(0)
    expect(packageSizeReport.totals.resourcePackArchiveSizeBytes).toBe(0)
    expect(packageSizeReport.resourcePacks).toEqual([])
    expect(packageSizeReport.inputs).toContainEqual(expect.objectContaining({
      category: 'source-directory',
      relativePath: 'apps/web/.next',
    }))
    expect(packageSizeReport.inputs).toContainEqual(expect.objectContaining({
      category: 'generated-metadata',
      relativePath: 'SIMULATOR_MODULE_PACKAGE.json',
    }))
    expect(packageSizeReport.largestInputs.length).toBeGreaterThan(0)
  })

  test('Given externalized runtime node_modules When package CLI runs Then catalog and module package declare offline resource pack dependency mounts', async () => {
    const root = makeTempDir('proma-open-design-resource-pack-')
    const openDesignRoot = path.join(root, 'open-design')
    const outDir = path.join(root, 'out')
    createMinimalOpenDesignRoot(openDesignRoot)
    writeJson(path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/next/package.json'), {
      name: 'next',
      version: '16.2.6',
    })
    writeText(
      path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/next/dist/server/index.js'),
      'module.exports = {}\n',
    )
    writeText(
      path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/next/dist/server/index.js.map'),
      '{}\n',
    )
    writeText(
      path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/next/dist/server/index.d.ts'),
      'export {}\n',
    )
    writeText(
      path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/next/dist/server/index.d.mts'),
      'export {}\n',
    )
    writeText(
      path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/next/dist/server/index.d.cts'),
      'export {}\n',
    )
    writeText(
      path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/next/README.md'),
      '# Next\n',
    )
    writeText(
      path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/next/docs/guide.md'),
      '# Guide\n',
    )
    writeText(
      path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/next/CHANGELOG.md'),
      '# Changelog\n',
    )
    writeText(
      path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/next/LICENSE.md'),
      '# License\n',
    )
    writeText(
      path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/next/NOTICE.md'),
      '# Notice\n',
    )
    writeText(
      path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/next/COPYING.md'),
      '# Copying\n',
    )

    const result = await runPackageCli(openDesignRoot, outDir, ['--externalize-runtime-node-modules'])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')

    const archivePath = path.join(outDir, 'open-design-source-layout.zip')
    const catalogPath = path.join(outDir, 'host-app-catalog.open-design.json')
    const packageSizeReportPath = path.join(outDir, 'open-design-package-size-report.json')
    const catalog = JSON.parse(readFileSync(catalogPath, 'utf-8')) as {
      packages: Array<{
        installation: {
          sizeBytes: number
          resourceDependencies: ResourceDependencyMetadata[]
        }
      }>
    }
    const packageSizeReport = JSON.parse(readFileSync(packageSizeReportPath, 'utf-8')) as PackageSizeReport
    const modulePackage = JSON.parse(new AdmZip(archivePath)
      .readAsText('open-design/SIMULATOR_MODULE_PACKAGE.json')) as {
      resourceDependencies: ResourceDependencyMetadata[]
    }
    const catalogDependency = catalog.packages[0]?.installation.resourceDependencies
      .find((dependency) => dependency.id === 'open-design-runtime-node-modules')
    const moduleDependency = modulePackage.resourceDependencies
      .find((dependency) => dependency.id === 'open-design-runtime-node-modules')

    expect(catalogDependency).toMatchObject({
      id: 'open-design-runtime-node-modules',
      delivery: 'resource-pack',
      required: true,
      mounts: [
        {
          source: 'node_modules/.pnpm',
          target: 'node_modules/.pnpm',
          kind: 'symlink-directory',
        },
      ],
    })
    expect(catalogDependency?.downloadUrl).toMatch(/^file:\/\//)
    expect(catalogDependency?.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(catalogDependency?.sizeBytes).toBeGreaterThan(0)

    const resourcePackPath = fileURLToPath(catalogDependency?.downloadUrl ?? '')
    expect(existsSync(resourcePackPath)).toBe(true)
    expect(catalogDependency?.sha256).toBe(sha256File(resourcePackPath))
    expect(catalogDependency?.sizeBytes).toBe(readFileSync(resourcePackPath).byteLength)
    expect(packageSizeReport).toMatchObject({
      schemaVersion: 'simulator-open-design-package-size-report-v0',
      dependencyMode: 'install-root-pnpm-prod-materialized',
      nodeModulesBundled: false,
      pnpmVirtualStoreProvidedByResourcePack: true,
      packageSymlinksProvidedByPackage: false,
    })
    expect(packageSizeReport.archive?.sizeBytes).toBe(catalog.packages[0]?.installation.sizeBytes)
    expect(packageSizeReport.resourcePacks).toHaveLength(1)
    expect(packageSizeReport.resourcePacks[0]).toMatchObject({
      id: 'open-design-runtime-node-modules',
      path: resourcePackPath,
      sizeBytes: catalogDependency?.sizeBytes,
    })
    expect(packageSizeReport.totals.resourcePackArchiveSizeBytes).toBe(catalogDependency?.sizeBytes)
    expect(packageSizeReport.totals.totalDownloadSizeBytes)
      .toBe((catalog.packages[0]?.installation.sizeBytes ?? 0) + (catalogDependency?.sizeBytes ?? 0))
    expect(packageSizeReport.inputs).toContainEqual(expect.objectContaining({
      category: 'resource-pack',
      relativePath: 'open-design-runtime-node-modules',
      archiveSizeBytes: catalogDependency?.sizeBytes,
    }))
    const resourcePackEntries = new AdmZip(resourcePackPath).getEntries().map((entry) => entry.entryName)
    expect(resourcePackEntries).toContain(
      'open-design-runtime-node-modules/node_modules/.pnpm/next@16.2.6/node_modules/next/dist/server/index.js',
    )
    expect(resourcePackEntries).toContain(
      'open-design-runtime-node-modules/node_modules/.pnpm/next@16.2.6/node_modules/next/LICENSE.md',
    )
    expect(resourcePackEntries).toContain(
      'open-design-runtime-node-modules/node_modules/.pnpm/next@16.2.6/node_modules/next/NOTICE.md',
    )
    expect(resourcePackEntries).toContain(
      'open-design-runtime-node-modules/node_modules/.pnpm/next@16.2.6/node_modules/next/COPYING.md',
    )
    expect(resourcePackEntries).not.toContain(
      'open-design-runtime-node-modules/node_modules/.pnpm/next@16.2.6/node_modules/next/dist/server/index.js.map',
    )
    expect(resourcePackEntries).not.toContain(
      'open-design-runtime-node-modules/node_modules/.pnpm/next@16.2.6/node_modules/next/dist/server/index.d.ts',
    )
    expect(resourcePackEntries).not.toContain(
      'open-design-runtime-node-modules/node_modules/.pnpm/next@16.2.6/node_modules/next/dist/server/index.d.mts',
    )
    expect(resourcePackEntries).not.toContain(
      'open-design-runtime-node-modules/node_modules/.pnpm/next@16.2.6/node_modules/next/dist/server/index.d.cts',
    )
    expect(resourcePackEntries).not.toContain(
      'open-design-runtime-node-modules/node_modules/.pnpm/next@16.2.6/node_modules/next/README.md',
    )
    expect(resourcePackEntries).not.toContain(
      'open-design-runtime-node-modules/node_modules/.pnpm/next@16.2.6/node_modules/next/docs/guide.md',
    )
    expect(resourcePackEntries).not.toContain(
      'open-design-runtime-node-modules/node_modules/.pnpm/next@16.2.6/node_modules/next/CHANGELOG.md',
    )
    expect(moduleDependency).toEqual(catalogDependency)
  })

  test('Given linked externalized runtime node_modules When package CLI runs Then it writes offline package symlink metadata', async () => {
    const root = makeTempDir('proma-open-design-offline-links-')
    const openDesignRoot = path.join(root, 'open-design')
    const outDir = path.join(root, 'out')
    createMinimalOpenDesignRoot(openDesignRoot)
    writeJson(path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/next/package.json'), {
      name: 'next',
      version: '16.2.6',
    })
    createPackageNodeModulesSymlink(
      openDesignRoot,
      'apps/web',
      'next',
      '../../../node_modules/.pnpm/next@16.2.6/node_modules/next',
    )

    const result = await runPackageCli(openDesignRoot, outDir, [
      '--externalize-runtime-node-modules',
      '--link-runtime-node-modules',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')

    const archivePath = path.join(outDir, 'open-design-source-layout.zip')
    const packageSizeReportPath = path.join(outDir, 'open-design-package-size-report.json')
    const zip = new AdmZip(archivePath)
    const entries = zip.getEntries().map((entry) => entry.entryName)
    expect(entries).toContain('open-design/SIMULATOR_PACKAGE_SYMLINKS.json')
    const packageSizeReport = JSON.parse(readFileSync(packageSizeReportPath, 'utf-8')) as PackageSizeReport

    const symlinkManifest = JSON.parse(zip.readAsText('open-design/SIMULATOR_PACKAGE_SYMLINKS.json')) as {
      links: Array<{ path: string; target: string }>
    }
    expect(symlinkManifest.links).toContainEqual({
      path: 'apps/web/node_modules/next',
      target: '../../../node_modules/.pnpm/next@16.2.6/node_modules/next',
    })

    const dependencyMaterializationReport = JSON.parse(
      zip.readAsText('open-design/SIMULATOR_DEPENDENCY_MATERIALIZATION.json'),
    ) as {
      status: string
      nodeModulesBundled: boolean
      pnpmVirtualStoreProvidedByResourcePack: boolean
    }
    expect(dependencyMaterializationReport).toMatchObject({
      status: 'provided-by-resource-pack',
      nodeModulesBundled: true,
      pnpmVirtualStoreProvidedByResourcePack: true,
    })
    expect(packageSizeReport).toMatchObject({
      nodeModulesBundled: true,
      pnpmVirtualStoreProvidedByResourcePack: true,
      packageSymlinksProvidedByPackage: true,
    })
  })

  test('Given OpenDesign web declares unused runtime dependencies When package CLI runs Then runtime pack and package links prune them', async () => {
    const root = makeTempDir('proma-open-design-prune-lucide-')
    const openDesignRoot = path.join(root, 'open-design')
    const outDir = path.join(root, 'out')
    createMinimalOpenDesignRoot(openDesignRoot)
    writeJson(path.join(openDesignRoot, 'apps/web/package.json'), {
      name: '@open-design/web',
      dependencies: {
        'lucide-react': '1.16.0',
        next: '16.2.6',
        openai: '6.38.0',
        'posthog-js': '1.374.2',
        react: '18.3.1',
      },
    })
    writeJson(
      path.join(openDesignRoot, 'node_modules/.pnpm/lucide-react@1.16.0_react@18.3.1/node_modules/lucide-react/package.json'),
      {
        name: 'lucide-react',
        version: '1.16.0',
      },
    )
    writeText(
      path.join(openDesignRoot, 'node_modules/.pnpm/lucide-react@1.16.0_react@18.3.1/node_modules/lucide-react/dist/icons.js'),
      'export const Monitor = null\n',
    )
    writeJson(path.join(openDesignRoot, 'node_modules/.pnpm/openai@6.38.0/node_modules/openai/package.json'), {
      name: 'openai',
      version: '6.38.0',
    })
    writeText(
      path.join(openDesignRoot, 'node_modules/.pnpm/openai@6.38.0/node_modules/openai/index.mjs'),
      'export default class OpenAI {}\n',
    )
    writeJson(path.join(openDesignRoot, 'node_modules/.pnpm/posthog-js@1.374.2/node_modules/posthog-js/package.json'), {
      name: 'posthog-js',
      version: '1.374.2',
    })
    writeText(
      path.join(openDesignRoot, 'node_modules/.pnpm/posthog-js@1.374.2/node_modules/posthog-js/dist/module.js'),
      'export default { init() {} }\n',
    )
    writeJson(path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/next/package.json'), {
      name: 'next',
      version: '16.2.6',
    })
    writeText(
      path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/next/dist/server/index.js'),
      'module.exports = {}\n',
    )
    createPackageNodeModulesSymlink(
      openDesignRoot,
      'apps/web',
      'next',
      '../../../node_modules/.pnpm/next@16.2.6/node_modules/next',
    )
    createPackageNodeModulesSymlink(
      openDesignRoot,
      'apps/web',
      'lucide-react',
      '../../../node_modules/.pnpm/lucide-react@1.16.0_react@18.3.1/node_modules/lucide-react',
    )
    createPackageNodeModulesSymlink(
      openDesignRoot,
      'apps/web',
      'openai',
      '../../../node_modules/.pnpm/openai@6.38.0/node_modules/openai',
    )
    createPackageNodeModulesSymlink(
      openDesignRoot,
      'apps/web',
      'posthog-js',
      '../../../node_modules/.pnpm/posthog-js@1.374.2/node_modules/posthog-js',
    )

    const result = await runPackageCli(openDesignRoot, outDir, [
      '--externalize-runtime-node-modules',
      '--link-runtime-node-modules',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')

    const archivePath = path.join(outDir, 'open-design-source-layout.zip')
    const archiveZip = new AdmZip(archivePath)
    const packagedWebPackage = JSON.parse(archiveZip.readAsText('open-design/apps/web/package.json')) as {
      dependencies?: Record<string, string>
    }
    expect(packagedWebPackage.dependencies).not.toHaveProperty('lucide-react')
    expect(packagedWebPackage.dependencies).not.toHaveProperty('openai')
    expect(packagedWebPackage.dependencies).not.toHaveProperty('posthog-js')

    const packageSymlinks = JSON.parse(archiveZip.readAsText('open-design/SIMULATOR_PACKAGE_SYMLINKS.json')) as {
      links: Array<{ path: string; target: string }>
    }
    expect(packageSymlinks.links).not.toContainEqual({
      path: 'apps/web/node_modules/lucide-react',
      target: '../../../node_modules/.pnpm/lucide-react@1.16.0_react@18.3.1/node_modules/lucide-react',
    })
    expect(packageSymlinks.links).not.toContainEqual({
      path: 'apps/web/node_modules/openai',
      target: '../../../node_modules/.pnpm/openai@6.38.0/node_modules/openai',
    })
    expect(packageSymlinks.links).not.toContainEqual({
      path: 'apps/web/node_modules/posthog-js',
      target: '../../../node_modules/.pnpm/posthog-js@1.374.2/node_modules/posthog-js',
    })

    const catalog = JSON.parse(readFileSync(path.join(outDir, 'host-app-catalog.open-design.json'), 'utf-8')) as {
      packages: Array<{
        installation: {
          resourceDependencies: ResourceDependencyMetadata[]
        }
      }>
    }
    const runtimeNodeModulesDependency = catalog.packages[0]?.installation.resourceDependencies
      .find((dependency) => dependency.id === 'open-design-runtime-node-modules')
    const resourcePackPath = fileURLToPath(runtimeNodeModulesDependency?.downloadUrl ?? '')
    const resourcePackEntries = new AdmZip(resourcePackPath).getEntries().map((entry) => entry.entryName)
    expect(resourcePackEntries).toContain(
      'open-design-runtime-node-modules/node_modules/.pnpm/next@16.2.6/node_modules/next/package.json',
    )
    expect(resourcePackEntries.some((entryName) => entryName.includes('/lucide-react@'))).toBe(false)
    expect(resourcePackEntries.some((entryName) => entryName.includes('/node_modules/lucide-react/'))).toBe(false)
    expect(resourcePackEntries.some((entryName) => entryName.includes('/openai@'))).toBe(false)
    expect(resourcePackEntries.some((entryName) => entryName.includes('/node_modules/openai/'))).toBe(false)
    expect(resourcePackEntries.some((entryName) => entryName.includes('/posthog-js@'))).toBe(false)
    expect(resourcePackEntries.some((entryName) => entryName.includes('/node_modules/posthog-js/'))).toBe(false)
  })

  test('Given linked runtime package with pnpm symlinked transitive dependency When package CLI runs Then resource pack includes recursive store target and symlink metadata', async () => {
    const root = realpathSync(makeTempDir('proma-open-design-recursive-runtime-deps-'))
    const openDesignRoot = path.join(root, 'open-design')
    const outDir = path.join(root, 'out')
    createMinimalOpenDesignRoot(openDesignRoot)
    writeJson(path.join(openDesignRoot, 'apps/web/package.json'), {
      name: '@open-design/web',
      dependencies: {
        chokidar: '4.0.3',
      },
    })
    writeJson(path.join(openDesignRoot, 'node_modules/.pnpm/chokidar@4.0.3/node_modules/chokidar/package.json'), {
      name: 'chokidar',
      version: '4.0.3',
      dependencies: {
        readdirp: '4.1.2',
      },
      optionalDependencies: {
        readdirp: '4.1.2',
      },
    })
    writeJson(path.join(openDesignRoot, 'node_modules/.pnpm/readdirp@4.1.2/node_modules/readdirp/package.json'), {
      name: 'readdirp',
      version: '4.1.2',
    })
    createPackageNodeModulesSymlink(
      openDesignRoot,
      'apps/web',
      'chokidar',
      '../../../node_modules/.pnpm/chokidar@4.0.3/node_modules/chokidar',
    )
    createPackageNodeModulesSymlink(
      openDesignRoot,
      'node_modules/.pnpm/chokidar@4.0.3',
      'readdirp',
      '../../readdirp@4.1.2/node_modules/readdirp',
    )

    const result = await runPackageCli(openDesignRoot, outDir, [
      '--externalize-runtime-node-modules',
      '--link-runtime-node-modules',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')

    const catalogPath = path.join(outDir, 'host-app-catalog.open-design.json')
    const catalog = JSON.parse(readFileSync(catalogPath, 'utf-8')) as {
      packages: Array<{
        installation: {
          resourceDependencies: ResourceDependencyMetadata[]
        }
      }>
    }
    const runtimeNodeModulesDependency = catalog.packages[0]?.installation.resourceDependencies
      .find((dependency) => dependency.id === 'open-design-runtime-node-modules')
    const resourcePackPath = fileURLToPath(runtimeNodeModulesDependency?.downloadUrl ?? '')
    const resourcePack = new AdmZip(resourcePackPath)
    const resourcePackEntries = resourcePack.getEntries().map((entry) => entry.entryName)

    expect(resourcePackEntries).toContain(
      'open-design-runtime-node-modules/node_modules/.pnpm/readdirp@4.1.2/node_modules/readdirp/package.json',
    )

    const resourceSymlinkManifest = JSON.parse(
      resourcePack.readAsText('open-design-runtime-node-modules/RESOURCE_PACK_SYMLINKS.json'),
    ) as {
      links: Array<{ path: string; target: string }>
    }
    expect(resourceSymlinkManifest.links).toContainEqual({
      path: 'node_modules/.pnpm/chokidar@4.0.3/node_modules/readdirp',
      target: '../../readdirp@4.1.2/node_modules/readdirp',
    })
  })

  test('Given linked runtime package with optional test peer When package CLI runs Then resource pack keeps runtime peers and skips test peers', async () => {
    const root = realpathSync(makeTempDir('proma-open-design-runtime-peer-pruning-'))
    const openDesignRoot = path.join(root, 'open-design')
    const outDir = path.join(root, 'out')
    createMinimalOpenDesignRoot(openDesignRoot)
    writeJson(path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/next/package.json'), {
      name: 'next',
      version: '16.2.6',
      peerDependencies: {
        '@playwright/test': '^1.60.0',
        react: '^18.3.1',
      },
    })
    writeJson(path.join(openDesignRoot, 'node_modules/.pnpm/react@18.3.1/node_modules/react/package.json'), {
      name: 'react',
      version: '18.3.1',
    })
    writeJson(path.join(openDesignRoot, 'node_modules/.pnpm/@playwright+test@1.60.0/node_modules/@playwright/test/package.json'), {
      name: '@playwright/test',
      version: '1.60.0',
    })
    createPackageNodeModulesSymlink(
      openDesignRoot,
      'apps/web',
      'next',
      '../../../node_modules/.pnpm/next@16.2.6/node_modules/next',
    )
    createPackageNodeModulesSymlink(
      openDesignRoot,
      'node_modules/.pnpm/next@16.2.6',
      'react',
      '../../react@18.3.1/node_modules/react',
    )
    createPackageNodeModulesSymlink(
      openDesignRoot,
      'node_modules/.pnpm/next@16.2.6',
      '@playwright/test',
      '../../../@playwright+test@1.60.0/node_modules/@playwright/test',
    )

    const result = await runPackageCli(openDesignRoot, outDir, [
      '--externalize-runtime-node-modules',
      '--link-runtime-node-modules',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')

    const catalog = JSON.parse(readFileSync(path.join(outDir, 'host-app-catalog.open-design.json'), 'utf-8')) as {
      packages: Array<{
        installation: {
          resourceDependencies: ResourceDependencyMetadata[]
        }
      }>
    }
    const runtimeNodeModulesDependency = catalog.packages[0]?.installation.resourceDependencies
      .find((dependency) => dependency.id === 'open-design-runtime-node-modules')
    const resourcePackPath = fileURLToPath(runtimeNodeModulesDependency?.downloadUrl ?? '')
    const resourcePack = new AdmZip(resourcePackPath)
    const resourcePackEntries = resourcePack.getEntries().map((entry) => entry.entryName)

    expect(resourcePackEntries).toContain(
      'open-design-runtime-node-modules/node_modules/.pnpm/react@18.3.1/node_modules/react/package.json',
    )
    expect(resourcePackEntries).not.toContain(
      'open-design-runtime-node-modules/node_modules/.pnpm/@playwright+test@1.60.0/node_modules/@playwright/test/package.json',
    )

    const resourceSymlinkManifest = JSON.parse(
      resourcePack.readAsText('open-design-runtime-node-modules/RESOURCE_PACK_SYMLINKS.json'),
    ) as {
      links: Array<{ path: string; target: string }>
    }
    expect(resourceSymlinkManifest.links).toContainEqual({
      path: 'node_modules/.pnpm/next@16.2.6/node_modules/react',
      target: '../../react@18.3.1/node_modules/react',
    })
    expect(resourceSymlinkManifest.links).not.toContainEqual({
      path: 'node_modules/.pnpm/next@16.2.6/node_modules/@playwright/test',
      target: '../../../@playwright+test@1.60.0/node_modules/@playwright/test',
    })
  })

  test('Given node-pty runtime package When package CLI runs Then runtime pack keeps only target platform payloads', async () => {
    const root = realpathSync(makeTempDir('proma-open-design-node-pty-platform-pruning-'))
    const openDesignRoot = path.join(root, 'open-design')
    const outDir = path.join(root, 'out')
    const targetPrebuild = `${process.platform}-${process.arch}`
    const otherPrebuild = targetPrebuild === 'darwin-arm64' ? 'darwin-x64' : 'darwin-arm64'
    createMinimalOpenDesignRoot(openDesignRoot)
    writeJson(path.join(openDesignRoot, 'apps/daemon/package.json'), {
      name: '@open-design/daemon',
      dependencies: {
        'node-pty': '1.1.0',
      },
    })
    writeJson(path.join(openDesignRoot, 'node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/package.json'), {
      name: 'node-pty',
      version: '1.1.0',
    })
    writeText(
      path.join(openDesignRoot, `node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/prebuilds/${targetPrebuild}/pty.node`),
      'target native payload\n',
    )
    writeText(
      path.join(openDesignRoot, `node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/prebuilds/${targetPrebuild}/spawn-helper`),
      'target helper\n',
    )
    writeText(
      path.join(openDesignRoot, `node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/prebuilds/${otherPrebuild}/pty.node`),
      'other native payload\n',
    )
    writeText(
      path.join(openDesignRoot, 'node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/prebuilds/win32-x64/conpty.pdb'),
      'windows debug payload\n',
    )
    writeText(
      path.join(openDesignRoot, 'node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/third_party/conpty/1.0/win10-x64/OpenConsole.exe'),
      'windows conpty payload\n',
    )
    writeText(
      path.join(openDesignRoot, 'node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/deps/winpty/src/libwinpty/winpty.cc'),
      'windows source payload\n',
    )
    createPackageNodeModulesSymlink(
      openDesignRoot,
      'apps/daemon',
      'node-pty',
      '../../../node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty',
    )

    const result = await runPackageCli(openDesignRoot, outDir, [
      '--externalize-runtime-node-modules',
      '--link-runtime-node-modules',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')

    const catalog = JSON.parse(readFileSync(path.join(outDir, 'host-app-catalog.open-design.json'), 'utf-8')) as {
      packages: Array<{
        installation: {
          resourceDependencies: ResourceDependencyMetadata[]
        }
      }>
    }
    const runtimeNodeModulesDependency = catalog.packages[0]?.installation.resourceDependencies
      .find((dependency) => dependency.id === 'open-design-runtime-node-modules')
    const resourcePackPath = fileURLToPath(runtimeNodeModulesDependency?.downloadUrl ?? '')
    const resourcePackEntries = new AdmZip(resourcePackPath).getEntries().map((entry) => entry.entryName)

    expect(resourcePackEntries).toContain(
      `open-design-runtime-node-modules/node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/prebuilds/${targetPrebuild}/pty.node`,
    )
    expect(resourcePackEntries).toContain(
      `open-design-runtime-node-modules/node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/prebuilds/${targetPrebuild}/spawn-helper`,
    )
    expect(resourcePackEntries).not.toContain(
      `open-design-runtime-node-modules/node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/prebuilds/${otherPrebuild}/pty.node`,
    )
    expect(resourcePackEntries).not.toContain(
      'open-design-runtime-node-modules/node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/prebuilds/win32-x64/conpty.pdb',
    )
    if (process.platform !== 'win32') {
      expect(resourcePackEntries).not.toContain(
        'open-design-runtime-node-modules/node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/third_party/conpty/1.0/win10-x64/OpenConsole.exe',
      )
      expect(resourcePackEntries).not.toContain(
        'open-design-runtime-node-modules/node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/deps/winpty/src/libwinpty/winpty.cc',
      )
    }
  })

  test('Given minimal fake OpenDesign root When dry-run CLI runs Then it reports install-root materialization without writing artifacts', async () => {
    const root = makeTempDir('proma-open-design-dry-run-')
    const openDesignRoot = path.join(root, 'open-design')
    const outDir = path.join(root, 'out')
    createMinimalOpenDesignRoot(openDesignRoot)

    const result = await runPackageCli(openDesignRoot, outDir, ['--dry-run'])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(existsSync(path.join(outDir, 'open-design-source-layout.zip'))).toBe(false)
    expect(existsSync(path.join(outDir, 'host-app-catalog.open-design.json'))).toBe(false)

    const output = JSON.parse(result.stdout) as DryRunPackageOutput
    expect(output.runtimeManifest.standalone).toBe(true)
    expect(output.runtimeManifest.dependencyMode).toBe('install-root-pnpm-prod-materialized')
    expect(output.runtimeManifest.runtime.command).toEqual(['node', 'apps/packaged/dist/headless.mjs'])
    expect(output.runtimeManifest.runtime.node).toBe('~24')
    expect(output.runtimeManifest.runtime.packageManager).toBe('pnpm@10.33.2')
    expect(output.runtimeManifest.adapter).toEqual({
      type: 'open-design-sidecars',
      profile: 'packaged-headless',
      cwd: '.',
      readiness: 'reported-web-url',
    })
    expect(output.runtimeManifest.installRootManifests).toMatchObject({
      strategy: 'runtime-pruned-pnpm-workspace',
      status: 'prepared',
      installCommand: ['corepack', 'pnpm', 'install', '--prod', '--no-frozen-lockfile'],
    })
    expect(output.runtimeManifest.dependencyMaterialization).toMatchObject({
      strategy: 'runtime-pruned-pnpm-prod-install',
      status: 'requires-install-materialization',
      standaloneReady: true,
      installRoot: '.',
      nodeModulesBundled: false,
      isolatedInstallRootVerification: {
        installCommand: ['corepack', 'pnpm', 'install', '--prod', '--no-frozen-lockfile'],
        launchCommand: ['node', 'apps/packaged/dist/headless.mjs'],
      },
    })
    expect(output.runtimeManifest.dependencyMaterialization.knownNativeDependencies).toContain('node-pty')
    expect(output.runtimeManifest.standaloneReadiness).toMatchObject({
      status: 'ready-after-install-materialization',
      launchFromInstalledRoot: true,
      copyPlanReady: false,
      installRootContract: {
        cwd: '.',
        command: ['node', 'apps/packaged/dist/headless.mjs'],
        node: '~24',
        dependencyModeRequired: 'install-root-pnpm-prod-materialized',
      },
    })
    expect(output.runtimeManifest.standaloneReadiness.blockers).toEqual([])
    expect(output.runtimeManifest.standaloneReadiness.nextSteps.some((step) => /pnpm production install/i.test(step))).toBe(true)
    expect(output.runtimeManifest.unresolvedDependencies.externalNodeModulesRequired).toBe(false)
    expect(output.runtimeManifest.unresolvedDependencies.copyPlanReady).toBe(false)
    expect(output.runtimeManifest.unresolvedDependencies.reason).toContain('launch-ready after install-root dependency materialization')
    expect(output.runtimeManifest.unresolvedDependencies.reason).toContain('Direct runtime dependency layout:')
    expect(output.runtimeManifest.unresolvedDependencies.reason).toContain('Next steps:')
    expect(output.runtimeManifest.unresolvedDependencies.workspaceDependencies).toContain('@open-design/daemon')
    expect(output.runtimeManifest.unresolvedDependencies.externalDependencies).toContain('next')
    expect(output.runtimeManifestSummary.standalone).toBe(true)
    expect(output.runtimeManifestSummary.dependencyMode).toBe('install-root-pnpm-prod-materialized')
    expect(output.runtimeManifestSummary.externalDependencyCount).toBeGreaterThan(0)
    expect(output.runtimeManifestSummary.installRootManifestFileCount).toBeGreaterThan(0)
  })

  test('Given source root devDependencies and tools workspace When package CLI runs Then install-root metadata only reports runtime package dependencies', async () => {
    const root = makeTempDir('proma-open-design-pruned-runtime-')
    const openDesignRoot = path.join(root, 'open-design')
    const outDir = path.join(root, 'out')
    createMinimalOpenDesignRoot(openDesignRoot)
    writeJson(path.join(openDesignRoot, 'package.json'), {
      name: 'open-design',
      private: true,
      packageManager: 'pnpm@10.33.2',
      engines: { node: '~24' },
      devDependencies: {
        '@open-design/build-tools': 'workspace:*',
        '@playwright/test': '1.56.1',
        tsx: '4.21.0',
        typescript: '5.9.3',
      },
    })
    writeText(path.join(openDesignRoot, 'pnpm-workspace.yaml'), [
      'packages:',
      '  - apps/*',
      '  - packages/*',
      '  - tools/*',
      '',
    ].join('\n'))
    writeJson(path.join(openDesignRoot, 'tools/build-tools/package.json'), {
      name: '@open-design/build-tools',
      dependencies: {
        execa: '9.6.0',
        '@open-design/diagnostics': 'workspace:*',
      },
      devDependencies: {
        vitest: '3.2.4',
      },
    })

    const result = await runPackageCli(openDesignRoot, outDir)

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')

    const archivePath = path.join(outDir, 'open-design-source-layout.zip')
    const runtimeManifestPath = path.join(outDir, 'open-design-runtime-manifest.json')
    expect(existsSync(archivePath)).toBe(true)
    expect(existsSync(runtimeManifestPath)).toBe(true)

    const runtimeManifest = JSON.parse(readFileSync(runtimeManifestPath, 'utf-8')) as DryRunPackageOutput['runtimeManifest']
    const archiveRuntimeManifest = JSON.parse(new AdmZip(archivePath)
      .readAsText('open-design/SIMULATOR_RUNTIME_MANIFEST.json')) as DryRunPackageOutput['runtimeManifest']
    const dependencyLayout = runtimeManifest.dependencyLayout
    const materializationPlan = dependencyLayout.copyPlan.materializationPlan
    const sourceOnlyDependencies = [
      '@open-design/build-tools',
      '@open-design/diagnostics',
      '@playwright/test',
      'execa',
      'tsx',
      'typescript',
      'vitest',
    ]

    expect(archiveRuntimeManifest).toEqual(runtimeManifest)
    expect(runtimeManifest.packageManifests.map((manifest) => manifest.relativePath).sort()).toEqual([
      'apps/packaged/package.json',
      'apps/web/package.json',
    ])
    expect(runtimeManifest.unresolvedDependencies.workspaceDependencies).toEqual([
      '@open-design/daemon',
      '@open-design/web',
    ])
    expect(runtimeManifest.unresolvedDependencies.externalDependencies).toEqual([
      'next',
      'react',
    ])
    expect(materializationPlan).toMatchObject({
      strategy: 'pruned-dereferenced-node-modules',
      installRootRelativePath: '.',
      nodeModulesRoot: 'node_modules',
    })
    expect(materializationPlan.directEntryPoints.map((entry) => entry.name).sort()).toEqual([
      '@open-design/daemon',
      '@open-design/web',
      'next',
      'react',
    ])

    const metadataDependencyNames = new Set([
      ...runtimeManifest.packageManifests.flatMap((manifest) => [
        manifest.name,
        ...manifest.dependencies,
        ...manifest.workspaceDependencies,
        ...manifest.externalDependencies,
      ]),
      ...dependencyLayout.dependencies.map((dependency) => dependency.name),
      ...dependencyLayout.copyPlan.entries.map((entry) => entry.name),
      ...materializationPlan.directEntryPoints.map((entry) => entry.name),
      ...materializationPlan.transitiveClosure.queue.flatMap((entry) => [
        entry.requestedBy,
        entry.dependencyName,
      ]),
      ...materializationPlan.blockedNativePackages.map((blockedPackage) => blockedPackage.name),
      ...runtimeManifest.unresolvedDependencies.workspaceDependencies,
      ...runtimeManifest.unresolvedDependencies.externalDependencies,
    ])

    for (const sourceOnlyDependency of sourceOnlyDependencies) {
      expect(metadataDependencyNames.has(sourceOnlyDependency)).toBe(false)
    }
  })

  test('Given fake OpenDesign root with pnpm symlinked dependency When dry-run CLI runs Then it reports non-portable layout and resolved-target copy plan', async () => {
    const root = makeTempDir('proma-open-design-layout-')
    const openDesignRoot = path.join(root, 'open-design')
    const outDir = path.join(root, 'out')
    createMinimalOpenDesignRoot(openDesignRoot)
    writeJson(path.join(openDesignRoot, 'package.json'), {
      name: 'open-design',
      private: true,
      packageManager: 'pnpm@10.33.2',
      engines: { node: '~24' },
      pnpm: { onlyBuiltDependencies: ['sharp'] },
    })
    writeJson(path.join(openDesignRoot, 'apps/web/package.json'), {
      name: '@open-design/web',
      dependencies: {
        '@lexical/react': '0.36.2',
        next: '16.2.6',
        react: '18.3.1',
      },
    })
    writeJson(path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/next/package.json'), {
      name: 'next',
      version: '16.2.6',
      dependencies: {
        'styled-jsx': '5.1.6',
      },
      optionalDependencies: {
        '@next/swc-darwin-arm64': '16.2.6',
        '@next/swc-linux-x64-gnu': '16.2.6',
      },
      peerDependencies: {
        react: '^18.2.0 || 19.0.0',
      },
    })
    writeJson(path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/styled-jsx/package.json'), {
      name: 'styled-jsx',
      version: '5.1.6',
    })
    writeJson(path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/@next/swc-darwin-arm64/package.json'), {
      name: '@next/swc-darwin-arm64',
      version: '16.2.6',
      scripts: {
        install: 'node install.js',
      },
    })
    writeJson(path.join(openDesignRoot, 'node_modules/.pnpm/@lexical+react@0.36.2/node_modules/@lexical/react/package.json'), {
      name: '@lexical/react',
      version: '0.36.2',
      dependencies: {
        lexical: '0.36.2',
      },
    })
    writeJson(path.join(openDesignRoot, 'node_modules/.pnpm/@lexical+react@0.36.2/node_modules/lexical/package.json'), {
      name: 'lexical',
      version: '0.36.2',
    })
    createPackageNodeModulesSymlink(
      openDesignRoot,
      'apps/web',
      'next',
      '../../../node_modules/.pnpm/next@16.2.6/node_modules/next',
    )
    createPackageNodeModulesSymlink(
      openDesignRoot,
      'apps/web',
      '@lexical/react',
      '../../../../node_modules/.pnpm/@lexical+react@0.36.2/node_modules/@lexical/react',
    )

    const result = await runPackageCli(openDesignRoot, outDir, ['--dry-run'])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(existsSync(path.join(outDir, 'open-design-source-layout.zip'))).toBe(false)
    expect(existsSync(path.join(outDir, 'host-app-catalog.open-design.json'))).toBe(false)

    const output = JSON.parse(result.stdout) as DryRunPackageOutput
    const dependencyLayout = output.runtimeManifest.dependencyLayout
    const standaloneReadiness = output.runtimeManifest.standaloneReadiness
    const unresolvedDependencies = output.runtimeManifest.unresolvedDependencies
    const copyPlan = dependencyLayout.copyPlan
    const nextDependency = dependencyLayout.dependencies.find((dependency) => dependency.name === 'next')
    const nextCopyPlanEntry = copyPlan.entries.find((entry) => entry.name === 'next')
    const materializationPlan = copyPlan.materializationPlan
    const nextEntryPoint = materializationPlan.directEntryPoints.find((entry) => entry.name === 'next')
    const styledJsxQueueEntry = materializationPlan.transitiveClosure.queue
      .find((entry) => entry.dependencyName === 'styled-jsx')
    const darwinSwcQueueEntry = materializationPlan.transitiveClosure.queue
      .find((entry) => entry.dependencyName === '@next/swc-darwin-arm64')
    const linuxSwcQueueEntry = materializationPlan.transitiveClosure.queue
      .find((entry) => entry.dependencyName === '@next/swc-linux-x64-gnu')
    const reactPeerQueueEntry = materializationPlan.transitiveClosure.queue
      .find((entry) => entry.dependencyName === 'react')
    const lexicalQueueEntry = materializationPlan.transitiveClosure.queue
      .find((entry) => entry.requestedBy === '@lexical/react' && entry.dependencyName === 'lexical')

    expect(dependencyLayout.portable).toBe(false)
    expect(dependencyLayout.symlinkDependencyCount).toBeGreaterThan(0)
    expect(dependencyLayout.nonPortableReasons.some((reason) => /symlink/i.test(reason))).toBe(true)
    expect(dependencyLayout.nonPortableReasons.some((reason) => /pnpm|\.pnpm/i.test(reason))).toBe(true)
    expect(nextDependency).toMatchObject({
      name: 'next',
      linkType: 'symlink',
      linkTarget: '../../../node_modules/.pnpm/next@16.2.6/node_modules/next',
    })
    expect(copyPlan.mode).toBe('dereference-pnpm-symlinks')
    expect(copyPlan.ready).toBe(false)
    expect(copyPlan.reason).toMatch(/transitive/i)
    expect(copyPlan.reason).toMatch(/native/i)
    expect(copyPlan.reason).toMatch(/verify/i)
    expect(copyPlan.blockedBy.some((reason) => /transitive/i.test(reason))).toBe(true)
    expect(copyPlan.blockedBy.some((reason) => /native/i.test(reason) && /verif/i.test(reason))).toBe(true)
    expect(copyPlan.uniqueSourceCount).toBeGreaterThan(0)
    expect(standaloneReadiness.status).toBe('ready-after-install-materialization')
    expect(standaloneReadiness.launchFromInstalledRoot).toBe(true)
    expect(standaloneReadiness.copyPlanReady).toBe(false)
    expect(standaloneReadiness.blockers).toEqual([])
    expect(standaloneReadiness.nextSteps.some((step) => /pnpm production install/i.test(step))).toBe(true)
    expect(unresolvedDependencies.copyPlanReady).toBe(false)
    expect(unresolvedDependencies.blockedBy).toEqual(standaloneReadiness.blockers)
    expect(unresolvedDependencies.nextSteps).toEqual(standaloneReadiness.nextSteps)
    expect(unresolvedDependencies.externalNodeModulesRequired).toBe(false)
    expect(unresolvedDependencies.reason).toContain('Copy plan readiness: not used for first-stage materialization')
    expect(unresolvedDependencies.reason).toContain('Blockers:')
    expect(unresolvedDependencies.reason).toContain('none after install materialization')
    expect(nextCopyPlanEntry).toMatchObject({
      name: 'next',
      sourcePath: 'node_modules/.pnpm/next@16.2.6/node_modules/next',
      destinationPath: 'apps/web/node_modules/next',
      sourceKind: 'pnpm-store',
      linkPath: 'apps/web/node_modules/next',
      originalLinkTarget: '../../../node_modules/.pnpm/next@16.2.6/node_modules/next',
    })
    expect(nextCopyPlanEntry?.sourcePath).not.toBe(nextCopyPlanEntry?.linkPath)
    expect(nextCopyPlanEntry?.sourcePath).not.toBe('apps/web/node_modules/next')
    expect(materializationPlan).toMatchObject({
      strategy: 'pruned-dereferenced-node-modules',
      status: 'blocked',
      installRootRelativePath: '.',
      nodeModulesRoot: 'node_modules',
    })
    expect(nextEntryPoint).toMatchObject({
      requestedBy: '@open-design/web',
      requestedByPath: 'apps/web/package.json',
      name: 'next',
      sourcePath: 'node_modules/.pnpm/next@16.2.6/node_modules/next',
      destinationPath: 'apps/web/node_modules/next',
      sourceKind: 'pnpm-store',
    })
    expect(materializationPlan.transitiveClosure).toMatchObject({
      status: 'blocked',
      traversalFields: ['dependencies', 'optionalDependencies', 'peerDependencies'],
    })
    expect(materializationPlan.transitiveClosure.entryPointCount).toBe(copyPlan.entries.length)
    expect(materializationPlan.transitiveClosure.dependencyNameCount).toBeGreaterThanOrEqual(4)
    expect(materializationPlan.transitiveClosure.resolvedPackageCount).toBeGreaterThanOrEqual(2)
    expect(materializationPlan.transitiveClosure.unresolvedPackageCount).toBeGreaterThanOrEqual(1)
    expect(styledJsxQueueEntry).toMatchObject({
      requestedBy: 'next',
      requestedByPath: 'node_modules/.pnpm/next@16.2.6/node_modules/next',
      dependencyName: 'styled-jsx',
      dependencyRange: '5.1.6',
      resolvedPath: 'node_modules/.pnpm/next@16.2.6/node_modules/styled-jsx',
      destinationPath: 'apps/web/node_modules/styled-jsx',
      status: 'resolved',
      sourceKind: 'pnpm-store',
    })
    expect(darwinSwcQueueEntry).toMatchObject({
      dependencyName: '@next/swc-darwin-arm64',
      resolvedPath: 'node_modules/.pnpm/next@16.2.6/node_modules/@next/swc-darwin-arm64',
      destinationPath: 'apps/web/node_modules/@next/swc-darwin-arm64',
      status: 'resolved',
    })
    expect(linuxSwcQueueEntry).toMatchObject({
      dependencyName: '@next/swc-linux-x64-gnu',
      destinationPath: 'apps/web/node_modules/@next/swc-linux-x64-gnu',
      status: 'unresolved',
      sourceKind: 'missing',
    })
    expect(reactPeerQueueEntry).toMatchObject({
      dependencyName: 'react',
      status: 'skipped-peer',
      sourceKind: 'peer-dependency',
    })
    expect(lexicalQueueEntry).toMatchObject({
      requestedBy: '@lexical/react',
      dependencyName: 'lexical',
      resolvedPath: 'node_modules/.pnpm/@lexical+react@0.36.2/node_modules/lexical',
      destinationPath: 'apps/web/node_modules/lexical',
      status: 'resolved',
    })
    expect(materializationPlan.blockedNativePackages).toContainEqual(expect.objectContaining({
      name: '@next/swc-darwin-arm64',
      packagePath: 'node_modules/.pnpm/next@16.2.6/node_modules/@next/swc-darwin-arm64',
      requestedBy: ['next'],
    }))
    expect(materializationPlan.blockedNativePackages).toContainEqual(expect.objectContaining({
      name: 'sharp',
    }))
    expect(materializationPlan.isolatedInstallRootVerification.commands).toContainEqual({
      id: 'launch-packaged-headless-from-isolated-root',
      cwd: '<isolated-install-root>/open-design',
      command: ['node', 'apps/packaged/dist/headless.mjs'],
      node: '~24',
      environment: {
        NODE_ENV: 'production',
        NODE_PATH: '',
      },
      purpose: expect.stringMatching(/source checkout node_modules/i),
    })
    expect(materializationPlan.checklist).toContainEqual(expect.objectContaining({
      id: 'materialize-transitive-closure',
      status: 'blocked',
      dependsOn: ['materialize-direct-entry-points'],
    }))
    expect(materializationPlan.checklist).toContainEqual(expect.objectContaining({
      id: 'verify-native-packages',
      status: 'blocked',
      dependsOn: ['materialize-transitive-closure'],
    }))
    expect(materializationPlan.checklist).toContainEqual(expect.objectContaining({
      id: 'launch-from-isolated-install-root',
      status: 'blocked',
      command: ['node', 'apps/packaged/dist/headless.mjs'],
      dependsOn: ['verify-native-packages'],
    }))
  })
})

async function runPackageCli(
  openDesignRoot: string,
  outDir: string,
  extraArgs: string[] = [],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([
    process.execPath,
    scriptPath,
    '--open-design-root',
    openDesignRoot,
    '--out-dir',
    outDir,
    ...extraArgs,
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

function createMinimalOpenDesignRoot(openDesignRoot: string): void {
  writeText(path.join(openDesignRoot, 'LICENSE'), 'OpenDesign license fixture\n')
  writeJson(path.join(openDesignRoot, 'package.json'), {
    name: 'open-design',
    version: '0.1.0',
    private: true,
    packageManager: 'pnpm@10.33.2',
    engines: { node: '~24' },
  })
  writeText(path.join(openDesignRoot, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  writeText(path.join(openDesignRoot, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n  - packages/*\n')
  writeJson(path.join(openDesignRoot, 'apps/packaged/package.json'), {
    name: '@open-design/packaged',
    dependencies: {
      '@open-design/daemon': 'workspace:*',
      '@open-design/web': 'workspace:*',
    },
  })
  writeJson(path.join(openDesignRoot, 'apps/web/package.json'), {
    name: '@open-design/web',
    dependencies: {
      next: '16.2.6',
      react: '18.3.1',
    },
  })
  writeText(path.join(openDesignRoot, 'apps/daemon/bin/od.mjs'), 'export {}\n')

  for (const artifact of OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS) {
    if (artifact === 'apps/web/.next/static') {
      writeText(path.join(openDesignRoot, artifact, 'chunks/app.js'), 'console.log("static fixture")\n')
      continue
    }
    writeText(path.join(openDesignRoot, artifact), `fixture marker: ${artifact}\n`)
  }
}

function createPackageNodeModulesSymlink(
  openDesignRoot: string,
  packageDirectory: string,
  dependencyName: string,
  target: string,
): void {
  const linkPath = path.join(openDesignRoot, packageDirectory, 'node_modules', ...dependencyName.split('/'))
  mkdirSync(path.dirname(linkPath), { recursive: true })
  symlinkSync(target, linkPath, 'dir')
}

function writeJson(filePath: string, value: unknown): void {
  writeText(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf-8')
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}
