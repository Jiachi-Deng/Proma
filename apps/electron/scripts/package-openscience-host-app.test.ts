import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'

const scriptPath = path.join(import.meta.dir, 'package-openscience-host-app.ts')
const tempDirs: string[] = []

type DryRunPackageOutput = {
  packageSizeReport: PackageSizeReport
  runtimeManifest: {
    runtime: {
      command: string[]
      packageManager: string | null
      bun: string | null
    }
    adapter: {
      type: string
      profile: string
      readiness: {
        source: string
        pattern: string
        acceptedHosts: string[]
        runtimeFields: {
          url: string
          port: string
        }
        uiUrl: string
        healthUrlTemplate: string
      }
    }
    health: {
      type: string
      urlTemplate: string
      usesReportedUrl: boolean
    }
    requiredArtifactGroups: Array<{
      role: string
      requiredArtifacts: string[]
    }>
    requiredArtifacts: string[]
    packageInputs: {
      installSupportDirectories: string[]
      materializedWorkspaceDirectories: string[]
    }
    dependencyMaterialization: DependencyMaterializationReport
    launchReadyContract: {
      launchReady: boolean
      status: string
      installRoot: string
      cwd: string
      command: string[]
      adapterType: string
      profile: string
      healthUrlTemplate: string
      blockedBy: string[]
      requiredBeforeStart: string[]
    }
    standaloneBlockers: {
      standaloneReady: boolean
      blockers: Array<{
        id: string
        severity: string
        evidence: string[]
        requiredBeforeStandalone: string[]
      }>
    }
    unresolvedDependencies: {
      externalBunWorkspaceRequired: boolean
      workspaceDependencies: string[]
      externalDependencies: string[]
    }
  }
  runtimeManifestSummary: {
    dependencyMode: string
    standalone: boolean
    launchReady: boolean
    nodeModulesBundled: boolean
    materializedWorkspacePackageCount: number
    missingWorkspacePackageCount: number
    standaloneBlockerCount: number
    requiredArtifactGroupCount: number
    reportedUrlSource: string
    healthUrlTemplate: string
    packageInputCount: number
    largestPackageInput: string | null
    sizeBudgetWarningCount: number
  }
}

type PackageSizeReport = {
  schemaVersion: string
  dependencyMode: string
  nodeModulesBundled: boolean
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
  sizeBudgetWarnings: Array<{
    id: string
    severity: string
    message: string
  }>
}

type DependencyMaterializationReport = {
  strategy: string
  status: string
  workspacePackageSourcesBundled: boolean
  nodeModulesBundled: boolean
  nodeModulesBundleMode: string
  nodeModulesProvidedByResourcePack?: boolean
  nodeModulesResourcePackId?: string
  materializedWorkspacePackages: Array<{
    name: string
    packageDirectory: string
    requestedBy: string[]
    workspaceDependencies: string[]
    externalDependencies: string[]
  }>
  missingWorkspacePackages: Array<{
    name: string
    requestedBy: string[]
  }>
  unresolvedExternalDependencies: string[]
  lockfiles: Array<{
    relativePath: string
    present: boolean
  }>
  bunfigFiles: Array<{
    relativePath: string
    present: boolean
  }>
  installSupportDirectories: Array<{
    relativePath: string
    present: boolean
  }>
  resolvedSymlinkFiles: string[]
  detectedNodeModulesPaths: string[]
  isolatedInstallRootVerification: {
    installCommand: string[]
    serveCommand: string[]
    requiredBeforeStandalone: string[]
  }
}

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

describe('OpenScience host app package builder', () => {
  test('Given OpenScience required artifacts are missing When package CLI runs Then it fails with missing artifact details', async () => {
    const root = makeTempDir('proma-openscience-missing-')
    const openScienceRoot = path.join(root, 'openscience')
    const outDir = path.join(root, 'out')
    writeJson(path.join(openScienceRoot, 'package.json'), { name: '@synsci/monorepo', private: true })

    const result = await runPackageCli(openScienceRoot, outDir)

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('OpenScience downloadable module artifacts are missing.')
    expect(result.stderr).toContain('Missing:')
    expect(result.stderr).toContain('backend/cli/src/index.ts')
    expect(existsSync(path.join(outDir, 'openscience-source-layout.zip'))).toBe(false)
    expect(existsSync(path.join(outDir, 'host-app-catalog.openscience.json'))).toBe(false)
  })

  test('Given OpenScience root NOTICE is missing When package CLI runs Then it refuses to build a module archive', async () => {
    const root = makeTempDir('proma-openscience-missing-notice-')
    const openScienceRoot = path.join(root, 'openscience')
    const outDir = path.join(root, 'out')
    createMinimalOpenScienceRoot(openScienceRoot)
    rmSync(path.join(openScienceRoot, 'NOTICE'))

    const result = await runPackageCli(openScienceRoot, outDir)

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('Missing: NOTICE')
    expect(existsSync(path.join(outDir, 'openscience-source-layout.zip'))).toBe(false)
  })

  test('Given minimal fake OpenScience root with required artifacts When package CLI runs Then it writes catalog, runtime manifest, and source-layout zip', async () => {
    const root = makeTempDir('proma-openscience-package-')
    const openScienceRoot = path.join(root, 'openscience')
    const outDir = path.join(root, 'out')
    createMinimalOpenScienceRoot(openScienceRoot)

    const result = await runPackageCli(openScienceRoot, outDir)

    const archivePath = path.join(outDir, 'openscience-source-layout.zip')
    const catalogPath = path.join(outDir, 'host-app-catalog.openscience.json')
    const dependencyMaterializationReportPath = path.join(outDir, 'openscience-dependency-materialization-report.json')
    const packageSizeReportPath = path.join(outDir, 'openscience-package-size-report.json')
    const runtimeManifestPath = path.join(outDir, 'openscience-runtime-manifest.json')
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(existsSync(archivePath)).toBe(true)
    expect(existsSync(catalogPath)).toBe(true)
    expect(existsSync(dependencyMaterializationReportPath)).toBe(true)
    expect(existsSync(packageSizeReportPath)).toBe(true)
    expect(existsSync(runtimeManifestPath)).toBe(true)

    const catalog = JSON.parse(readFileSync(catalogPath, 'utf-8')) as {
      packages: Array<{
        id: string
        installation: {
          source: string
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
    expect(catalog.packages[0]?.id).toBe('openscience')
    expect(installation?.source).toBe('downloadable')
    expect(installation?.channel).toBe('stable')
    expect(installation?.version).toBe('0.2.0')
    expect(installation?.downloadUrl).toBe(pathToFileURL(archivePath).toString())
    expect(installation?.archiveType).toBe('zip')
    expect(installation?.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(installation?.sizeBytes).toBeGreaterThan(0)
    expect(installation?.packageManifestPath).toBe('SIMULATOR_MODULE_PACKAGE.json')
    expect(installation?.runtimeManifestPath).toBe('SIMULATOR_RUNTIME_MANIFEST.json')
    expect(installation?.dependencyMaterializationReportPath).toBe('SIMULATOR_DEPENDENCY_MATERIALIZATION.json')
    expect(installation?.runtimeDependencies).toContainEqual({
      id: 'bun',
      name: 'Bun',
      version: '>=1.3.5',
      required: true,
    })
    expect(installation?.resourceDependencies).toContainEqual({
      id: 'openscience-workspace-web',
      name: 'OpenScience workspace web',
      required: true,
      delivery: 'bundled',
    })
    expect(installation?.resourceDependencies).toContainEqual({
      id: 'openscience-skills',
      name: 'OpenScience skills',
      required: true,
      delivery: 'bundled',
    })
    expect(installation?.expectedRootMarkers).toContain('SIMULATOR_MODULE_PACKAGE.json')
    expect(installation?.expectedRootMarkers).toContain('SIMULATOR_RUNTIME_MANIFEST.json')
    expect(installation?.expectedRootMarkers).toContain('backend/cli/src/index.ts')
    expect(installation?.expectedRootMarkers).toContain('frontend/workspace/dist/index.html')
    expect(installation?.expectedRootMarkers).toContain('backend/cli/skills')
    expect(installation?.expectedRootMarkers).toContain('backend/cli/bin/openscience')

    const runtimeManifest = JSON.parse(readFileSync(runtimeManifestPath, 'utf-8')) as {
      id: string
      standalone: boolean
      dependencyMode: string
      adapter: { readiness: { source: string; pattern: string } }
      requiredArtifactGroups: Array<{ role: string; requiredArtifacts: string[] }>
      requirements?: {
        runtimes?: Array<{
          name: string
          command: string
          minVersion: string
        }>
      }
      health: { urlTemplate: string; usesReportedUrl: boolean }
      launchReadyContract: {
        launchReady: boolean
        status: string
        installRoot: string
        cwd: string
        command: string[]
        adapterType: string
        profile: string
        healthUrlTemplate: string
        blockedBy: string[]
      }
      standaloneBlockers: {
        standaloneReady: boolean
        blockers: Array<{ id: string; evidence: string[] }>
      }
      dependencyMaterialization: DependencyMaterializationReport
      packageInputs: {
        installSupportDirectories: string[]
        materializedWorkspaceDirectories: string[]
      }
    }
    const dependencyMaterializationReport = JSON.parse(readFileSync(dependencyMaterializationReportPath, 'utf-8')) as DependencyMaterializationReport
    const packageSizeReport = JSON.parse(readFileSync(packageSizeReportPath, 'utf-8')) as PackageSizeReport
    expect(runtimeManifest.id).toBe('openscience')
    expect(runtimeManifest.standalone).toBe(true)
    expect(runtimeManifest.dependencyMode).toBe('install-root-bun-production-frozen-online-materialized')
    expect(runtimeManifest.requirements?.runtimes?.[0]).toMatchObject({
      name: 'Bun',
      command: 'bun',
      minVersion: '1.3.5',
    })
    expect(runtimeManifest.adapter.readiness.source).toBe('stdout')
    expect(runtimeManifest.adapter.readiness.pattern).toContain('<reportedUrl>')
    expect(runtimeManifest.health.urlTemplate).toBe('${reportedUrl}/global/health')
    expect(runtimeManifest.health.usesReportedUrl).toBe(true)
    expect(runtimeManifest.launchReadyContract).toMatchObject({
      launchReady: true,
      status: 'ready-after-install-materialization',
      installRoot: '.',
      cwd: '.',
      adapterType: 'openscience-cli',
      profile: 'cli-serve',
      healthUrlTemplate: '${reportedUrl}/global/health',
    })
    expect(runtimeManifest.launchReadyContract.command).toEqual([
      'bun',
      'run',
      '--cwd',
      'backend/cli',
      '--conditions=browser',
      'src/index.ts',
      '--print-logs',
      '--log-level',
      'INFO',
      'serve',
      '--port',
      '0',
      '--cors',
      '${promaOrigin}',
    ])
    expect(runtimeManifest.launchReadyContract.blockedBy).toEqual([])
    expect(runtimeManifest.standaloneBlockers.standaloneReady).toBe(true)
    expect(runtimeManifest.standaloneBlockers.blockers).toEqual([])
    expect(runtimeManifest.requiredArtifactGroups.map((group) => group.role).sort()).toEqual([
      'adapter',
      'server',
      'skills',
      'workspace-web',
    ])
    expect(runtimeManifest.packageInputs.materializedWorkspaceDirectories).toEqual([
      'tooling/plugin',
      'tooling/script',
      'tooling/sdk',
      'tooling/util',
    ])
    expect(runtimeManifest.packageInputs.installSupportDirectories).toEqual([
      'tooling/patches',
    ])
    expect(runtimeManifest.dependencyMaterialization).toEqual(dependencyMaterializationReport)
    expect(dependencyMaterializationReport).toMatchObject({
      strategy: 'copy-workspace-package-sources-and-record-install-inputs',
      status: 'requires-install-materialization',
      standaloneReady: true,
      workspacePackageSourcesBundled: true,
      nodeModulesBundled: false,
      nodeModulesBundleMode: 'none',
      missingWorkspacePackages: [],
    })
    expect(dependencyMaterializationReport.materializedWorkspacePackages.map((workspacePackage) => workspacePackage.name)).toEqual([
      '@synsci/plugin',
      '@synsci/script',
      '@synsci/sdk',
      '@synsci/util',
    ])
    expect(dependencyMaterializationReport.unresolvedExternalDependencies).toEqual([
      '@synsci/plugin',
      'hono',
      'zod',
    ])
    expect(dependencyMaterializationReport.lockfiles).toContainEqual({ relativePath: 'bun.lock', present: true })
    expect(dependencyMaterializationReport.lockfiles).toContainEqual({ relativePath: '.openscience/bun.lock', present: true })
    expect(dependencyMaterializationReport.bunfigFiles).toContainEqual({ relativePath: 'backend/cli/bunfig.toml', present: true })
    expect(dependencyMaterializationReport.installSupportDirectories).toContainEqual({ relativePath: 'tooling/patches', present: true })
    expect(dependencyMaterializationReport.resolvedSymlinkFiles).toEqual([])
    expect(dependencyMaterializationReport.detectedNodeModulesPaths).toEqual([
      'backend/cli/node_modules',
      'node_modules',
      'tooling/plugin/node_modules',
    ])
    expect(dependencyMaterializationReport.isolatedInstallRootVerification.installCommand).toEqual([
      'bun',
      'install',
      '--production',
      '--frozen-lockfile',
    ])
    expect(dependencyMaterializationReport.isolatedInstallRootVerification.serveCommand).toEqual(runtimeManifest.launchReadyContract.command)

    expect(packageSizeReport).toMatchObject({
      schemaVersion: 'simulator-openscience-package-size-report-v0',
      dependencyMode: 'install-root-bun-production-frozen-online-materialized',
      nodeModulesBundled: false,
    })
    expect(packageSizeReport.archive?.path).toBe(archivePath)
    expect(packageSizeReport.archive?.sizeBytes).toBe(installation?.sizeBytes)
    expect(packageSizeReport.totals.archiveSizeBytes).toBe(installation?.sizeBytes)
    expect(packageSizeReport.totals.fileCount).toBeGreaterThan(0)
    expect(packageSizeReport.totals.uncompressedBytes).toBeGreaterThan(packageSizeReport.totals.generatedUncompressedBytes)
    expect(packageSizeReport.inputs).toContainEqual(expect.objectContaining({
      category: 'source-directory',
      relativePath: 'backend/cli/src',
    }))
    expect(packageSizeReport.inputs).toContainEqual(expect.objectContaining({
      category: 'source-directory',
      relativePath: 'frontend/workspace/dist',
    }))
    expect(packageSizeReport.inputs).toContainEqual(expect.objectContaining({
      category: 'materialized-workspace-package',
      relativePath: 'tooling/plugin',
    }))
    expect(packageSizeReport.inputs).toContainEqual(expect.objectContaining({
      category: 'generated-metadata',
      relativePath: 'SIMULATOR_RUNTIME_MANIFEST.json',
    }))
    expect(packageSizeReport.inputs.find((input) => input.relativePath === 'node_modules')).toBeUndefined()
    expect(packageSizeReport.largestInputs.length).toBeGreaterThan(0)
    expect(packageSizeReport.sizeBudgetWarnings).toEqual([])

    const entries = new AdmZip(archivePath).getEntries().map((entry) => entry.entryName)
    expect(entries.length).toBeGreaterThan(0)
    for (const entry of entries) {
      expect(entry.startsWith('openscience/')).toBe(true)
    }
    expect(entries).toContain('openscience/package.json')
    expect(entries).toContain('openscience/LICENSE')
    expect(entries).toContain('openscience/NOTICE')
    expect(new AdmZip(archivePath).readAsText('openscience/LICENSE')).toBe('OpenScience license fixture\n')
    expect(new AdmZip(archivePath).readAsText('openscience/NOTICE')).toBe('OpenScience notice fixture\n')
    expect(entries).toContain('openscience/backend/cli/package.json')
    expect(entries).toContain('openscience/backend/cli/bin/openscience')
    expect(entries).toContain('openscience/backend/cli/src/index.ts')
    expect(entries).toContain('openscience/backend/cli/src/server/server.ts')
    expect(entries).toContain('openscience/backend/cli/src/server/routes/global.ts')
    expect(entries).toContain('openscience/frontend/workspace/dist/index.html')
    expect(entries).toContain('openscience/backend/cli/skills/research/example/SKILL.md')
    expect(entries).not.toContain('openscience/frontend/docs/package.json')
    expect(entries).not.toContain('openscience/frontend/ui/package.json')
    expect(entries).not.toContain('openscience/frontend/ui/src/index.ts')
    expect(entries).not.toContain('openscience/frontend/ui/src/alias.ts')
    expect(entries).not.toContain('openscience/frontend/workspace/package.json')
    expect(entries).not.toContain('openscience/tooling/launcher/package.json')
    expect(entries).toContain('openscience/tooling/plugin/package.json')
    expect(entries).toContain('openscience/tooling/plugin/src/index.ts')
    expect(entries).toContain('openscience/tooling/script/package.json')
    expect(entries).toContain('openscience/tooling/sdk/package.json')
    expect(entries).toContain('openscience/tooling/util/package.json')
    expect(entries).toContain('openscience/tooling/patches/ghostty-web@0.3.0.patch')
    expect(entries).not.toContain('openscience/node_modules/root.txt')
    expect(entries).not.toContain('openscience/backend/cli/node_modules/hono/index.js')
    expect(entries).toContain('openscience/SIMULATOR_MODULE_PACKAGE.json')
    expect(entries).toContain('openscience/SIMULATOR_RUNTIME_MANIFEST.json')
    expect(entries).toContain('openscience/SIMULATOR_DEPENDENCY_MATERIALIZATION.json')

    const zip = new AdmZip(archivePath)
    const installRootPackageJson = readZipJson(zip, 'openscience/package.json') as {
      workspaces?: {
        packages?: string[]
        catalog?: Record<string, string>
      }
      dependencies?: Record<string, string>
      devDependencies?: Record<string, string>
      scripts?: Record<string, string>
    }
    expect(installRootPackageJson.workspaces?.packages).toEqual([
      'backend/cli',
      'tooling/plugin',
      'tooling/script',
      'tooling/sdk',
      'tooling/util',
    ])
    expect(installRootPackageJson.workspaces?.packages).not.toContain('frontend/workspace')
    expect(installRootPackageJson.workspaces?.packages).not.toContain('frontend/ui')
    expect(installRootPackageJson.workspaces?.packages).not.toContain('frontend/docs')
    expect(installRootPackageJson.workspaces?.catalog?.hono).toBe('4.10.7')
    expect(installRootPackageJson.dependencies).toBeUndefined()
    expect(installRootPackageJson.devDependencies).toBeUndefined()
    expect(installRootPackageJson.scripts).toBeUndefined()

    const modulePackage = readZipJson(zip, 'openscience/SIMULATOR_MODULE_PACKAGE.json') as {
      channel: string
      requiredArtifactGroups: Array<{ role: string; requiredArtifacts: string[] }>
      runtimeDependencies: Array<{ id: string }>
      resourceDependencies: Array<{ id: string; delivery?: string }>
      reportedUrl: { source: string; healthUrlTemplate: string }
      launchReadyContract: {
        launchReady: boolean
        cwd: string
        command: string[]
        blockedBy: string[]
      }
      standaloneBlockers: {
        standaloneReady: boolean
        blockers: Array<{ id: string; evidence: string[] }>
      }
      dependencyMaterializationReport: string
      dependencyMaterialization: DependencyMaterializationReport
      provenance: {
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
          cliPackage?: {
            name?: string
            version?: string
            packageManager?: string
          }
          git?: {
            commit: string
            describe?: string
            dirty: boolean
          }
          modelsSnapshot?: {
            relativePath: string
            sha256?: string
          }
        }
        artifacts?: {
          compiledBinarySha256?: string
        }
        warnings: string[]
      }
    }
    expect(modulePackage.channel).toBe('stable')
    expect(modulePackage.requiredArtifactGroups.find((group) => group.role === 'workspace-web')?.requiredArtifacts)
      .toContain('frontend/workspace/dist/index.html')
    expect(modulePackage.requiredArtifactGroups.find((group) => group.role === 'skills')?.requiredArtifacts)
      .toContain('backend/cli/skills')
    expect(modulePackage.runtimeDependencies).toContainEqual(expect.objectContaining({ id: 'bun' }))
    expect(modulePackage.resourceDependencies).toContainEqual(expect.objectContaining({
      id: 'openscience-workspace-web',
      delivery: 'bundled',
    }))
    expect(modulePackage.resourceDependencies).toContainEqual(expect.objectContaining({
      id: 'openscience-skills',
      delivery: 'bundled',
    }))
    expect(modulePackage.reportedUrl).toMatchObject({
      source: 'stdout',
      healthUrlTemplate: '${reportedUrl}/global/health',
    })
    expect(modulePackage.launchReadyContract).toMatchObject({
      launchReady: true,
      cwd: '.',
    })
    expect(modulePackage.launchReadyContract.command).toEqual(runtimeManifest.launchReadyContract.command)
    expect(modulePackage.launchReadyContract.blockedBy).toEqual([])
    expect(modulePackage.standaloneBlockers.standaloneReady).toBe(true)
    expect(modulePackage.standaloneBlockers.blockers).toEqual([])
    expect(modulePackage.dependencyMaterializationReport).toBe('SIMULATOR_DEPENDENCY_MATERIALIZATION.json')
    expect(modulePackage.dependencyMaterialization).toEqual(dependencyMaterializationReport)
    expect(modulePackage.provenance.schemaVersion).toBe('simulator-host-app-package-provenance-v0')
    expect(modulePackage.provenance.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(modulePackage.provenance.platform).toEqual({
      os: process.platform,
      arch: process.arch,
      platformArch: `${process.platform}-${process.arch}`,
    })
    expect(modulePackage.provenance.builder).toEqual(expect.objectContaining({
      name: '@proma/electron',
      script: 'package-openscience-host-app.ts',
    }))
    expect(modulePackage.provenance.builder.tools.bun).toBeTruthy()
    expect(modulePackage.provenance.source).toEqual(expect.objectContaining({
      id: 'openscience',
      package: {
        name: '@synsci/monorepo',
        version: '0.2.0',
        packageManager: 'bun@1.3.5',
      },
      cliPackage: {
        name: '@synsci/openscience',
        version: '1.2.3',
      },
      modelsSnapshot: {
        relativePath: 'backend/cli/src/provider/models-snapshot.ts',
        sha256: sha256File(path.join(openScienceRoot, 'backend/cli/src/provider/models-snapshot.ts')),
      },
    }))
    expect(modulePackage.provenance.source.git).toBeUndefined()
    expect(modulePackage.provenance.artifacts).toBeUndefined()
    expect(modulePackage.provenance.warnings).toContain('openscience git provenance unavailable')
    expect(JSON.stringify(modulePackage.provenance)).not.toContain(openScienceRoot)
  })

  test('Given compiled runtime flag without binary When package CLI runs Then it fails with compiled artifact details', async () => {
    const root = makeTempDir('proma-openscience-compiled-missing-')
    const openScienceRoot = path.join(root, 'openscience')
    const outDir = path.join(root, 'out')
    createMinimalOpenScienceRoot(openScienceRoot)

    const result = await runPackageCli(openScienceRoot, outDir, ['--compiled-runtime'])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('OpenScience compiled binary not found:')
    expect(existsSync(path.join(outDir, 'openscience-compiled-runtime.zip'))).toBe(false)
  })

  test('Given compiled OpenScience binary When package CLI runs Then it writes compiled runtime package without Bun install materialization', async () => {
    const root = makeTempDir('proma-openscience-compiled-package-')
    const openScienceRoot = path.join(root, 'openscience')
    const outDir = path.join(root, 'out')
    const compiledBinaryPath = path.join(root, 'openscience-bin')
    createMinimalOpenScienceRoot(openScienceRoot)
    writeText(compiledBinaryPath, '#!/bin/sh\necho openscience fixture\n')

    const result = await runPackageCli(openScienceRoot, outDir, [
      '--compiled-runtime',
      '--compiled-binary',
      compiledBinaryPath,
    ])

    const archivePath = path.join(outDir, 'openscience-compiled-runtime.zip')
    const sourceArchivePath = path.join(outDir, 'openscience-source-layout.zip')
    const catalogPath = path.join(outDir, 'host-app-catalog.openscience.json')
    const dependencyMaterializationReportPath = path.join(outDir, 'openscience-dependency-materialization-report.json')
    const packageSizeReportPath = path.join(outDir, 'openscience-package-size-report.json')
    const runtimeManifestPath = path.join(outDir, 'openscience-runtime-manifest.json')
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(existsSync(archivePath)).toBe(true)
    expect(existsSync(sourceArchivePath)).toBe(false)
    expect(existsSync(catalogPath)).toBe(true)
    expect(existsSync(dependencyMaterializationReportPath)).toBe(false)
    expect(existsSync(packageSizeReportPath)).toBe(true)
    expect(existsSync(runtimeManifestPath)).toBe(true)

    const zip = new AdmZip(archivePath)
    const entries = zip.getEntries().map((entry) => entry.entryName).sort()
    expect(entries).toContain('openscience/package.json')
    expect(entries).toContain('openscience/LICENSE')
    expect(entries).toContain('openscience/NOTICE')
    expect(zip.readAsText('openscience/LICENSE')).toBe('OpenScience license fixture\n')
    expect(zip.readAsText('openscience/NOTICE')).toBe('OpenScience notice fixture\n')
    expect(entries).toContain('openscience/backend/cli/bin/openscience')
    expect(entries).toContain('openscience/backend/cli/skills/research/example/SKILL.md')
    expect(entries).toContain('openscience/SIMULATOR_RUNTIME_MANIFEST.json')
    expect(entries).toContain('openscience/SIMULATOR_MODULE_PACKAGE.json')
    expect(entries).not.toContain('openscience/SIMULATOR_DEPENDENCY_MATERIALIZATION.json')
    expect(entries).not.toContain('openscience/backend/cli/src/index.ts')
    expect(entries).not.toContain('openscience/frontend/workspace/dist/index.html')
    expect(entries).not.toContain('openscience/bun.lock')

    const runtimeManifest = readZipJson(zip, 'openscience/SIMULATOR_RUNTIME_MANIFEST.json') as {
      mode: string
      dependencyMode: string
      runtime: { command: string[] }
      requirements: { runtimes: unknown[] }
      expectedRootMarkers: string[]
      requiredArtifactGroups: Array<{ role: string; requiredArtifacts: string[] }>
      dependencyMaterialization: {
        strategy: string
        status: string
        nodeModulesBundled: boolean
        isolatedInstallRootVerification: { installCommand: string[] }
      }
      launchReadyContract: {
        status: string
        command: string[]
        requiredBeforeStart: string[]
      }
      packageManifests: unknown[]
      unresolvedDependencies: {
        externalBunWorkspaceRequired: boolean
        reason: string
        workspaceDependencies: string[]
        externalDependencies: string[]
      }
    }
    expect(runtimeManifest.mode).toBe('compiled-binary')
    expect(runtimeManifest.dependencyMode).toBe('compiled-binary')
    expect(runtimeManifest.runtime.command).toEqual([
      './backend/cli/bin/openscience',
      '--print-logs',
      '--log-level',
      'INFO',
      'serve',
      '--port',
      '0',
      '--cors',
      '${promaOrigin}',
    ])
    expect(runtimeManifest.requirements.runtimes).toEqual([])
    expect(runtimeManifest.expectedRootMarkers).toEqual([
      'SIMULATOR_MODULE_PACKAGE.json',
      'SIMULATOR_RUNTIME_MANIFEST.json',
      'backend/cli/bin/openscience',
      'backend/cli/skills',
      'package.json',
    ])
    expect(runtimeManifest.requiredArtifactGroups.map((group) => group.role).sort()).toEqual(['server', 'skills'])
    expect(runtimeManifest.dependencyMaterialization).toMatchObject({
      strategy: 'compiled-binary-no-install-materialization',
      status: 'not-required',
      nodeModulesBundled: true,
    })
    expect(runtimeManifest.dependencyMaterialization.isolatedInstallRootVerification.installCommand).toEqual([])
    expect(runtimeManifest.launchReadyContract).toMatchObject({
      status: 'ready-after-unpack',
      command: runtimeManifest.runtime.command,
    })
    expect(runtimeManifest.launchReadyContract.requiredBeforeStart.join('\n')).toContain('executable')
    expect(runtimeManifest.packageManifests).toEqual([])
    expect(runtimeManifest.unresolvedDependencies).toMatchObject({
      externalBunWorkspaceRequired: false,
      workspaceDependencies: [],
      externalDependencies: [],
    })
    expect(runtimeManifest.unresolvedDependencies.reason).toContain('compiled binary')

    const modulePackage = readZipJson(zip, 'openscience/SIMULATOR_MODULE_PACKAGE.json') as {
      mode: string
      dependencyMode: string
      dependencyMaterializationReport?: string
      runtimeDependencies: unknown[]
      resourceDependencies: Array<Record<string, unknown>>
      requiredArtifactGroups: Array<{ role: string }>
      provenance: {
        artifacts?: {
          compiledBinarySha256?: string
        }
        warnings: string[]
      }
    }
    expect(modulePackage.mode).toBe('compiled-binary')
    expect(modulePackage.dependencyMode).toBe('compiled-binary')
    expect(modulePackage.dependencyMaterializationReport).toBeUndefined()
    expect(modulePackage.runtimeDependencies).toEqual([])
    expect(modulePackage.resourceDependencies).toEqual([
      {
        id: 'openscience-workspace-web',
        name: 'OpenScience workspace web',
        required: true,
        delivery: 'bundled',
      },
      {
        id: 'openscience-skills',
        name: 'OpenScience skills',
        required: true,
        delivery: 'bundled',
      },
    ])
    expect(modulePackage.requiredArtifactGroups.map((group) => group.role).sort()).toEqual(['server', 'skills'])
    expect(modulePackage.provenance.artifacts?.compiledBinarySha256).toBe(sha256File(compiledBinaryPath))
    expect(modulePackage.provenance.warnings).toContain('openscience git provenance unavailable')
    expect(JSON.stringify(modulePackage.provenance)).not.toContain(openScienceRoot)
    expect(JSON.stringify(modulePackage.provenance)).not.toContain(compiledBinaryPath)

    const catalog = JSON.parse(readFileSync(catalogPath, 'utf-8')) as {
      packages: Array<{
        installation: {
          downloadUrl: string
          expectedRootMarkers: string[]
          dependencyMaterializationReportPath?: string
          runtimeDependencies: unknown[]
        }
      }>
    }
    const installation = catalog.packages[0]!.installation
    expect(installation.downloadUrl).toBe(pathToFileURL(archivePath).toString())
    expect(installation.expectedRootMarkers).toEqual(runtimeManifest.expectedRootMarkers)
    expect(installation.dependencyMaterializationReportPath).toBeUndefined()
    expect(installation.runtimeDependencies).toEqual([])

    const packageSizeReport = JSON.parse(readFileSync(packageSizeReportPath, 'utf-8')) as PackageSizeReport
    expect(packageSizeReport.dependencyMode).toBe('compiled-binary')
    expect(packageSizeReport.nodeModulesBundled).toBe(true)
    expect(packageSizeReport.inputs).toContainEqual(expect.objectContaining({
      category: 'compiled-binary',
      relativePath: 'backend/cli/bin/openscience',
      fileCount: 1,
    }))
  })

  test('Given bundle node modules flag When package CLI runs Then it writes symlink manifest and bundled dependency mode', async () => {
    const openScienceRoot = makeTempDir('openscience-root-')
    const outDir = makeTempDir('openscience-out-')
    createMinimalOpenScienceRoot(openScienceRoot)

    const result = await runPackageCli(openScienceRoot, outDir, ['--bundle-node-modules'])
    expect(result.exitCode).toBe(0)

    const archivePath = path.join(outDir, 'openscience-source-layout.zip')
    const packageSizeReportPath = path.join(outDir, 'openscience-package-size-report.json')
    const zip = new AdmZip(archivePath)
    const entries = zip.getEntries().map((entry) => entry.entryName)
    expect(entries).toContain('openscience/node_modules/.bun/node_modules/hono/package.json')
    expect(entries).toContain('openscience/SIMULATOR_PACKAGE_SYMLINKS.json')
    expect(existsSync(packageSizeReportPath)).toBe(true)

    const runtimeManifest = readZipJson(zip, 'openscience/SIMULATOR_RUNTIME_MANIFEST.json') as {
      dependencyMode: string
      dependencyMaterialization: {
        nodeModulesBundled: boolean
      }
    }
    const symlinkManifest = readZipJson(zip, 'openscience/SIMULATOR_PACKAGE_SYMLINKS.json') as {
      links: Array<{ path: string; target: string }>
    }
    expect(runtimeManifest.dependencyMode).toBe('bundled-node-modules')
    expect(runtimeManifest.dependencyMaterialization.nodeModulesBundled).toBe(true)
    expect(symlinkManifest.links).toContainEqual({
      path: 'node_modules/hono',
      target: '.bun/node_modules/hono',
    })
    expect(symlinkManifest.links).toContainEqual({
      path: 'node_modules/@synsci/util',
      target: '../../tooling/util',
    })

    const packageSizeReport = JSON.parse(readFileSync(packageSizeReportPath, 'utf-8')) as PackageSizeReport
    expect(packageSizeReport).toMatchObject({
      schemaVersion: 'simulator-openscience-package-size-report-v0',
      dependencyMode: 'bundled-node-modules',
      nodeModulesBundled: true,
    })
    expect(packageSizeReport.inputs).toContainEqual(expect.objectContaining({
      category: 'bundled-node-modules',
      relativePath: 'node_modules',
    }))
    expect(packageSizeReport.inputs).toContainEqual(expect.objectContaining({
      category: 'generated-metadata',
      relativePath: 'SIMULATOR_PACKAGE_SYMLINKS.json',
    }))
    expect(packageSizeReport.sizeBudgetWarnings).toContainEqual(expect.objectContaining({
      id: 'bundled-node-modules-fallback',
      severity: 'warning',
    }))
  })

  test('Given runtime node modules bundle flag When package CLI runs Then it packages only the runtime dependency closure', async () => {
    const openScienceRoot = makeTempDir('openscience-root-')
    const outDir = makeTempDir('openscience-out-')
    createMinimalOpenScienceRoot(openScienceRoot)

    const result = await runPackageCli(openScienceRoot, outDir, ['--bundle-runtime-node-modules'])
    expect(result.exitCode).toBe(0)

    const archivePath = path.join(outDir, 'openscience-source-layout.zip')
    const packageSizeReportPath = path.join(outDir, 'openscience-package-size-report.json')
    const zip = new AdmZip(archivePath)
    const entries = zip.getEntries().map((entry) => entry.entryName)
    expect(entries).toContain('openscience/node_modules/.bun/hono@4.10.7/node_modules/hono/package.json')
    expect(entries).toContain('openscience/node_modules/.bun/hono@4.10.7/node_modules/hono/dist/index.js')
    expect(entries).toContain('openscience/node_modules/.bun/hono@4.10.7/node_modules/hono/LICENSE.md')
    expect(entries).toContain('openscience/node_modules/.bun/zod@4.1.8/node_modules/zod/package.json')
    expect(entries).toContain(runtimeClosureZipPath(`node_modules/.bun/tree-sitter-bash@0.25.0/node_modules/tree-sitter-bash/prebuilds/${process.platform}-${process.arch}/tree-sitter-bash.node`))
    for (const prebuild of treeSitterBashPrebuilds().filter((prebuild) => prebuild !== `${process.platform}-${process.arch}`)) {
      expect(entries).not.toContain(runtimeClosureZipPath(`node_modules/.bun/tree-sitter-bash@0.25.0/node_modules/tree-sitter-bash/prebuilds/${prebuild}/tree-sitter-bash.node`))
    }
    for (const libraryName of expectedBunPtyLibraryNames()) {
      expect(entries).toContain(runtimeClosureZipPath(`node_modules/.bun/bun-pty@0.4.4/node_modules/bun-pty/rust-pty/target/release/${libraryName}`))
    }
    for (const libraryName of bunPtyLibraryNames().filter((libraryName) => !expectedBunPtyLibraryNames().includes(libraryName))) {
      expect(entries).not.toContain(runtimeClosureZipPath(`node_modules/.bun/bun-pty@0.4.4/node_modules/bun-pty/rust-pty/target/release/${libraryName}`))
    }
    expect(entries).toContain('openscience/SIMULATOR_PACKAGE_SYMLINKS.json')
    expect(entries).not.toContain('openscience/node_modules/root.txt')
    expect(entries).not.toContain('openscience/node_modules/.bun/hono@4.10.7/node_modules/hono/dist/index.js.map')
    expect(entries).not.toContain('openscience/node_modules/.bun/hono@4.10.7/node_modules/hono/dist/index.d.ts')
    expect(entries).not.toContain('openscience/node_modules/.bun/hono@4.10.7/node_modules/hono/README.md')
    expect(entries).not.toContain('openscience/node_modules/.bun/unused@1.0.0/node_modules/unused/package.json')
    expect(entries).not.toContain('openscience/node_modules/.bun/node_modules/hono/package.json')
    expect(existsSync(packageSizeReportPath)).toBe(true)

    const runtimeManifest = readZipJson(zip, 'openscience/SIMULATOR_RUNTIME_MANIFEST.json') as {
      dependencyMode: string
      dependencyMaterialization: {
        nodeModulesBundled: boolean
        nodeModulesBundleMode: string
      }
    }
    const symlinkManifest = readZipJson(zip, 'openscience/SIMULATOR_PACKAGE_SYMLINKS.json') as {
      links: Array<{ path: string; target: string }>
    }
    expect(runtimeManifest.dependencyMode).toBe('bundled-runtime-node-modules')
    expect(runtimeManifest.dependencyMaterialization.nodeModulesBundled).toBe(true)
    expect(runtimeManifest.dependencyMaterialization.nodeModulesBundleMode).toBe('runtime-closure')
    expect(symlinkManifest.links).toContainEqual({
      path: 'backend/cli/node_modules/hono',
      target: '../../../node_modules/.bun/hono@4.10.7/node_modules/hono',
    })
    expect(symlinkManifest.links).toContainEqual({
      path: 'tooling/plugin/node_modules/zod',
      target: '../../../node_modules/.bun/zod@4.1.8/node_modules/zod',
    })
    expect(symlinkManifest.links).not.toContainEqual(expect.objectContaining({
      path: 'node_modules/hono',
    }))

    const packageSizeReport = JSON.parse(readFileSync(packageSizeReportPath, 'utf-8')) as PackageSizeReport
    expect(packageSizeReport).toMatchObject({
      schemaVersion: 'simulator-openscience-package-size-report-v0',
      dependencyMode: 'bundled-runtime-node-modules',
      nodeModulesBundled: true,
    })
    expect(packageSizeReport.inputs).toContainEqual(expect.objectContaining({
      category: 'bundled-runtime-node-modules',
      relativePath: 'node_modules/.bun runtime closure',
    }))
    expect(packageSizeReport.inputs.find((input) => input.relativePath === 'node_modules')).toBeUndefined()
    expect(packageSizeReport.sizeBudgetWarnings).toContainEqual(expect.objectContaining({
      id: 'bundled-runtime-node-modules-fallback',
      severity: 'warning',
    }))
  })

  test('Given externalize runtime node modules flag When package CLI runs Then it writes runtime dependency closure as a resource pack', async () => {
    const openScienceRoot = makeTempDir('openscience-root-')
    const outDir = makeTempDir('openscience-out-')
    createMinimalOpenScienceRoot(openScienceRoot)

    const result = await runPackageCli(openScienceRoot, outDir, ['--externalize-runtime-node-modules'])
    expect(result.exitCode).toBe(0)

    const archivePath = path.join(outDir, 'openscience-source-layout.zip')
    const catalogPath = path.join(outDir, 'host-app-catalog.openscience.json')
    const resourcePackPath = path.join(outDir, 'openscience-runtime-node-modules.zip')
    const packageSizeReportPath = path.join(outDir, 'openscience-package-size-report.json')
    expect(existsSync(resourcePackPath)).toBe(true)

    const zip = new AdmZip(archivePath)
    const entries = zip.getEntries().map((entry) => entry.entryName)
    expect(entries).toContain('openscience/SIMULATOR_PACKAGE_SYMLINKS.json')
    expect(entries).not.toContain('openscience/node_modules/.bun/hono@4.10.7/node_modules/hono/package.json')
    expect(entries).not.toContain('openscience/node_modules/.bun/zod@4.1.8/node_modules/zod/package.json')
    expect(entries).not.toContain('openscience/node_modules/.bun/unused@1.0.0/node_modules/unused/package.json')

    const resourceZip = new AdmZip(resourcePackPath)
    const resourceEntries = resourceZip.getEntries().map((entry) => entry.entryName)
    expect(resourceEntries).toContain('openscience-runtime-node-modules/RESOURCE_PACK_MANIFEST.json')
    expect(resourceEntries).toContain('openscience-runtime-node-modules/RESOURCE_PACK_SYMLINKS.json')
    expect(resourceEntries).toContain('openscience-runtime-node-modules/node_modules/.bun/hono@4.10.7/node_modules/hono/package.json')
    expect(resourceEntries).toContain('openscience-runtime-node-modules/node_modules/.bun/hono@4.10.7/node_modules/hono/dist/index.js')
    expect(resourceEntries).toContain('openscience-runtime-node-modules/node_modules/.bun/hono@4.10.7/node_modules/hono/LICENSE.md')
    expect(resourceEntries).toContain('openscience-runtime-node-modules/node_modules/.bun/zod@4.1.8/node_modules/zod/package.json')
    expect(resourceEntries).toContain('openscience-runtime-node-modules/node_modules/.bun/@actions+http-client@1.0.0/node_modules/@actions/http-client/package.json')
    expect(resourceEntries).toContain(runtimeResourcePackZipPath(`node_modules/.bun/tree-sitter-bash@0.25.0/node_modules/tree-sitter-bash/prebuilds/${process.platform}-${process.arch}/tree-sitter-bash.node`))
    for (const prebuild of treeSitterBashPrebuilds().filter((prebuild) => prebuild !== `${process.platform}-${process.arch}`)) {
      expect(resourceEntries).not.toContain(runtimeResourcePackZipPath(`node_modules/.bun/tree-sitter-bash@0.25.0/node_modules/tree-sitter-bash/prebuilds/${prebuild}/tree-sitter-bash.node`))
    }
    for (const libraryName of expectedBunPtyLibraryNames()) {
      expect(resourceEntries).toContain(runtimeResourcePackZipPath(`node_modules/.bun/bun-pty@0.4.4/node_modules/bun-pty/rust-pty/target/release/${libraryName}`))
    }
    for (const libraryName of bunPtyLibraryNames().filter((libraryName) => !expectedBunPtyLibraryNames().includes(libraryName))) {
      expect(resourceEntries).not.toContain(runtimeResourcePackZipPath(`node_modules/.bun/bun-pty@0.4.4/node_modules/bun-pty/rust-pty/target/release/${libraryName}`))
    }
    expect(resourceEntries).not.toContain('openscience-runtime-node-modules/node_modules/.bun/hono@4.10.7/node_modules/@actions/http-client/package.json')
    expect(resourceEntries).not.toContain('openscience-runtime-node-modules/node_modules/.bun/hono@4.10.7/node_modules/hono/dist/index.js.map')
    expect(resourceEntries).not.toContain('openscience-runtime-node-modules/node_modules/.bun/hono@4.10.7/node_modules/hono/dist/index.d.ts')
    expect(resourceEntries).not.toContain('openscience-runtime-node-modules/node_modules/.bun/hono@4.10.7/node_modules/hono/README.md')
    expect(resourceEntries).not.toContain('openscience-runtime-node-modules/node_modules/.bun/unused@1.0.0/node_modules/unused/package.json')
    expect(resourceEntries).not.toContain('openscience-runtime-node-modules/node_modules/.bun/node_modules/hono/package.json')

    const resourcePackManifest = readZipJson(resourceZip, 'openscience-runtime-node-modules/RESOURCE_PACK_MANIFEST.json') as {
      schemaVersion: string
      id: string
      version: string
    }
    expect(resourcePackManifest).toEqual({
      schemaVersion: 'host-app-resource-pack-v0',
      id: 'openscience-runtime-node-modules',
      version: '0.2.0',
    })
    const resourceSymlinkManifest = readZipJson(resourceZip, 'openscience-runtime-node-modules/RESOURCE_PACK_SYMLINKS.json') as {
      links: Array<{ path: string; target: string }>
    }
    expect(resourceSymlinkManifest.links).toContainEqual({
      path: 'node_modules/.bun/hono@4.10.7/node_modules/@actions/http-client',
      target: '../../../@actions+http-client@1.0.0/node_modules/@actions/http-client',
    })

    const runtimeManifest = readZipJson(zip, 'openscience/SIMULATOR_RUNTIME_MANIFEST.json') as {
      dependencyMode: string
      launchReadyContract: {
        status: string
        requiredBeforeStart: string[]
      }
      dependencyMaterialization: DependencyMaterializationReport
    }
    const modulePackage = readZipJson(zip, 'openscience/SIMULATOR_MODULE_PACKAGE.json') as {
      resourceDependencies: Array<{
        id: string
        delivery?: string
        mounts?: Array<{ source: string; target: string; kind?: string }>
      }>
    }
    const symlinkManifest = readZipJson(zip, 'openscience/SIMULATOR_PACKAGE_SYMLINKS.json') as {
      links: Array<{ path: string; target: string }>
    }
    expect(runtimeManifest.dependencyMode).toBe('resource-pack-runtime-node-modules')
    expect(runtimeManifest.launchReadyContract).toMatchObject({
      status: 'ready-after-resource-pack-mount',
    })
    expect(runtimeManifest.launchReadyContract.requiredBeforeStart.join('\n')).toContain('openscience-runtime-node-modules')
    expect(runtimeManifest.dependencyMaterialization).toMatchObject({
      status: 'provided-by-resource-pack',
      nodeModulesBundled: true,
      nodeModulesBundleMode: 'runtime-closure-resource-pack',
      nodeModulesProvidedByResourcePack: true,
      nodeModulesResourcePackId: 'openscience-runtime-node-modules',
    })
    expect(symlinkManifest.links).toContainEqual({
      path: 'backend/cli/node_modules/hono',
      target: '../../../node_modules/.bun/hono@4.10.7/node_modules/hono',
    })
    expect(symlinkManifest.links).toContainEqual({
      path: 'tooling/plugin/node_modules/zod',
      target: '../../../node_modules/.bun/zod@4.1.8/node_modules/zod',
    })
    expect(symlinkManifest.links).not.toContainEqual(expect.objectContaining({
      path: 'node_modules/.bun/hono@4.10.7/node_modules/@actions/http-client',
    }))

    const moduleRuntimeDependency = modulePackage.resourceDependencies.find((dependency) => (
      dependency.id === 'openscience-runtime-node-modules'
    ))
    expect(moduleRuntimeDependency).toMatchObject({
      id: 'openscience-runtime-node-modules',
      delivery: 'resource-pack',
      mounts: [
        {
          source: 'node_modules/.bun',
          target: 'node_modules/.bun',
          kind: 'symlink-directory',
        },
      ],
    })

    const catalog = JSON.parse(readFileSync(catalogPath, 'utf-8')) as {
      packages: Array<{
        installation: {
          resourceDependencies: Array<{
            id: string
            delivery?: string
            downloadUrl?: string
            archiveType?: string
            sha256?: string
            sizeBytes?: number
            resourceDirectoryName?: string
            manifestFileName?: string
            mounts?: Array<{ source: string; target: string; kind?: string }>
          }>
        }
      }>
    }
    const catalogRuntimeDependency = catalog.packages[0]?.installation.resourceDependencies.find((dependency) => (
      dependency.id === 'openscience-runtime-node-modules'
    ))
    expect(catalogRuntimeDependency).toMatchObject({
      id: 'openscience-runtime-node-modules',
      delivery: 'resource-pack',
      downloadUrl: pathToFileURL(resourcePackPath).toString(),
      archiveType: 'zip',
      sha256: sha256File(resourcePackPath),
      sizeBytes: readFileSync(resourcePackPath).byteLength,
      resourceDirectoryName: 'openscience-runtime-node-modules',
      manifestFileName: 'RESOURCE_PACK_MANIFEST.json',
      mounts: [
        {
          source: 'node_modules/.bun',
          target: 'node_modules/.bun',
          kind: 'symlink-directory',
        },
      ],
    })

    const packageSizeReport = JSON.parse(readFileSync(packageSizeReportPath, 'utf-8')) as PackageSizeReport
    expect(packageSizeReport).toMatchObject({
      schemaVersion: 'simulator-openscience-package-size-report-v0',
      dependencyMode: 'resource-pack-runtime-node-modules',
      nodeModulesBundled: true,
    })
    expect(packageSizeReport.resourcePacks).toHaveLength(1)
    expect(packageSizeReport.resourcePacks[0]).toMatchObject({
      id: 'openscience-runtime-node-modules',
      path: resourcePackPath,
      sizeBytes: readFileSync(resourcePackPath).byteLength,
    })
    expect(packageSizeReport.totals.resourcePackArchiveSizeBytes).toBe(readFileSync(resourcePackPath).byteLength)
    expect(packageSizeReport.totals.totalDownloadSizeBytes)
      .toBe((packageSizeReport.totals.archiveSizeBytes ?? 0) + readFileSync(resourcePackPath).byteLength)
    expect(packageSizeReport.inputs.find((input) => input.relativePath === 'node_modules/.bun runtime closure')).toBeUndefined()
    expect(packageSizeReport.inputs).toContainEqual(expect.objectContaining({
      category: 'resource-pack',
      relativePath: 'openscience-runtime-node-modules',
      archiveSizeBytes: readFileSync(resourcePackPath).byteLength,
    }))
    expect(packageSizeReport.inputs).toContainEqual(expect.objectContaining({
      category: 'generated-metadata',
      relativePath: 'SIMULATOR_PACKAGE_SYMLINKS.json',
    }))
    expect(packageSizeReport.sizeBudgetWarnings).toEqual([])
  })

  test('Given minimal fake OpenScience root When dry-run CLI runs Then it reports artifact groups and reportedUrl semantics without writing artifacts', async () => {
    const root = makeTempDir('proma-openscience-dry-run-')
    const openScienceRoot = path.join(root, 'openscience')
    const outDir = path.join(root, 'out')
    createMinimalOpenScienceRoot(openScienceRoot)

    const result = await runPackageCli(openScienceRoot, outDir, ['--dry-run'])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(existsSync(path.join(outDir, 'openscience-source-layout.zip'))).toBe(false)
    expect(existsSync(path.join(outDir, 'host-app-catalog.openscience.json'))).toBe(false)

    const output = JSON.parse(result.stdout) as DryRunPackageOutput
    expect(output.runtimeManifest.runtime.command).toEqual([
      'bun',
      'run',
      '--cwd',
      'backend/cli',
      '--conditions=browser',
      'src/index.ts',
      '--print-logs',
      '--log-level',
      'INFO',
      'serve',
      '--port',
      '0',
      '--cors',
      '${promaOrigin}',
    ])
    expect(output.runtimeManifest.runtime.packageManager).toBe('bun@1.3.5')
    expect(output.runtimeManifest.runtime.bun).toBe('1.3.5')
    expect(output.runtimeManifest.adapter.type).toBe('openscience-cli')
    expect(output.runtimeManifest.adapter.profile).toBe('cli-serve')
    expect(output.runtimeManifest.adapter.readiness.source).toBe('stdout')
    expect(output.runtimeManifest.adapter.readiness.acceptedHosts).toEqual(['localhost', '127.0.0.1'])
    expect(output.runtimeManifest.adapter.readiness.runtimeFields).toEqual({
      url: 'reportedUrl',
      port: 'reportedUrl.port',
    })
    expect(output.runtimeManifest.adapter.readiness.uiUrl).toBe('reportedUrl')
    expect(output.runtimeManifest.health).toMatchObject({
      type: 'http',
      urlTemplate: '${reportedUrl}/global/health',
      usesReportedUrl: true,
    })
    expect(output.runtimeManifest.launchReadyContract).toMatchObject({
      launchReady: true,
      status: 'ready-after-install-materialization',
      installRoot: '.',
      cwd: '.',
      adapterType: 'openscience-cli',
      profile: 'cli-serve',
      healthUrlTemplate: '${reportedUrl}/global/health',
    })
    expect(output.runtimeManifest.launchReadyContract.command).toEqual(output.runtimeManifest.runtime.command)
    expect(output.runtimeManifest.launchReadyContract.blockedBy).toEqual([])
    expect(output.runtimeManifest.launchReadyContract.requiredBeforeStart.join('\n')).toContain('Proma Host installer')
    expect(output.runtimeManifest.standaloneBlockers.standaloneReady).toBe(true)
    expect(output.runtimeManifest.standaloneBlockers.blockers).toEqual([])
    expect(output.runtimeManifest.requiredArtifactGroups.map((group) => group.role).sort()).toEqual([
      'adapter',
      'server',
      'skills',
      'workspace-web',
    ])
    expect(output.runtimeManifest.requiredArtifactGroups.find((group) => group.role === 'server')?.requiredArtifacts)
      .toContain('backend/cli/src/server/server.ts')
    expect(output.runtimeManifest.requiredArtifactGroups.find((group) => group.role === 'workspace-web')?.requiredArtifacts)
      .toContain('frontend/workspace/dist/index.html')
    expect(output.runtimeManifest.requiredArtifacts).toContain('backend/cli/skills')
    expect(output.runtimeManifest.unresolvedDependencies.externalBunWorkspaceRequired).toBe(false)
    expect(output.runtimeManifest.unresolvedDependencies.workspaceDependencies).toContain('@synsci/plugin')
    expect(output.runtimeManifest.unresolvedDependencies.externalDependencies).toContain('hono')
    expect(output.runtimeManifest.packageInputs.materializedWorkspaceDirectories).toEqual([
      'tooling/plugin',
      'tooling/script',
      'tooling/sdk',
      'tooling/util',
    ])
    expect(output.runtimeManifest.packageInputs.installSupportDirectories).toEqual([
      'tooling/patches',
    ])
    expect(output.runtimeManifest.dependencyMaterialization.materializedWorkspacePackages.map((workspacePackage) => workspacePackage.packageDirectory)).toEqual([
      'tooling/plugin',
      'tooling/script',
      'tooling/sdk',
      'tooling/util',
    ])
    expect(output.runtimeManifest.dependencyMaterialization.missingWorkspacePackages).toEqual([])
    expect(output.runtimeManifest.dependencyMaterialization.unresolvedExternalDependencies).toEqual([
      '@synsci/plugin',
      'hono',
      'zod',
    ])
    expect(output.runtimeManifest.dependencyMaterialization.isolatedInstallRootVerification.installCommand).toEqual([
      'bun',
      'install',
      '--production',
      '--frozen-lockfile',
    ])
    expect(output.packageSizeReport).toMatchObject({
      schemaVersion: 'simulator-openscience-package-size-report-v0',
      dependencyMode: 'install-root-bun-production-frozen-online-materialized',
      nodeModulesBundled: false,
    })
    expect(output.packageSizeReport.archive).toBeUndefined()
    expect(output.packageSizeReport.totals.fileCount).toBeGreaterThan(0)
    expect(output.packageSizeReport.totals.uncompressedBytes).toBeGreaterThan(0)
    expect(output.packageSizeReport.inputs).toContainEqual(expect.objectContaining({
      category: 'materialized-workspace-package',
      relativePath: 'tooling/sdk',
    }))
    expect(output.packageSizeReport.inputs.find((input) => input.relativePath === 'node_modules')).toBeUndefined()
    expect(output.packageSizeReport.sizeBudgetWarnings).toEqual([])
    expect(output.runtimeManifestSummary).toMatchObject({
      dependencyMode: 'install-root-bun-production-frozen-online-materialized',
      standalone: true,
      launchReady: true,
      nodeModulesBundled: false,
      materializedWorkspacePackageCount: 4,
      missingWorkspacePackageCount: 0,
      standaloneBlockerCount: 0,
      requiredArtifactGroupCount: 4,
      reportedUrlSource: 'stdout',
      healthUrlTemplate: '${reportedUrl}/global/health',
      sizeBudgetWarningCount: 0,
    })
    expect(output.runtimeManifestSummary.packageInputCount).toBe(output.packageSizeReport.inputs.length)
    expect(output.runtimeManifestSummary.largestPackageInput).toBe(output.packageSizeReport.largestInputs[0]?.relativePath)
  })
})

async function runPackageCli(
  openScienceRoot: string,
  outDir: string,
  extraArgs: string[] = [],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([
    process.execPath,
    scriptPath,
    '--openscience-root',
    openScienceRoot,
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

function createMinimalOpenScienceRoot(openScienceRoot: string): void {
  writeText(path.join(openScienceRoot, 'LICENSE'), 'OpenScience license fixture\n')
  writeText(path.join(openScienceRoot, 'NOTICE'), 'OpenScience notice fixture\n')
  writeJson(path.join(openScienceRoot, 'package.json'), {
    name: '@synsci/monorepo',
    version: '0.2.0',
    private: true,
    packageManager: 'bun@1.3.5',
    workspaces: {
      packages: [
        'frontend/workspace',
        'frontend/docs',
        'frontend/ui',
        'tooling/*',
      ],
      catalog: {
        hono: '4.10.7',
        zod: '4.1.8',
      },
    },
    dependencies: {
      '@synsci/plugin': 'workspace:*',
      '@synsci/script': 'workspace:*',
      '@synsci/sdk': 'workspace:*',
    },
  })
  writeText(path.join(openScienceRoot, 'bun.lock'), '# lock fixture\n')
  writeText(path.join(openScienceRoot, 'bunfig.toml'), '[install]\n')
  writeText(path.join(openScienceRoot, 'node_modules/root.txt'), 'excluded\n')
  writeText(path.join(openScienceRoot, 'node_modules/.bun/node_modules/hono/package.json'), '{"name":"hono"}\n')
  writeText(path.join(openScienceRoot, 'node_modules/.bun/node_modules/zod/package.json'), '{"name":"zod"}\n')
  writeText(path.join(openScienceRoot, 'node_modules/.bun/hono@4.10.7/node_modules/hono/package.json'), '{"name":"hono","version":"4.10.7"}\n')
  writeText(path.join(openScienceRoot, 'node_modules/.bun/hono@4.10.7/node_modules/hono/dist/index.js'), 'export const hono = true\n')
  writeText(path.join(openScienceRoot, 'node_modules/.bun/hono@4.10.7/node_modules/hono/dist/index.js.map'), '{"version":3}\n')
  writeText(path.join(openScienceRoot, 'node_modules/.bun/hono@4.10.7/node_modules/hono/dist/index.d.ts'), 'export declare const hono: true\n')
  writeText(path.join(openScienceRoot, 'node_modules/.bun/hono@4.10.7/node_modules/hono/README.md'), '# Hono fixture\n')
  writeText(path.join(openScienceRoot, 'node_modules/.bun/hono@4.10.7/node_modules/hono/LICENSE.md'), 'MIT\n')
  writeText(path.join(openScienceRoot, 'node_modules/.bun/zod@4.1.8/node_modules/zod/package.json'), '{"name":"zod","version":"4.1.8"}\n')
  writeText(path.join(openScienceRoot, 'node_modules/.bun/tree-sitter-bash@0.25.0/node_modules/tree-sitter-bash/package.json'), '{"name":"tree-sitter-bash","version":"0.25.0"}\n')
  for (const prebuild of treeSitterBashPrebuilds()) {
    writeText(
      path.join(openScienceRoot, `node_modules/.bun/tree-sitter-bash@0.25.0/node_modules/tree-sitter-bash/prebuilds/${prebuild}/tree-sitter-bash.node`),
      `${prebuild} native fixture\n`,
    )
  }
  writeText(path.join(openScienceRoot, 'node_modules/.bun/bun-pty@0.4.4/node_modules/bun-pty/package.json'), '{"name":"bun-pty","version":"0.4.4"}\n')
  for (const libraryName of bunPtyLibraryNames()) {
    writeText(
      path.join(openScienceRoot, `node_modules/.bun/bun-pty@0.4.4/node_modules/bun-pty/rust-pty/target/release/${libraryName}`),
      `${libraryName} native fixture\n`,
    )
  }
  writeText(path.join(openScienceRoot, 'node_modules/.bun/@actions+http-client@1.0.0/node_modules/@actions/http-client/package.json'), '{"name":"@actions/http-client","version":"1.0.0"}\n')
  mkdirSync(path.join(openScienceRoot, 'node_modules/.bun/hono@4.10.7/node_modules/@actions'), { recursive: true })
  symlinkSync(
    '../../../@actions+http-client@1.0.0/node_modules/@actions/http-client',
    path.join(openScienceRoot, 'node_modules/.bun/hono@4.10.7/node_modules/@actions/http-client'),
  )
  writeText(path.join(openScienceRoot, 'node_modules/.bun/unused@1.0.0/node_modules/unused/package.json'), '{"name":"unused"}\n')
  writeJson(path.join(openScienceRoot, 'backend/cli/package.json'), {
    name: '@synsci/openscience',
    version: '1.2.3',
    dependencies: {
      '@synsci/plugin': 'workspace:*',
      '@synsci/script': 'workspace:*',
      '@synsci/sdk': 'workspace:*',
      '@synsci/util': 'workspace:*',
      hono: '4.10.7',
    },
    bin: {
      openscience: './bin/openscience',
    },
  })
  writeText(path.join(openScienceRoot, 'backend/cli/bunfig.toml'), '[install]\n')
  writeText(path.join(openScienceRoot, 'backend/cli/tsconfig.json'), '{"compilerOptions":{}}\n')
  writeText(path.join(openScienceRoot, 'backend/cli/bin/openscience'), '#!/usr/bin/env bun\n')
  mkdirSync(path.join(openScienceRoot, 'backend/cli/node_modules'), { recursive: true })
  symlinkSync('../../../node_modules/.bun/hono@4.10.7/node_modules/hono', path.join(openScienceRoot, 'backend/cli/node_modules/hono'))
  symlinkSync('../../../node_modules/.bun/tree-sitter-bash@0.25.0/node_modules/tree-sitter-bash', path.join(openScienceRoot, 'backend/cli/node_modules/tree-sitter-bash'))
  symlinkSync('../../../node_modules/.bun/bun-pty@0.4.4/node_modules/bun-pty', path.join(openScienceRoot, 'backend/cli/node_modules/bun-pty'))
  writeText(path.join(openScienceRoot, 'backend/cli/src/index.ts'), 'export {}\n')
  writeText(path.join(openScienceRoot, 'backend/cli/src/provider/models-snapshot.ts'), 'export const models = []\n')
  writeText(path.join(openScienceRoot, 'backend/cli/src/server/server.ts'), 'export function serve() {}\n')
  writeText(path.join(openScienceRoot, 'backend/cli/src/server/routes/global.ts'), 'export const health = true\n')
  writeText(path.join(openScienceRoot, 'backend/cli/skills/research/example/SKILL.md'), 'name: example\n')
  writeJson(path.join(openScienceRoot, 'frontend/workspace/package.json'), {
    name: '@synsci/workspace',
    dependencies: {
      '@synsci/ui': 'workspace:*',
      'solid-js': '1.9.10',
    },
  })
  writeText(path.join(openScienceRoot, 'frontend/workspace/bunfig.toml'), '[install]\n')
  writeText(path.join(openScienceRoot, 'frontend/workspace/dist/index.html'), '<div id="root"></div>\n')
  writeText(path.join(openScienceRoot, 'frontend/workspace/dist/assets/index.js'), 'console.log("workspace")\n')
  writeJson(path.join(openScienceRoot, 'frontend/docs/package.json'), {
    name: '@synsci/docs',
    dependencies: {},
  })
  writeJson(path.join(openScienceRoot, 'frontend/ui/package.json'), {
    name: '@synsci/ui',
    dependencies: {
      '@synsci/util': 'workspace:*',
      'solid-js': '1.9.10',
    },
  })
  writeText(path.join(openScienceRoot, 'frontend/ui/src/index.ts'), 'export const ui = true\n')
  symlinkSync('index.ts', path.join(openScienceRoot, 'frontend/ui/src/alias.ts'))
  writeJson(path.join(openScienceRoot, 'tooling/launcher/package.json'), {
    name: '@synsci/launcher',
    dependencies: {},
  })
  writeJson(path.join(openScienceRoot, 'tooling/plugin/package.json'), {
    name: '@synsci/plugin',
    dependencies: {
      '@synsci/sdk': 'workspace:*',
      zod: '4.1.8',
    },
  })
  writeText(path.join(openScienceRoot, 'tooling/plugin/src/index.ts'), 'export const plugin = true\n')
  mkdirSync(path.join(openScienceRoot, 'tooling/plugin/node_modules'), { recursive: true })
  symlinkSync('../../../node_modules/.bun/zod@4.1.8/node_modules/zod', path.join(openScienceRoot, 'tooling/plugin/node_modules/zod'))
  writeJson(path.join(openScienceRoot, 'tooling/script/package.json'), {
    name: '@synsci/script',
    dependencies: {},
  })
  writeText(path.join(openScienceRoot, 'tooling/script/src/index.ts'), 'export const script = true\n')
  writeJson(path.join(openScienceRoot, 'tooling/sdk/package.json'), {
    name: '@synsci/sdk',
    dependencies: {
      '@synsci/util': 'workspace:*',
    },
  })
  writeText(path.join(openScienceRoot, 'tooling/sdk/src/index.ts'), 'export const sdk = true\n')
  writeJson(path.join(openScienceRoot, 'tooling/util/package.json'), {
    name: '@synsci/util',
    dependencies: {},
  })
  writeText(path.join(openScienceRoot, 'tooling/util/src/index.ts'), 'export const util = true\n')
  writeText(path.join(openScienceRoot, 'tooling/patches/ghostty-web@0.3.0.patch'), 'patch fixture\n')
  writeJson(path.join(openScienceRoot, '.openscience/package.json'), {
    dependencies: {
      '@synsci/plugin': '1.3.0',
    },
  })
  writeText(path.join(openScienceRoot, '.openscience/bun.lock'), '# nested lock fixture\n')
}

function runtimeClosureZipPath(relativePath: string): string {
  return `openscience/${relativePath}`
}

function runtimeResourcePackZipPath(relativePath: string): string {
  return `openscience-runtime-node-modules/${relativePath}`
}

function treeSitterBashPrebuilds(): string[] {
  return uniqueSorted([
    'darwin-arm64',
    'darwin-x64',
    'linux-arm64',
    'linux-x64',
    'win32-arm64',
    'win32-x64',
    `${process.platform}-${process.arch}`,
  ])
}

function bunPtyLibraryNames(): string[] {
  return uniqueSorted([
    'librust_pty.dylib',
    'librust_pty_arm64.dylib',
    'librust_pty.so',
    'librust_pty_arm64.so',
    'rust_pty.dll',
    ...expectedBunPtyLibraryNames(),
  ])
}

function expectedBunPtyLibraryNames(): string[] {
  if (process.platform === 'win32') return ['rust_pty.dll']
  if (process.platform === 'darwin') {
    return process.arch === 'arm64'
      ? ['librust_pty_arm64.dylib', 'librust_pty.dylib']
      : ['librust_pty.dylib']
  }
  return process.arch === 'arm64'
    ? ['librust_pty_arm64.so', 'librust_pty.so']
    : ['librust_pty.so']
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort()
}

function readZipJson(zip: AdmZip, entryName: string): unknown {
  const entry = zip.getEntry(entryName)
  if (!entry) throw new Error(`Missing zip entry: ${entryName}`)
  return JSON.parse(entry.getData().toString('utf-8'))
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function writeJson(filePath: string, value: unknown): void {
  writeText(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf-8')
}
