#!/usr/bin/env bun
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'
import { OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS } from './host-app-package-fixtures'

const electronDir = path.resolve(import.meta.dir, '..')
const defaultOpenDesignRoot = path.resolve(electronDir, '..', '..', '..', 'open-design')
const defaultOutDir = path.join(tmpdir(), 'proma-open-design-host-app-package')

interface CliOptions {
  openDesignRoot: string
  outDir: string
  dryRun: boolean
  externalizeRuntimeNodeModules: boolean
  linkRuntimeNodeModules: boolean
}

interface PackageResult {
  archivePath?: string
  catalogPath?: string
  runtimeManifestPath?: string
  dependencyMaterializationReportPath?: string
  packageSizeReportPath?: string
  runtimeNodeModulesResourcePack?: RuntimeNodeModulesResourcePackResult
  sha256?: string
  sizeBytes?: number
  fileCount: number
  uncompressedBytes: number
  expectedRootMarkers: string[]
  runtimeManifest: OpenDesignRuntimeManifest
  packageSizeReport?: OpenDesignPackageSizeReport
}

interface RuntimeNodeModulesResourcePackResult {
  id: string
  name: string
  version: string
  archivePath: string
  sha256: string
  sizeBytes: number
  fileCount: number
  uncompressedBytes: number
  resourceDirectoryName: string
  manifestFileName: string
}

interface OpenDesignHostAppPackageProvenance {
  schemaVersion: 'simulator-host-app-package-provenance-v0'
  generatedAt: string
  platform: {
    os: NodeJS.Platform
    arch: NodeJS.Architecture
    platformArch: string
  }
  builder: {
    name: '@proma/electron'
    version?: string
    script: 'package-open-design-host-app.ts'
    tools: OpenDesignHostAppPackageToolVersions
    git?: OpenDesignHostAppPackageGitInfo
  }
  source: {
    id: 'open-design'
    package?: OpenDesignHostAppPackageInfo
    git?: OpenDesignHostAppPackageGitInfo
  }
  warnings: string[]
}

interface OpenDesignHostAppPackageToolVersions {
  bun?: string
  node?: string
}

interface OpenDesignHostAppPackageGitInfo {
  commit: string
  describe?: string
  dirty: boolean
}

interface OpenDesignHostAppPackageInfo {
  name?: string
  version?: string
  packageManager?: string
}

interface PackageSymlinkRecord {
  path: string
  target: string
}

interface RuntimePnpmStorePackageSources {
  packageDirectories: string[]
  symlinks: PackageSymlinkRecord[]
}

type PackageInputCategory = 'source-file' | 'source-directory' | 'generated-metadata' | 'resource-pack'

interface PackageSizeInput {
  category: PackageInputCategory
  relativePath: string
  fileCount: number
  uncompressedBytes: number
  archiveSizeBytes?: number
}

interface PackageInputStats {
  fileCount: number
  uncompressedBytes: number
  inputs: PackageSizeInput[]
}

interface GeneratedPackageMetadata {
  relativePath: string
  bytes: number
}

interface OpenDesignPackageSizeReport {
  schemaVersion: 'simulator-open-design-package-size-report-v0'
  id: 'open-design'
  dependencyMode: OpenDesignRuntimeManifest['dependencyMode']
  nodeModulesBundled: boolean
  pnpmVirtualStoreProvidedByResourcePack: boolean
  packageSymlinksProvidedByPackage: boolean
  generatedAt: string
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
  inputs: PackageSizeInput[]
  largestInputs: PackageSizeInput[]
}

interface PackageJsonSummary {
  name: string
  relativePath: string
  packageDirectory: string
  dependencies: string[]
  workspaceDependencies: string[]
  externalDependencies: string[]
}

interface DependencyLayoutSummary {
  portable: false
  strategy: 'pnpm-linked-node-modules'
  rootNodeModulesExists: boolean
  pnpmVirtualStoreExists: boolean
  dependencyCount: number
  symlinkDependencyCount: number
  directoryDependencyCount: number
  missingDependencyCount: number
  nonPortableReasons: string[]
  nextSteps: string[]
  dependencies: DependencyLinkSummary[]
  copyPlan: DependencyCopyPlan
}

interface DependencyLinkSummary {
  requestedBy: string
  requestedByPath: string
  name: string
  nodeModulesPath: string
  linkType: 'symlink' | 'directory' | 'missing' | 'file' | 'other'
  linkTarget?: string
  resolvedTarget?: string
  targetWithinOpenDesignRoot?: boolean
}

interface DependencyCopyPlan {
  mode: 'dereference-pnpm-symlinks'
  ready: false
  reason: string
  entryCount: number
  uniqueSourceCount: number
  unresolvedEntryCount: number
  materializationPlan: DependencyMaterializationPlan
  blockedBy: string[]
  entries: DependencyCopyPlanEntry[]
}

interface StandaloneReadiness {
  status: 'ready-after-install-materialization'
  launchFromInstalledRoot: true
  installRootContract: {
    cwd: '.'
    command: string[]
    node: string | null
    dependencyModeRequired: 'install-root-pnpm-prod-materialized'
  }
  copyPlanReady: false
  blockers: []
  nextSteps: string[]
}

interface DependencyCopyPlanEntry {
  requestedBy: string
  requestedByPath: string
  name: string
  sourceKind: 'workspace-package' | 'pnpm-store' | 'node-modules-directory' | 'missing' | 'other'
  sourcePath?: string
  destinationPath: string
  linkPath: string
  originalLinkTarget?: string
  targetWithinOpenDesignRoot?: boolean
}

interface DependencyMaterializationPlan {
  strategy: 'pruned-dereferenced-node-modules'
  status: 'blocked'
  installRootRelativePath: '.'
  nodeModulesRoot: 'node_modules'
  directEntryPoints: DependencyMaterializationEntryPoint[]
  transitiveClosure: {
    status: 'blocked'
    entryPointCount: number
    dependencyNameCount: number
    resolvedPackageCount: number
    unresolvedPackageCount: number
    traversalFields: Array<'dependencies' | 'optionalDependencies' | 'peerDependencies'>
    queue: DependencyMaterializationQueueEntry[]
  }
  blockedNativePackages: DependencyNativePackageBlocker[]
  isolatedInstallRootVerification: {
    status: 'blocked'
    commands: DependencyVerificationCommand[]
  }
  checklist: DependencyMaterializationChecklistItem[]
}

interface DependencyMaterializationEntryPoint {
  requestedBy: string
  requestedByPath: string
  name: string
  sourcePath?: string
  destinationPath: string
  sourceKind: DependencyCopyPlanEntry['sourceKind']
}

interface DependencyMaterializationQueueEntry {
  requestedBy: string
  requestedByPath: string
  dependencyName: string
  dependencyRange: string
  sourcePackagePath?: string
  sourcePackageName?: string
  resolvedPath?: string
  destinationPath: string
  status: 'resolved' | 'unresolved' | 'skipped-peer'
  sourceKind: DependencyCopyPlanEntry['sourceKind'] | 'peer-dependency'
}

interface DependencyNativePackageBlocker {
  name: string
  reason: string
  packagePath?: string
  requestedBy?: string[]
}

interface DependencyVerificationCommand {
  id: string
  cwd: '<isolated-install-root>/open-design'
  command: string[]
  node: string | null
  environment: Record<string, string>
  purpose: string
}

interface DependencyMaterializationChecklistItem {
  id: string
  status: 'blocked' | 'pending'
  description: string
  command?: string[]
  dependsOn?: string[]
}

interface OpenDesignRuntimeManifest {
  schemaVersion: 'simulator-open-design-runtime-manifest-v0'
  id: 'open-design'
  mode: 'install-root-materialized'
  standalone: true
  dependencyMode: 'install-root-pnpm-prod-materialized'
  generatedAt: string
  runtime: {
    command: string[]
    node: string | null
    packageManager: string | null
  }
  adapter: {
    type: 'open-design-sidecars'
    profile: 'packaged-headless'
    cwd: '.'
    readiness: 'reported-web-url'
  }
  ui: {
    mode: 'embedded-localhost'
    route: '/host-apps/open-design'
    title: 'OpenDesign'
    urlTemplate: '${reportedUrl}'
  }
  health: {
    type: 'reported-url'
    timeoutMs: 30000
    usesReportedUrl: true
  }
  requirements: {
    runtimes: Array<{
      name: string
      command: string
      versionArgs: string[]
      minVersion: string
      maxVersionExclusive: string
      installHint: string
    }>
  }
  requiredArtifacts: string[]
  expectedRootMarkers: string[]
  packageInputs: {
    files: string[]
    directories: string[]
    excludedDirectoryNames: string[]
    excludedRelativePrefixes: string[]
  }
  installRootManifests: InstallRootManifestsSummary
  dependencyMaterialization: OpenDesignDependencyMaterializationReport
  packageManifests: PackageJsonSummary[]
  dependencyLayout: DependencyLayoutSummary
  standaloneReadiness: StandaloneReadiness
  unresolvedDependencies: {
    externalNodeModulesRequired: false
    reason: string
    copyPlanReady: false
    blockedBy: string[]
    nextSteps: string[]
    workspaceDependencies: string[]
    externalDependencies: string[]
    knownNativeDependencies: string[]
  }
}

interface OpenDesignDependencyMaterializationReport {
  schemaVersion: 'simulator-open-design-dependency-materialization-v0'
  strategy: 'runtime-pruned-pnpm-prod-install'
  status: 'requires-install-materialization' | 'provided-by-resource-pack'
  standaloneReady: true
  installRoot: '.'
  nodeModulesBundled: boolean
  pnpmVirtualStoreProvidedByResourcePack: boolean
  pnpmVirtualStoreResourcePackId?: string
  packageSymlinksProvided?: boolean
  installRootManifests: InstallRootManifestsSummary
  isolatedInstallRootVerification: {
    installCommand: string[]
    launchCommand: string[]
    requiredBeforeStandalone: string[]
  }
  knownNativeDependencies: string[]
  notes: string[]
}

interface InstallRootManifestsSummary {
  strategy: 'runtime-pruned-pnpm-workspace'
  status: 'prepared'
  packageManager: string | null
  installCommand: string[]
  workspacePackages: string[]
  excludedWorkspacePackages: string[]
  removedRootDevDependencies: string[]
  prunedWorkspaceDependencies: Array<{
    relativePath: string
    removedDependencies: string[]
  }>
  files: Array<{
    relativePath: string
    source: 'generated-runtime-root' | 'generated-runtime-workspace' | 'generated-runtime-package'
    packageName?: string
    dependencyCount?: number
    removedDependencyCount?: number
    removedDevDependencyCount?: number
  }>
  notes: string[]
}

interface PrunedInstallRootFiles {
  files: Map<string, Buffer>
  summary: InstallRootManifestsSummary
}

const OPEN_DESIGN_PACKAGE_DIRS = [
  'apps/packaged/dist',
  'apps/daemon/dist',
  'apps/web/dist',
  'apps/web/.next',
  'apps/web/public',
  'packages/agui-adapter/dist',
  'packages/components/dist',
  'packages/contracts/dist',
  'packages/diagnostics/dist',
  'packages/download/dist',
  'packages/host/dist',
  'packages/launcher-proto/dist',
  'packages/platform/dist',
  'packages/plugin-runtime/dist',
  'packages/registry-protocol/dist',
  'packages/release/dist',
  'packages/sidecar/dist',
  'packages/sidecar-proto/dist',
] as const

const OPEN_DESIGN_PACKAGE_FILES = [
  'LICENSE',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'apps/packaged/package.json',
  'apps/daemon/package.json',
  'apps/daemon/bin/od.mjs',
  'apps/web/package.json',
  'apps/web/next.config.ts',
  'packages/agui-adapter/package.json',
  'packages/components/package.json',
  'packages/contracts/package.json',
  'packages/diagnostics/package.json',
  'packages/download/package.json',
  'packages/host/package.json',
  'packages/launcher-proto/package.json',
  'packages/platform/package.json',
  'packages/plugin-runtime/package.json',
  'packages/registry-protocol/package.json',
  'packages/release/package.json',
  'packages/sidecar/package.json',
  'packages/sidecar-proto/package.json',
] as const

const OPEN_DESIGN_RUNTIME_PACKAGE_MANIFESTS = [
  'apps/packaged/package.json',
  'apps/daemon/package.json',
  'apps/web/package.json',
  'packages/agui-adapter/package.json',
  'packages/components/package.json',
  'packages/contracts/package.json',
  'packages/diagnostics/package.json',
  'packages/download/package.json',
  'packages/host/package.json',
  'packages/launcher-proto/package.json',
  'packages/platform/package.json',
  'packages/plugin-runtime/package.json',
  'packages/registry-protocol/package.json',
  'packages/release/package.json',
  'packages/sidecar/package.json',
  'packages/sidecar-proto/package.json',
] as const

const OPEN_DESIGN_RUNTIME_PACKAGE_DIRECTORIES = OPEN_DESIGN_RUNTIME_PACKAGE_MANIFESTS
  .map((relativePath) => normalizePath(path.dirname(relativePath)))

const OPEN_DESIGN_INSTALL_ROOT_INSTALL_COMMAND = [
  'corepack',
  'pnpm',
  'install',
  '--prod',
  '--no-frozen-lockfile',
] as const

const OPEN_DESIGN_HEADLESS_PRUNED_WORKSPACE_DEPENDENCIES: Record<string, string[]> = {
  'apps/packaged/package.json': ['@open-design/desktop'],
}

const OPEN_DESIGN_HEADLESS_PRUNED_RUNTIME_DEPENDENCIES: Record<string, string[]> = {
  'apps/web/package.json': ['lucide-react', 'openai', 'posthog-js'],
}

const OPEN_DESIGN_EXTRA_BUILT_DEPENDENCIES = [
  'node-pty',
] as const

const EXCLUDED_DIR_NAMES = new Set([
  '.git',
  '.turbo',
  'coverage',
  'node_modules',
])

const EXCLUDED_RELATIVE_PREFIXES = [
  'apps/web/.next/cache',
] as const

const EXPECTED_ROOT_MARKERS = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'SIMULATOR_RUNTIME_MANIFEST.json',
  'SIMULATOR_DEPENDENCY_MATERIALIZATION.json',
  'apps/daemon/bin/od.mjs',
  ...OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS,
]

const RUNTIME_NODE_MODULES_RESOURCE_PACK_ID = 'open-design-runtime-node-modules'
const RUNTIME_NODE_MODULES_RESOURCE_PACK_MANIFEST_FILE = 'RESOURCE_PACK_MANIFEST.json'
const RUNTIME_NODE_MODULES_RESOURCE_PACK_SYMLINKS_FILE = 'RESOURCE_PACK_SYMLINKS.json'
const PACKAGE_SYMLINKS_MANIFEST = 'SIMULATOR_PACKAGE_SYMLINKS.json'
const PACKAGE_SIZE_REPORT_FILE = 'open-design-package-size-report.json'
const TARGET_NODE_PTY_PREBUILD = `${process.platform}-${process.arch}`
const RUNTIME_PEER_DEPENDENCY_ALLOWLIST = new Set([
  '@opentelemetry/api',
  'react',
  'react-dom',
])

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  const result = createOpenDesignPackage(options)

  console.log(JSON.stringify({
    mode: 'install-root-materialized',
    dependencyMode: 'install-root-pnpm-prod-materialized',
    note: 'This package becomes launch-ready after Proma Host installer runs the fixed pnpm production install inside the installed root.',
    ...formatPackageResultForCli(result, options.dryRun),
  }, null, 2))
}

function parseArgs(args: string[]): CliOptions {
  let openDesignRoot = process.env.PROMA_OPEN_DESIGN_ROOT?.trim() || defaultOpenDesignRoot
  let outDir = process.env.PROMA_OPEN_DESIGN_PACKAGE_OUT_DIR?.trim() || defaultOutDir
  let dryRun = process.env.PROMA_OPEN_DESIGN_PACKAGE_DRY_RUN === '1'
  let externalizeRuntimeNodeModules = process.env.PROMA_OPEN_DESIGN_PACKAGE_EXTERNALIZE_RUNTIME_NODE_MODULES === '1'
  let linkRuntimeNodeModules = process.env.PROMA_OPEN_DESIGN_PACKAGE_LINK_RUNTIME_NODE_MODULES === '1'

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    const next = args[index + 1]
    if (arg === '--open-design-root' && next) {
      openDesignRoot = next
      index += 1
      continue
    }
    if (arg === '--out-dir' && next) {
      outDir = next
      index += 1
      continue
    }
    if (arg === '--dry-run') {
      dryRun = true
      continue
    }
    if (arg === '--externalize-runtime-node-modules') {
      externalizeRuntimeNodeModules = true
      continue
    }
    if (arg === '--link-runtime-node-modules') {
      externalizeRuntimeNodeModules = true
      linkRuntimeNodeModules = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      printHelp()
      process.exit(0)
    }
    throw new Error(`Unknown argument: ${arg}`)
  }
  if (linkRuntimeNodeModules) externalizeRuntimeNodeModules = true

  return {
    openDesignRoot: path.resolve(openDesignRoot),
    outDir: path.resolve(outDir),
    dryRun,
    externalizeRuntimeNodeModules,
    linkRuntimeNodeModules,
  }
}

function printHelp(): void {
  console.log([
    'Usage: bun run scripts/package-open-design-host-app.ts [--open-design-root <path>] [--out-dir <path>] [--dry-run] [--externalize-runtime-node-modules] [--link-runtime-node-modules]',
    '',
    'Creates a source-layout OpenDesign Host App package zip and catalog JSON.',
    '--dry-run prints the runtime manifest and package input summary without writing zip/catalog files.',
    '--externalize-runtime-node-modules writes node_modules/.pnpm to a resource pack and declares a mount for the installed module.',
    '--link-runtime-node-modules writes package-level node_modules symlinks so install can skip pnpm materialization after mounting the resource pack.',
    'The output is useful for installer/catalog validation, but is not standalone until dependency bundling is solved.',
  ].join('\n'))
}

function createOpenDesignPackage(options: CliOptions): PackageResult {
  assertOpenDesignRoot(options.openDesignRoot)
  assertRequiredArtifacts(options.openDesignRoot)
  const packageVersion = readPackageVersion(options.openDesignRoot)
  const installRootFiles = createPrunedInstallRootFiles(options.openDesignRoot)
  const runtimeManifest = createOpenDesignRuntimeManifest(options.openDesignRoot, installRootFiles.summary, {
    externalizeRuntimeNodeModules: options.externalizeRuntimeNodeModules,
    linkRuntimeNodeModules: options.linkRuntimeNodeModules,
  })
  const inputStats = collectPackageInputStats(options.openDesignRoot, installRootFiles.files)
  const runtimeManifestBuffer = Buffer.from(JSON.stringify(runtimeManifest, null, 2), 'utf-8')
  const modulePackageBuffer = createModulePackageManifestBuffer(runtimeManifest, packageVersion, options.openDesignRoot)
  const dependencyMaterializationBuffer = Buffer.from(
    JSON.stringify(runtimeManifest.dependencyMaterialization, null, 2),
    'utf-8',
  )
  const generatedInstallRootMetadata = collectGeneratedPackageMetadata(
    [...installRootFiles.files.entries()].map(([relativePath, buffer]) => ({ relativePath, buffer })),
  )

  if (options.dryRun) {
    const packageSizeReport = createPackageSizeReport({
      runtimeManifest,
      inputStats,
      generatedMetadata: [
        ...generatedInstallRootMetadata,
        ...collectGeneratedPackageMetadata([
          { relativePath: 'SIMULATOR_RUNTIME_MANIFEST.json', buffer: runtimeManifestBuffer },
          { relativePath: 'SIMULATOR_MODULE_PACKAGE.json', buffer: modulePackageBuffer },
          { relativePath: 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json', buffer: dependencyMaterializationBuffer },
        ]),
      ],
    })
    return {
      fileCount: packageSizeReport.totals.fileCount,
      uncompressedBytes: packageSizeReport.totals.uncompressedBytes,
      expectedRootMarkers: EXPECTED_ROOT_MARKERS,
      runtimeManifest,
      packageSizeReport,
    }
  }

  mkdirSync(options.outDir, { recursive: true })

  const archivePath = path.join(options.outDir, 'open-design-source-layout.zip')
  const catalogPath = path.join(options.outDir, 'host-app-catalog.open-design.json')
  const runtimeManifestPath = path.join(options.outDir, 'open-design-runtime-manifest.json')
  const dependencyMaterializationReportPath = path.join(options.outDir, 'open-design-dependency-materialization-report.json')
  const packageSizeReportPath = path.join(options.outDir, PACKAGE_SIZE_REPORT_FILE)
  const runtimeNodeModulesResourcePack = options.externalizeRuntimeNodeModules
    ? createRuntimeNodeModulesResourcePack({
        outDir: options.outDir,
        openDesignRoot: options.openDesignRoot,
        packageVersion,
        runtimeManifest,
      })
    : undefined
  const packagedModulePackageBuffer = createModulePackageManifestBuffer(
    runtimeManifest,
    packageVersion,
    options.openDesignRoot,
    runtimeNodeModulesResourcePack,
  )
  const packageSymlinksManifestBuffer = options.linkRuntimeNodeModules
    ? createPackageSymlinksManifestBuffer(createOpenDesignPackageSymlinkRecords(runtimeManifest))
    : undefined
  const generatedMetadata = [
    ...generatedInstallRootMetadata,
    ...collectGeneratedPackageMetadata([
      { relativePath: 'SIMULATOR_RUNTIME_MANIFEST.json', buffer: runtimeManifestBuffer },
      { relativePath: 'SIMULATOR_MODULE_PACKAGE.json', buffer: packagedModulePackageBuffer },
      { relativePath: 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json', buffer: dependencyMaterializationBuffer },
      { relativePath: PACKAGE_SYMLINKS_MANIFEST, buffer: packageSymlinksManifestBuffer },
    ]),
  ]
  const zip = new AdmZip()
  let fileCount = 0

  for (const file of OPEN_DESIGN_PACKAGE_FILES) {
    const generatedFile = installRootFiles.files.get(file)
    if (generatedFile) {
      zip.addFile(toZipPath(file), generatedFile)
      fileCount += 1
      continue
    }
    if (addFileIfExists(zip, options.openDesignRoot, file)) fileCount += 1
  }
  for (const directory of OPEN_DESIGN_PACKAGE_DIRS) {
    fileCount += addDirectory(zip, options.openDesignRoot, directory)
  }

  zip.addFile('open-design/SIMULATOR_RUNTIME_MANIFEST.json', runtimeManifestBuffer)
  fileCount += 1

  zip.addFile('open-design/SIMULATOR_MODULE_PACKAGE.json', packagedModulePackageBuffer)
  fileCount += 1

  zip.addFile('open-design/SIMULATOR_DEPENDENCY_MATERIALIZATION.json', dependencyMaterializationBuffer)
  fileCount += 1
  if (packageSymlinksManifestBuffer) {
    zip.addFile(`open-design/${PACKAGE_SYMLINKS_MANIFEST}`, packageSymlinksManifestBuffer)
    fileCount += 1
  }

  zip.writeZip(archivePath)
  const sha256 = sha256File(archivePath)
  const sizeBytes = statSync(archivePath).size
  const packageSizeReport = createPackageSizeReport({
    runtimeManifest,
    inputStats,
    generatedMetadata,
    archivePath,
    archiveSizeBytes: sizeBytes,
    runtimeNodeModulesResourcePack,
  })
  const catalog = {
    schemaVersion: 'host-app-module-catalog-v0',
    packages: [
      {
        id: 'open-design',
        installation: {
          source: 'downloadable',
          channel: 'stable',
          version: packageVersion,
          installHint: runtimeNodeModulesResourcePack
            ? 'OpenDesign package with a pnpm virtual-store resource pack seed. A pnpm production materialization step is still required before launch.'
            : 'OpenDesign source-layout package generated from local build outputs. Dependencies are not bundled yet.',
          downloadUrl: pathToFileURL(archivePath).toString(),
          archiveType: 'zip',
          sha256,
          sizeBytes,
          expectedRootMarkers: EXPECTED_ROOT_MARKERS,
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
          resourceDependencies: createOpenDesignResourceDependencies({
            includeRuntimeNodeModulesResourcePack: options.externalizeRuntimeNodeModules,
            runtimeNodeModulesResourcePack,
          }),
        },
      },
    ],
  }
  writeJson(catalogPath, catalog)
  writeJson(runtimeManifestPath, runtimeManifest)
  writeJson(dependencyMaterializationReportPath, runtimeManifest.dependencyMaterialization)
  writeJson(packageSizeReportPath, packageSizeReport)

  return {
    archivePath,
    catalogPath,
    runtimeManifestPath,
    dependencyMaterializationReportPath,
    packageSizeReportPath,
    runtimeNodeModulesResourcePack,
    sha256,
    sizeBytes,
    fileCount,
    uncompressedBytes: packageSizeReport.totals.sourceUncompressedBytes + packageSizeReport.totals.generatedUncompressedBytes,
    expectedRootMarkers: EXPECTED_ROOT_MARKERS,
    runtimeManifest,
    packageSizeReport,
  }
}

function formatPackageResultForCli(result: PackageResult, includeRuntimeManifest: boolean): Record<string, unknown> {
  const { runtimeManifest, ...rest } = result
  return {
    ...rest,
    runtimeManifestSummary: {
      standalone: runtimeManifest.standalone,
      dependencyMode: runtimeManifest.dependencyMode,
      packageManifestCount: runtimeManifest.packageManifests.length,
      workspaceDependencyCount: runtimeManifest.unresolvedDependencies.workspaceDependencies.length,
      externalDependencyCount: runtimeManifest.unresolvedDependencies.externalDependencies.length,
      knownNativeDependencyCount: runtimeManifest.unresolvedDependencies.knownNativeDependencies.length,
      installRootManifestFileCount: runtimeManifest.installRootManifests.files.length,
      installRootWorkspacePackageCount: runtimeManifest.installRootManifests.workspacePackages.length,
      installRootPrunedWorkspaceDependencyCount: runtimeManifest.installRootManifests.prunedWorkspaceDependencies
        .reduce((total, item) => total + item.removedDependencies.length, 0),
      symlinkDependencyCount: runtimeManifest.dependencyLayout.symlinkDependencyCount,
      missingDependencyCount: runtimeManifest.dependencyLayout.missingDependencyCount,
    },
    ...(includeRuntimeManifest ? { runtimeManifest } : {}),
  }
}

function createModulePackageManifestBuffer(
  runtimeManifest: OpenDesignRuntimeManifest,
  version: string | undefined,
  openDesignRoot: string,
  runtimeNodeModulesResourcePack?: RuntimeNodeModulesResourcePackResult,
): Buffer {
  return Buffer.from(JSON.stringify(omitUndefinedValues({
    schemaVersion: 'simulator-host-app-package-v0',
    id: 'open-design',
    channel: 'stable',
    version,
    mode: 'install-root-materialized',
    dependencyMode: runtimeManifest.dependencyMode,
    createdAt: new Date().toISOString(),
    provenance: createOpenDesignHostAppPackageProvenance(openDesignRoot),
    runtimeManifest: 'SIMULATOR_RUNTIME_MANIFEST.json',
    dependencyMaterializationReport: 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json',
    dependencyMaterialization: runtimeManifest.dependencyMaterialization,
    requiredArtifacts: OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS,
    runtimeDependencies: [
      {
        id: 'node',
        name: 'Node.js',
        version: '>=24 <25',
        required: true,
      },
    ],
    resourceDependencies: createOpenDesignResourceDependencies({
      includeRuntimeNodeModulesResourcePack: runtimeManifest.dependencyMaterialization.pnpmVirtualStoreProvidedByResourcePack,
      runtimeNodeModulesResourcePack,
    }),
  }), null, 2), 'utf-8')
}

function createOpenDesignHostAppPackageProvenance(openDesignRoot: string): OpenDesignHostAppPackageProvenance {
  const warnings: string[] = []
  const builderGit = readGitInfo(electronDir)
  const sourceGit = readGitInfo(openDesignRoot)
  const builderPackage = readPackageInfo(path.join(electronDir, 'package.json'))
  const sourcePackage = readPackageInfo(path.join(openDesignRoot, 'package.json'))

  if (!builderGit) {
    warnings.push('builder git provenance unavailable; git command failed or source root is not a git repository')
  }
  if (!sourceGit) {
    warnings.push('open-design git provenance unavailable; git command failed or source root is not a git repository')
  }

  return {
    schemaVersion: 'simulator-host-app-package-provenance-v0',
    generatedAt: new Date().toISOString(),
    platform: {
      os: process.platform,
      arch: process.arch,
      platformArch: `${process.platform}-${process.arch}`,
    },
    builder: {
      name: '@proma/electron',
      ...(builderPackage?.version ? { version: builderPackage.version } : {}),
      script: 'package-open-design-host-app.ts',
      tools: readToolVersions(),
      ...(builderGit ? { git: builderGit } : {}),
    },
    source: {
      id: 'open-design',
      ...(sourcePackage ? { package: sourcePackage } : {}),
      ...(sourceGit ? { git: sourceGit } : {}),
    },
    warnings,
  }
}

function createOpenDesignResourceDependencies(options: {
  includeRuntimeNodeModulesResourcePack?: boolean
  runtimeNodeModulesResourcePack?: RuntimeNodeModulesResourcePackResult
} = {}): Array<Record<string, unknown>> {
  const dependencies: Array<Record<string, unknown>> = [
    {
      id: 'open-design-resources',
      name: 'OpenDesign resources',
      required: true,
      delivery: 'bundled',
    },
  ]

  if (options.includeRuntimeNodeModulesResourcePack || options.runtimeNodeModulesResourcePack) {
    const resourcePack = options.runtimeNodeModulesResourcePack
    dependencies.push(omitUndefinedValues({
      id: RUNTIME_NODE_MODULES_RESOURCE_PACK_ID,
      name: 'OpenDesign runtime node_modules',
      version: resourcePack ? `>=${resourcePack.version}` : undefined,
      required: true,
      delivery: 'resource-pack',
      downloadUrl: resourcePack ? pathToFileURL(resourcePack.archivePath).toString() : undefined,
      archiveType: resourcePack ? 'zip' : undefined,
      sha256: resourcePack?.sha256,
      sizeBytes: resourcePack?.sizeBytes,
      resourceDirectoryName: RUNTIME_NODE_MODULES_RESOURCE_PACK_ID,
      manifestFileName: RUNTIME_NODE_MODULES_RESOURCE_PACK_MANIFEST_FILE,
      mounts: [
        {
          source: 'node_modules/.pnpm',
          target: 'node_modules/.pnpm',
          kind: 'symlink-directory',
        },
      ],
    }))
  }

  return dependencies
}

function createRuntimeNodeModulesResourcePack(options: {
  outDir: string
  openDesignRoot: string
  packageVersion: string | undefined
  runtimeManifest: OpenDesignRuntimeManifest
}): RuntimeNodeModulesResourcePackResult {
  const resourceDirectoryName = RUNTIME_NODE_MODULES_RESOURCE_PACK_ID
  const manifestFileName = RUNTIME_NODE_MODULES_RESOURCE_PACK_MANIFEST_FILE
  const archivePath = path.join(options.outDir, `${resourceDirectoryName}.zip`)
  const version = options.packageVersion ?? '0.0.0'
  const pnpmStorePath = path.join(options.openDesignRoot, 'node_modules', '.pnpm')
  if (!existsSync(pnpmStorePath) || !lstatSync(pnpmStorePath).isDirectory()) {
    throw new Error('OpenDesign runtime node_modules resource pack requires node_modules/.pnpm to exist')
  }

  const zip = new AdmZip()
  const resourceManifestBuffer = Buffer.from(JSON.stringify({
    schemaVersion: 'host-app-resource-pack-v0',
    id: RUNTIME_NODE_MODULES_RESOURCE_PACK_ID,
    version,
  }, null, 2), 'utf-8')
  const packageSources = collectRuntimePnpmStorePackageSources(options.openDesignRoot, options.runtimeManifest)
  const symlinks: PackageSymlinkRecord[] = [...packageSources.symlinks]
  let fileCount = 0
  let uncompressedBytes = resourceManifestBuffer.length

  zip.addFile(`${resourceDirectoryName}/${manifestFileName}`, resourceManifestBuffer)
  fileCount += 1
  for (const packageDirectory of packageSources.packageDirectories) {
    fileCount += addDirectoryToResourcePackZipWithSymlinkManifest(
      zip,
      options.openDesignRoot,
      packageDirectory,
      resourceDirectoryName,
      symlinks,
    )
    uncompressedBytes += collectDirectoryInputStatsWithExclusions(
      options.openDesignRoot,
      packageDirectory,
      shouldExcludeRuntimeNodeModulesEntry,
      false,
    ).uncompressedBytes
  }
  if (symlinks.length > 0) {
    const symlinksManifestBuffer = createPackageSymlinksManifestBuffer(symlinks)
    zip.addFile(`${resourceDirectoryName}/${RUNTIME_NODE_MODULES_RESOURCE_PACK_SYMLINKS_FILE}`, symlinksManifestBuffer)
    fileCount += 1
    uncompressedBytes += symlinksManifestBuffer.length
  }

  zip.writeZip(archivePath)

  return {
    id: RUNTIME_NODE_MODULES_RESOURCE_PACK_ID,
    name: 'OpenDesign runtime node_modules',
    version,
    archivePath,
    sha256: sha256File(archivePath),
    sizeBytes: statSync(archivePath).size,
    fileCount,
    uncompressedBytes,
    resourceDirectoryName,
    manifestFileName,
  }
}

function collectRuntimePnpmStorePackageSources(
  openDesignRoot: string,
  runtimeManifest: OpenDesignRuntimeManifest,
): RuntimePnpmStorePackageSources {
  const copyPlan = runtimeManifest.dependencyLayout.copyPlan
  const initialPaths = uniqueSorted([
    ...copyPlan.entries.map((entry) => entry.sourcePath),
    ...copyPlan.materializationPlan.transitiveClosure.queue.map((entry) => entry.resolvedPath),
  ].filter((value): value is string => Boolean(value)))
    .filter(isPnpmStorePackagePath)

  if (initialPaths.length === 0) {
    return {
      packageDirectories: ['node_modules/.pnpm'],
      symlinks: [],
    }
  }

  const packageDirectories = new Set<string>()
  const symlinks = new Map<string, PackageSymlinkRecord>()
  const visited = new Set<string>()

  const visit = (sourcePath: string): void => {
    const materializedPath = materializeRuntimePnpmStoreSource(openDesignRoot, sourcePath, symlinks)
    if (!materializedPath || visited.has(materializedPath)) return
    visited.add(materializedPath)
    packageDirectories.add(materializedPath)

    const packageJsonPath = path.join(openDesignRoot, materializedPath, 'package.json')
    if (!existsSync(packageJsonPath)) return
    const packageJson = readJsonFile(packageJsonPath) as {
      dependencies?: Record<string, unknown>
      optionalDependencies?: Record<string, unknown>
      peerDependencies?: Record<string, unknown>
    }
    const dependencyNames = uniqueSorted([
      ...Object.keys(packageJson.dependencies ?? {}),
      ...Object.keys(packageJson.optionalDependencies ?? {}),
      ...Object.keys(packageJson.peerDependencies ?? {})
        .filter((dependencyName) => RUNTIME_PEER_DEPENDENCY_ALLOWLIST.has(dependencyName)),
    ])
    for (const dependencyName of dependencyNames) {
      const resolvedPath = resolveTransitiveDependencyPath(openDesignRoot, materializedPath, dependencyName)
      if (resolvedPath && isPnpmStorePackagePath(resolvedPath)) visit(resolvedPath)
    }
  }

  for (const sourcePath of initialPaths) visit(sourcePath)

  return {
    packageDirectories: uniqueSorted([...packageDirectories]),
    symlinks: uniqueSortedSymlinks([...symlinks.values()]),
  }
}

function createOpenDesignPackageSymlinkRecords(runtimeManifest: OpenDesignRuntimeManifest): PackageSymlinkRecord[] {
  return uniqueSortedSymlinks(runtimeManifest.dependencyLayout.copyPlan.entries
    .filter((entry) => entry.sourcePath && entry.sourceKind !== 'missing')
    .map((entry) => ({
      path: entry.destinationPath,
      target: normalizePath(path.relative(path.dirname(entry.destinationPath), entry.sourcePath as string)),
    })))
}

function isPnpmStorePackagePath(relativePath: string): boolean {
  return normalizePath(relativePath).startsWith('node_modules/.pnpm/')
}

function materializeRuntimePnpmStoreSource(
  openDesignRoot: string,
  sourcePath: string,
  symlinks: Map<string, PackageSymlinkRecord>,
): string | null {
  const normalizedSourcePath = normalizePath(sourcePath)
  if (!isPnpmStorePackagePath(normalizedSourcePath)) return null

  const absolutePath = path.join(openDesignRoot, normalizedSourcePath)
  if (!existsSync(absolutePath)) return null
  const stats = lstatSync(absolutePath)
  if (stats.isSymbolicLink()) {
    const target = normalizePath(readlinkSync(absolutePath))
    symlinks.set(`${normalizedSourcePath}\0${target}`, {
      path: normalizedSourcePath,
      target,
    })

    const resolvedTarget = normalizePath(path.relative(openDesignRoot, realpathSync(absolutePath)))
    return isPnpmStorePackagePath(resolvedTarget) ? resolvedTarget : null
  }
  if (!stats.isDirectory()) return null
  return normalizedSourcePath
}

function createPrunedInstallRootFiles(openDesignRoot: string): PrunedInstallRootFiles {
  const rootPackageJson = readJsonFile(path.join(openDesignRoot, 'package.json')) as Record<string, unknown>
  const files = new Map<string, Buffer>()
  const fileSummaries: InstallRootManifestsSummary['files'] = []
  const prunedWorkspaceDependencies: InstallRootManifestsSummary['prunedWorkspaceDependencies'] = []
  const packageManager = typeof rootPackageJson.packageManager === 'string' ? rootPackageJson.packageManager : null
  const removedRootDevDependencies = sortedObjectKeys(rootPackageJson.devDependencies)
  const runtimePackageManifests = OPEN_DESIGN_RUNTIME_PACKAGE_MANIFESTS
    .filter((relativePath) => existsSync(path.join(openDesignRoot, relativePath)))
  const runtimePackageDirectories = runtimePackageManifests
    .map((relativePath) => normalizePath(path.dirname(relativePath)))
  const rootPackage = createPrunedRootPackageJson(rootPackageJson)
  const workspaceYaml = createPrunedPnpmWorkspaceYaml(rootPackageJson, runtimePackageDirectories)

  files.set('package.json', jsonBuffer(rootPackage))
  fileSummaries.push({
    relativePath: 'package.json',
    source: 'generated-runtime-root',
    packageName: typeof rootPackage.name === 'string' ? rootPackage.name : undefined,
    removedDevDependencyCount: removedRootDevDependencies.length,
  })

  files.set('pnpm-workspace.yaml', Buffer.from(workspaceYaml, 'utf-8'))
  fileSummaries.push({
    relativePath: 'pnpm-workspace.yaml',
    source: 'generated-runtime-workspace',
  })

  for (const relativePath of runtimePackageManifests) {
    const packageJson = readJsonFile(path.join(openDesignRoot, relativePath)) as Record<string, unknown>
    const prunedPackageJson = createPrunedRuntimePackageJson(relativePath, packageJson)
    const removedDependencies = sortedObjectKeys(packageJson.dependencies)
      .filter((name) => !(name in (prunedPackageJson.dependencies ?? {})))
    if (removedDependencies.length > 0) {
      prunedWorkspaceDependencies.push({ relativePath, removedDependencies })
    }
    files.set(relativePath, jsonBuffer(prunedPackageJson))
    fileSummaries.push({
      relativePath,
      source: 'generated-runtime-package',
      packageName: typeof prunedPackageJson.name === 'string' ? prunedPackageJson.name : undefined,
      dependencyCount: sortedObjectKeys(prunedPackageJson.dependencies).length,
      removedDependencyCount: removedDependencies.length,
      removedDevDependencyCount: sortedObjectKeys(packageJson.devDependencies).length,
    })
  }

  return {
    files,
    summary: {
      strategy: 'runtime-pruned-pnpm-workspace',
      status: 'prepared',
      packageManager,
      installCommand: [...OPEN_DESIGN_INSTALL_ROOT_INSTALL_COMMAND],
      workspacePackages: runtimePackageDirectories,
      excludedWorkspacePackages: [
        'apps/desktop',
        'apps/landing-page',
        'apps/telemetry-worker',
        'tools/*',
        'e2e',
      ],
      removedRootDevDependencies,
      prunedWorkspaceDependencies,
      files: fileSummaries,
      notes: [
        'Generated package manifests are written into the module archive instead of copying the source repository development manifests.',
        'The install root workspace excludes tools, e2e, and non-headless apps so pnpm does not require workspace packages that are absent from the downloadable module.',
        'The headless packaged runtime does not statically import @open-design/desktop/main, so @open-design/desktop is removed from apps/packaged dependencies for this package profile.',
        'lucide-react and openai are removed from apps/web dependencies for this package profile because the packaged OpenDesign web source does not import them.',
        'posthog-js is removed from apps/web install-root dependencies because the packaged web build already contains the lazy analytics chunks and the install root does not rebuild the web source.',
        'This prepares install-root dependency materialization, but the module remains non-standalone until node_modules are materialized and native packages are verified.',
      ],
    },
  }
}

function createPrunedRootPackageJson(rootPackageJson: Record<string, unknown>): Record<string, unknown> {
  return omitUndefinedValues({
    name: rootPackageJson.name,
    version: rootPackageJson.version,
    private: rootPackageJson.private,
    packageManager: rootPackageJson.packageManager,
    type: rootPackageJson.type,
    description: rootPackageJson.description,
    license: rootPackageJson.license,
    bin: rootPackageJson.bin,
    engines: rootPackageJson.engines,
    pnpm: createPrunedPnpmConfig(rootPackageJson),
  })
}

function createPrunedPnpmConfig(rootPackageJson: Record<string, unknown>): Record<string, unknown> | undefined {
  const pnpm = isRecord(rootPackageJson.pnpm) ? rootPackageJson.pnpm : undefined
  if (!pnpm) return undefined
  return omitUndefinedValues({
    ...pnpm,
    onlyBuiltDependencies: readOnlyBuiltDependencies(rootPackageJson),
  })
}

function createPrunedRuntimePackageJson(
  relativePath: string,
  packageJson: Record<string, unknown>,
): Record<string, unknown> {
  const sourceDependencies = isRecord(packageJson.dependencies) ? packageJson.dependencies : undefined
  const dependencies = sortRecordEntries({
    ...(sourceDependencies ?? {}),
  })
  for (const dependencyName of OPEN_DESIGN_HEADLESS_PRUNED_WORKSPACE_DEPENDENCIES[relativePath] ?? []) {
    delete dependencies[dependencyName]
  }
  for (const dependencyName of OPEN_DESIGN_HEADLESS_PRUNED_RUNTIME_DEPENDENCIES[relativePath] ?? []) {
    delete dependencies[dependencyName]
  }

  return omitUndefinedValues({
    name: packageJson.name,
    version: packageJson.version,
    private: packageJson.private,
    type: packageJson.type,
    main: packageJson.main,
    types: packageJson.types,
    exports: packageJson.exports,
    bin: packageJson.bin,
    files: packageJson.files,
    dependencies: Object.keys(dependencies).length > 0 ? dependencies : undefined,
    engines: packageJson.engines,
  })
}

function createPrunedPnpmWorkspaceYaml(
  rootPackageJson: Record<string, unknown>,
  runtimePackageDirectories: readonly string[],
): string {
  const lines = [
    'packages:',
    ...runtimePackageDirectories.map((packageDirectory) => `  - ${yamlString(packageDirectory)}`),
  ]
  const pnpm = isRecord(rootPackageJson.pnpm) ? rootPackageJson.pnpm : undefined
  const overrides = isRecord(pnpm?.overrides) ? pnpm.overrides : undefined
  const onlyBuiltDependencies = readOnlyBuiltDependencies(rootPackageJson)

  if (overrides && Object.keys(overrides).length > 0) {
    lines.push('', 'overrides:')
    for (const [name, value] of Object.entries(sortRecordEntries(overrides))) {
      lines.push(`  ${yamlString(name)}: ${yamlString(String(value))}`)
    }
  }

  if (onlyBuiltDependencies.length > 0) {
    lines.push('', 'onlyBuiltDependencies:')
    for (const dependencyName of onlyBuiltDependencies) {
      lines.push(`  - ${yamlString(dependencyName)}`)
    }
  }

  return `${lines.join('\n')}\n`
}

function readOnlyBuiltDependencies(rootPackageJson: Record<string, unknown>): string[] {
  const pnpm = isRecord(rootPackageJson.pnpm) ? rootPackageJson.pnpm : undefined
  const configured = Array.isArray(pnpm?.onlyBuiltDependencies)
    ? pnpm.onlyBuiltDependencies.filter((value): value is string => typeof value === 'string')
    : []
  return uniqueSorted([...configured, ...OPEN_DESIGN_EXTRA_BUILT_DEPENDENCIES])
}

function createDependencyMaterializationReport(
  installRootManifests: InstallRootManifestsSummary,
  knownNativeDependencies: readonly string[],
  options: {
    externalizeRuntimeNodeModules: boolean
    linkRuntimeNodeModules: boolean
  },
): OpenDesignDependencyMaterializationReport {
  return {
    schemaVersion: 'simulator-open-design-dependency-materialization-v0',
    strategy: 'runtime-pruned-pnpm-prod-install',
    status: options.linkRuntimeNodeModules ? 'provided-by-resource-pack' : 'requires-install-materialization',
    standaloneReady: true,
    installRoot: '.',
    nodeModulesBundled: options.linkRuntimeNodeModules,
    pnpmVirtualStoreProvidedByResourcePack: options.externalizeRuntimeNodeModules,
    pnpmVirtualStoreResourcePackId: options.externalizeRuntimeNodeModules
      ? RUNTIME_NODE_MODULES_RESOURCE_PACK_ID
      : undefined,
    packageSymlinksProvided: options.linkRuntimeNodeModules ? true : undefined,
    installRootManifests,
    isolatedInstallRootVerification: {
      installCommand: [...OPEN_DESIGN_INSTALL_ROOT_INSTALL_COMMAND],
      launchCommand: ['node', 'apps/packaged/dist/headless.mjs'],
      requiredBeforeStandalone: options.linkRuntimeNodeModules
        ? [
            'Unzip package into an isolated install root.',
            'Mount the OpenDesign runtime node_modules resource pack.',
            'Restore package-level and resource-pack-level symlinks from the provided manifests.',
            'Run apps/packaged/dist/headless.mjs and require a localhost reported URL plus HTTP 200 web health.',
          ]
        : [
            'Unzip package into an isolated install root.',
            'Run the fixed pnpm production install from that install root using the same Node 24 runtime that will launch OpenDesign.',
            'Run apps/packaged/dist/headless.mjs and require a localhost reported URL plus HTTP 200 web health.',
          ],
    },
    knownNativeDependencies: [...knownNativeDependencies],
    notes: [
      options.linkRuntimeNodeModules
        ? 'This OpenDesign package profile is launch-ready after the runtime resource pack is mounted and package-level symlinks are restored.'
        : 'This first-stage OpenDesign package materializes dependencies from npm/pnpm cache at install time; it is launch-ready after materialization, but it is not yet an offline dependency bundle.',
      options.externalizeRuntimeNodeModules && !options.linkRuntimeNodeModules
        ? 'The pnpm virtual store is provided as a resource pack seed, but pnpm production materialization is still required to create package-level node_modules links before launch.'
        : undefined,
      options.linkRuntimeNodeModules
        ? 'Package-level node_modules links are provided by SIMULATOR_PACKAGE_SYMLINKS.json, so the installer can skip pnpm materialization after mounting the resource pack.'
        : undefined,
      options.linkRuntimeNodeModules
        ? 'Future resource/runtime packs should further prune or split the signed dependency tree to reduce download size.'
        : 'Future resource/runtime packs should replace this online pnpm install with a signed dependency tree or packaged pnpm store.',
    ].filter((item): item is string => Boolean(item)),
  }
}

function createOpenDesignRuntimeManifest(
  openDesignRoot: string,
  installRootManifests: InstallRootManifestsSummary,
  options: {
    externalizeRuntimeNodeModules?: boolean
    linkRuntimeNodeModules?: boolean
  } = {},
): OpenDesignRuntimeManifest {
  const rootPackageJson = readJsonFile(path.join(openDesignRoot, 'package.json')) as {
    engines?: { node?: unknown }
    packageManager?: unknown
    pnpm?: { onlyBuiltDependencies?: unknown }
  }
  const packageManifests = OPEN_DESIGN_RUNTIME_PACKAGE_MANIFESTS
    .map((relativePath) => readPackageJsonSummary(openDesignRoot, relativePath, installRootManifests))
    .filter((summary): summary is PackageJsonSummary => Boolean(summary))
  const workspaceDependencies = uniqueSorted(packageManifests.flatMap((summary) => summary.workspaceDependencies))
  const externalDependencies = uniqueSorted(packageManifests.flatMap((summary) => summary.externalDependencies))
  const knownNativeDependencies = readOnlyBuiltDependencies(rootPackageJson)
  const runtimeCommand = ['node', 'apps/packaged/dist/headless.mjs']
  const node = typeof rootPackageJson.engines?.node === 'string' ? rootPackageJson.engines.node : null
  const dependencyLayout = createDependencyLayoutSummary(openDesignRoot, packageManifests, {
    knownNativeDependencies,
    runtimeCommand,
    node,
  })
  const standaloneReadiness = createStandaloneReadiness({
    runtimeCommand,
    node,
    dependencyLayout,
    knownNativeDependencies,
  })
  const dependencyMaterialization = createDependencyMaterializationReport(
    installRootManifests,
    knownNativeDependencies,
    {
      externalizeRuntimeNodeModules: options.externalizeRuntimeNodeModules === true,
      linkRuntimeNodeModules: options.linkRuntimeNodeModules === true,
    },
  )

  return {
    schemaVersion: 'simulator-open-design-runtime-manifest-v0',
    id: 'open-design',
    mode: 'install-root-materialized',
    standalone: true,
    dependencyMode: 'install-root-pnpm-prod-materialized',
    generatedAt: new Date().toISOString(),
    runtime: {
      command: runtimeCommand,
      node,
      packageManager: typeof rootPackageJson.packageManager === 'string' ? rootPackageJson.packageManager : null,
    },
    adapter: {
      type: 'open-design-sidecars',
      profile: 'packaged-headless',
      cwd: '.',
      readiness: 'reported-web-url',
    },
    ui: {
      mode: 'embedded-localhost',
      route: '/host-apps/open-design',
      title: 'OpenDesign',
      urlTemplate: '${reportedUrl}',
    },
    health: {
      type: 'reported-url',
      timeoutMs: 30000,
      usesReportedUrl: true,
    },
    requirements: {
      runtimes: [
        {
          name: 'Node.js',
          command: 'node',
          versionArgs: ['--version'],
          minVersion: '24.0.0',
          maxVersionExclusive: '25.0.0',
          installHint: 'OpenDesign downloadable packages require Node.js 24.x for dependency materialization and packaged-headless launch.',
        },
      ],
    },
    requiredArtifacts: [...OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS],
    expectedRootMarkers: EXPECTED_ROOT_MARKERS,
    packageInputs: {
      files: [...OPEN_DESIGN_PACKAGE_FILES],
      directories: [...OPEN_DESIGN_PACKAGE_DIRS],
      excludedDirectoryNames: [...EXCLUDED_DIR_NAMES].sort(),
      excludedRelativePrefixes: [...EXCLUDED_RELATIVE_PREFIXES],
    },
    installRootManifests,
    dependencyMaterialization,
    packageManifests,
    dependencyLayout,
    standaloneReadiness,
    unresolvedDependencies: {
      externalNodeModulesRequired: false,
      reason: formatStandaloneBlockerReason({
        dependencyLayout,
        standaloneReadiness,
        workspaceDependencies,
        externalDependencies,
        knownNativeDependencies,
      }),
      copyPlanReady: standaloneReadiness.copyPlanReady,
      blockedBy: standaloneReadiness.blockers,
      nextSteps: standaloneReadiness.nextSteps,
      workspaceDependencies,
      externalDependencies,
      knownNativeDependencies,
    },
  }
}

function readPackageJsonSummary(
  openDesignRoot: string,
  relativePath: string,
  installRootManifests?: InstallRootManifestsSummary,
): PackageJsonSummary | null {
  const absolutePath = path.join(openDesignRoot, relativePath)
  if (!existsSync(absolutePath)) return null
  const sourcePackageJson = readJsonFile(absolutePath) as Record<string, unknown>
  const packageJson = installRootManifests
    ? createPrunedRuntimePackageJson(relativePath, sourcePackageJson)
    : sourcePackageJson
  const dependenciesRecord = isRecord(packageJson.dependencies) ? packageJson.dependencies : {}
  const dependencies = Object.entries(dependenciesRecord)
    .filter(([name, version]) => typeof name === 'string' && typeof version === 'string')
    .map(([name, version]) => ({ name, version: version as string }))
  return {
    name: typeof packageJson.name === 'string' ? packageJson.name : relativePath,
    relativePath,
    packageDirectory: normalizePath(path.dirname(relativePath)),
    dependencies: dependencies.map((dependency) => dependency.name).sort(),
    workspaceDependencies: dependencies
      .filter((dependency) => dependency.version.startsWith('workspace:'))
      .map((dependency) => dependency.name)
      .sort(),
    externalDependencies: dependencies
      .filter((dependency) => !dependency.version.startsWith('workspace:'))
      .map((dependency) => dependency.name)
      .sort(),
  }
}

function createDependencyLayoutSummary(
  openDesignRoot: string,
  packageManifests: readonly PackageJsonSummary[],
  options: {
    knownNativeDependencies: readonly string[]
    runtimeCommand: string[]
    node: string | null
  },
): DependencyLayoutSummary {
  const dependencies = packageManifests.flatMap((summary) => (
    summary.dependencies.map((dependencyName) => inspectDependencyLink(openDesignRoot, summary, dependencyName))
  ))
  const symlinkDependencyCount = dependencies.filter((dependency) => dependency.linkType === 'symlink').length
  const directoryDependencyCount = dependencies.filter((dependency) => dependency.linkType === 'directory').length
  const missingDependencyCount = dependencies.filter((dependency) => dependency.linkType === 'missing').length
  const rootNodeModulesExists = existsSync(path.join(openDesignRoot, 'node_modules'))
  const pnpmVirtualStoreExists = existsSync(path.join(openDesignRoot, 'node_modules', '.pnpm'))
  const copyPlan = createDependencyCopyPlan(openDesignRoot, dependencies, options)

  return {
    portable: false,
    strategy: 'pnpm-linked-node-modules',
    rootNodeModulesExists,
    pnpmVirtualStoreExists,
    dependencyCount: dependencies.length,
    symlinkDependencyCount,
    directoryDependencyCount,
    missingDependencyCount,
    nonPortableReasons: buildDependencyLayoutNonPortableReasons({
      symlinkDependencyCount,
      missingDependencyCount,
      pnpmVirtualStoreExists,
    }),
    nextSteps: [
      'Build a pruned dependency tree with dereferenced runtime dependencies instead of copying pnpm symlinks.',
      'Keep native dependencies platform-scoped and verify them on the target Node 24 runtime.',
      'Only switch dependencyMode to standalone after a package installed in an isolated directory can launch without the source repo node_modules.',
    ],
    dependencies,
    copyPlan,
  }
}

function inspectDependencyLink(
  openDesignRoot: string,
  packageSummary: PackageJsonSummary,
  dependencyName: string,
): DependencyLinkSummary {
  const relativeNodeModulesPath = normalizePath(path.join(
    packageSummary.packageDirectory,
    'node_modules',
    ...dependencyName.split('/'),
  ))
  const absolutePath = path.join(openDesignRoot, relativeNodeModulesPath)
  const base = {
    requestedBy: packageSummary.name,
    requestedByPath: packageSummary.relativePath,
    name: dependencyName,
    nodeModulesPath: relativeNodeModulesPath,
  }

  if (!existsSync(absolutePath)) {
    return { ...base, linkType: 'missing' }
  }

  const stats = lstatSync(absolutePath)
  if (stats.isSymbolicLink()) {
    const linkTarget = readlinkSync(absolutePath)
    const resolvedTarget = path.resolve(path.dirname(absolutePath), linkTarget)
    return {
      ...base,
      linkType: 'symlink',
      linkTarget,
      resolvedTarget: normalizePath(path.relative(openDesignRoot, resolvedTarget)),
      targetWithinOpenDesignRoot: isPathInside(resolvedTarget, openDesignRoot),
    }
  }
  if (stats.isDirectory()) return { ...base, linkType: 'directory' }
  if (stats.isFile()) return { ...base, linkType: 'file' }
  return { ...base, linkType: 'other' }
}

function createDependencyCopyPlan(
  openDesignRoot: string,
  dependencies: readonly DependencyLinkSummary[],
  options: {
    knownNativeDependencies: readonly string[]
    runtimeCommand: string[]
    node: string | null
  },
): DependencyCopyPlan {
  const entries = dependencies.map(createDependencyCopyPlanEntry)
  const unresolvedEntryCount = entries.filter((entry) => !entry.sourcePath || entry.sourceKind === 'missing').length
  const materializationPlan = createDependencyMaterializationPlan(openDesignRoot, entries, options)

  return {
    mode: 'dereference-pnpm-symlinks',
    ready: false,
    reason: 'This is a materialization plan only. It resolves direct runtime dependency entry points and records the transitive closure queue, but it does not yet write a pruned node_modules tree or verify native modules for the target platform.',
    entryCount: entries.length,
    uniqueSourceCount: uniqueSorted(entries.map((entry) => entry.sourcePath).filter((value): value is string => Boolean(value))).length,
    unresolvedEntryCount,
    materializationPlan,
    blockedBy: [
      'transitive dependency closure has not been materialized',
      'native dependency compatibility has not been verified on the bundled Node 24 runtime',
      'copy output has not been launched from an isolated install root',
    ],
    entries,
  }
}

function createDependencyMaterializationPlan(
  openDesignRoot: string,
  entries: readonly DependencyCopyPlanEntry[],
  options: {
    knownNativeDependencies: readonly string[]
    runtimeCommand: string[]
    node: string | null
  },
): DependencyMaterializationPlan {
  const directEntryPoints = entries.map((entry) => ({
    requestedBy: entry.requestedBy,
    requestedByPath: entry.requestedByPath,
    name: entry.name,
    sourcePath: entry.sourcePath,
    destinationPath: entry.destinationPath,
    sourceKind: entry.sourceKind,
  }))
  const transitiveQueue = createTransitiveClosureQueue(openDesignRoot, entries)
  const blockedNativePackages = createBlockedNativePackages(openDesignRoot, entries, transitiveQueue, options.knownNativeDependencies)
  const commands = createIsolatedInstallRootVerificationCommands(options.runtimeCommand, options.node)

  return {
    strategy: 'pruned-dereferenced-node-modules',
    status: 'blocked',
    installRootRelativePath: '.',
    nodeModulesRoot: 'node_modules',
    directEntryPoints,
    transitiveClosure: {
      status: 'blocked',
      entryPointCount: directEntryPoints.length,
      dependencyNameCount: uniqueSorted(transitiveQueue.map((entry) => entry.dependencyName)).length,
      resolvedPackageCount: transitiveQueue.filter((entry) => entry.status === 'resolved').length,
      unresolvedPackageCount: transitiveQueue.filter((entry) => entry.status === 'unresolved').length,
      traversalFields: ['dependencies', 'optionalDependencies', 'peerDependencies'],
      queue: transitiveQueue,
    },
    blockedNativePackages,
    isolatedInstallRootVerification: {
      status: 'blocked',
      commands,
    },
    checklist: [
      {
        id: 'materialize-direct-entry-points',
        status: entries.some((entry) => entry.sourceKind === 'missing') ? 'blocked' : 'pending',
        description: 'Copy each direct runtime dependency from sourcePath to destinationPath with symlinks dereferenced and package-manager metadata pruned.',
      },
      {
        id: 'materialize-transitive-closure',
        status: transitiveQueue.some((entry) => entry.status === 'unresolved') ? 'blocked' : 'pending',
        description: 'Walk dependencies, optionalDependencies, and existing peer dependency links from every copied package until the runtime closure is present under the install-root node_modules tree.',
        dependsOn: ['materialize-direct-entry-points'],
      },
      {
        id: 'verify-native-packages',
        status: blockedNativePackages.length > 0 ? 'blocked' : 'pending',
        description: 'Rebuild or verify native package candidates against the bundled Node 24 runtime and target platform before marking the package standalone.',
        dependsOn: ['materialize-transitive-closure'],
      },
      {
        id: 'launch-from-isolated-install-root',
        status: 'blocked',
        description: 'Launch the packaged headless runtime from an isolated install root where the source checkout node_modules is unavailable.',
        command: commands[0]?.command,
        dependsOn: ['verify-native-packages'],
      },
    ],
  }
}

function createTransitiveClosureQueue(
  openDesignRoot: string,
  entries: readonly DependencyCopyPlanEntry[],
): DependencyMaterializationQueueEntry[] {
  return entries.flatMap((entry) => {
    if (!entry.sourcePath) return []
    const packageJsonPath = path.join(openDesignRoot, entry.sourcePath, 'package.json')
    if (!existsSync(packageJsonPath)) return []
    const packageJson = readJsonFile(packageJsonPath) as {
      name?: unknown
      dependencies?: Record<string, unknown>
      optionalDependencies?: Record<string, unknown>
      peerDependencies?: Record<string, unknown>
    }
    const sourcePackageName = typeof packageJson.name === 'string' ? packageJson.name : entry.name
    return [
      ...dependencyQueueEntries(openDesignRoot, entry, sourcePackageName, packageJson.dependencies ?? {}),
      ...dependencyQueueEntries(openDesignRoot, entry, sourcePackageName, packageJson.optionalDependencies ?? {}),
      ...Object.entries(packageJson.peerDependencies ?? {})
        .filter(([name, version]) => typeof name === 'string' && typeof version === 'string')
        .map(([name, version]) => ({
          requestedBy: sourcePackageName,
          requestedByPath: entry.sourcePath as string,
          dependencyName: name,
          dependencyRange: version as string,
          sourcePackagePath: entry.sourcePath,
          sourcePackageName,
          destinationPath: dependencyDestinationPath(entry.destinationPath, name),
          status: 'skipped-peer' as const,
          sourceKind: 'peer-dependency' as const,
        })),
    ]
  }).sort((left, right) => `${left.requestedBy}:${left.dependencyName}`.localeCompare(`${right.requestedBy}:${right.dependencyName}`))
}

function dependencyQueueEntries(
  openDesignRoot: string,
  entry: DependencyCopyPlanEntry,
  sourcePackageName: string,
  dependencyVersions: Record<string, unknown>,
): DependencyMaterializationQueueEntry[] {
  return Object.entries(dependencyVersions)
    .filter(([name, version]) => typeof name === 'string' && typeof version === 'string')
    .map(([name, version]) => {
      const resolvedPath = resolveTransitiveDependencyPath(openDesignRoot, entry.sourcePath as string, name)
      return {
        requestedBy: sourcePackageName,
        requestedByPath: entry.sourcePath as string,
        dependencyName: name,
        dependencyRange: version as string,
        sourcePackagePath: entry.sourcePath,
        sourcePackageName,
        resolvedPath,
        destinationPath: dependencyDestinationPath(entry.destinationPath, name),
        status: resolvedPath ? 'resolved' as const : 'unresolved' as const,
        sourceKind: resolvedPath ? classifyDependencySource(resolvedPath, 'directory') : 'missing',
      }
    })
}

function resolveTransitiveDependencyPath(
  openDesignRoot: string,
  sourcePath: string,
  dependencyName: string,
): string | undefined {
  const sourcePathParts = sourcePath.split('/')
  const nodeModulesIndex = sourcePathParts.lastIndexOf('node_modules')
  const packageStoreNodeModulesRoot = nodeModulesIndex >= 0
    ? sourcePathParts.slice(0, nodeModulesIndex + 1).join('/')
    : path.dirname(sourcePath)
  const packageStoreNodeModulesPath = path.join(openDesignRoot, packageStoreNodeModulesRoot, ...dependencyName.split('/'))
  if (existsSync(packageStoreNodeModulesPath)) {
    return normalizePath(path.relative(openDesignRoot, packageStoreNodeModulesPath))
  }
  const packageLocalNodeModulesPath = path.join(openDesignRoot, sourcePath, 'node_modules', ...dependencyName.split('/'))
  if (existsSync(packageLocalNodeModulesPath)) {
    return normalizePath(path.relative(openDesignRoot, packageLocalNodeModulesPath))
  }
  return undefined
}

function dependencyDestinationPath(entryDestinationPath: string, dependencyName: string): string {
  const pathParts = entryDestinationPath.split('/')
  const nodeModulesIndex = pathParts.lastIndexOf('node_modules')
  const nodeModulesRoot = nodeModulesIndex >= 0
    ? pathParts.slice(0, nodeModulesIndex + 1).join('/')
    : path.dirname(entryDestinationPath)
  return normalizePath(path.join(nodeModulesRoot, ...dependencyName.split('/')))
}

function createBlockedNativePackages(
  openDesignRoot: string,
  entries: readonly DependencyCopyPlanEntry[],
  transitiveQueue: readonly DependencyMaterializationQueueEntry[],
  knownNativeDependencies: readonly string[],
): DependencyNativePackageBlocker[] {
  const packageNames = uniqueSorted([
    ...knownNativeDependencies,
    ...entries
      .filter((entry) => entry.sourcePath && packageHasNativeInstallSignal(openDesignRoot, entry.sourcePath))
      .map((entry) => entry.name),
    ...transitiveQueue
      .filter((entry) => entry.resolvedPath && packageHasNativeInstallSignal(openDesignRoot, entry.resolvedPath))
      .map((entry) => entry.dependencyName),
  ])

  return packageNames.map((name) => {
    const directRequesters = entries
      .filter((entry) => entry.name === name)
      .map((entry) => entry.requestedBy)
    const transitiveRequesters = transitiveQueue
      .filter((entry) => entry.dependencyName === name)
      .map((entry) => entry.requestedBy)
    const packagePath = entries.find((entry) => entry.name === name)?.sourcePath
      ?? transitiveQueue.find((entry) => entry.dependencyName === name)?.resolvedPath
    return {
      name,
      reason: 'Native or install-script package candidate must be rebuilt or verified against the bundled Node 24 runtime before standalone launch.',
      packagePath,
      requestedBy: uniqueSorted([...directRequesters, ...transitiveRequesters]),
    }
  })
}

function packageHasNativeInstallSignal(openDesignRoot: string, sourcePath: string | undefined): boolean {
  if (!sourcePath) return false
  const packageJsonPath = path.join(openDesignRoot, sourcePath, 'package.json')
  if (!existsSync(packageJsonPath)) return false
  const packageJson = readJsonFile(packageJsonPath) as {
    gypfile?: unknown
    scripts?: Record<string, unknown>
  }
  const scripts = packageJson.scripts ?? {}
  return packageJson.gypfile === true
    || typeof scripts.install === 'string'
    || typeof scripts.postinstall === 'string'
}

function createIsolatedInstallRootVerificationCommands(runtimeCommand: string[], node: string | null): DependencyVerificationCommand[] {
  return [
    {
      id: 'launch-packaged-headless-from-isolated-root',
      cwd: '<isolated-install-root>/open-design',
      command: runtimeCommand,
      node,
      environment: {
        NODE_ENV: 'production',
        NODE_PATH: '',
      },
      purpose: 'Confirms the installed OpenDesign root can start without resolving dependencies from the source checkout node_modules.',
    },
  ]
}

function createDependencyCopyPlanEntry(dependency: DependencyLinkSummary): DependencyCopyPlanEntry {
  const sourcePath = dependency.resolvedTarget ?? (
    dependency.linkType === 'directory' ? dependency.nodeModulesPath : undefined
  )
  return {
    requestedBy: dependency.requestedBy,
    requestedByPath: dependency.requestedByPath,
    name: dependency.name,
    sourceKind: classifyDependencySource(sourcePath, dependency.linkType),
    sourcePath,
    destinationPath: dependency.nodeModulesPath,
    linkPath: dependency.nodeModulesPath,
    originalLinkTarget: dependency.linkTarget,
    targetWithinOpenDesignRoot: dependency.targetWithinOpenDesignRoot,
  }
}

function classifyDependencySource(
  sourcePath: string | undefined,
  linkType: DependencyLinkSummary['linkType'],
): DependencyCopyPlanEntry['sourceKind'] {
  if (!sourcePath || linkType === 'missing') return 'missing'
  if (sourcePath.includes('node_modules/.pnpm/')) return 'pnpm-store'
  if (sourcePath.startsWith('apps/') || sourcePath.startsWith('packages/')) return 'workspace-package'
  if (linkType === 'directory') return 'node-modules-directory'
  return 'other'
}

function buildDependencyLayoutNonPortableReasons(options: {
  symlinkDependencyCount: number
  missingDependencyCount: number
  pnpmVirtualStoreExists: boolean
}): string[] {
  const reasons = [
    'The current source-layout package does not include node_modules, so runtime dependency resolution still depends on the source checkout.',
  ]
  if (options.symlinkDependencyCount > 0) {
    reasons.push('pnpm node_modules entries are symlinks; the Host App installer rejects symlink archive entries and a symlinked layout is not portable without dereferencing.')
  }
  if (options.pnpmVirtualStoreExists) {
    reasons.push('Dependencies resolve through node_modules/.pnpm virtual store entries, so copying package-level node_modules links alone is insufficient.')
  }
  if (options.missingDependencyCount > 0) {
    reasons.push('Some runtime package dependencies are missing from local node_modules and must be installed or bundled before standalone packaging.')
  }
  return reasons
}

function createStandaloneReadiness(options: {
  runtimeCommand: string[]
  node: string | null
  dependencyLayout: DependencyLayoutSummary
  knownNativeDependencies: string[]
}): StandaloneReadiness {
  return {
    status: 'ready-after-install-materialization',
    launchFromInstalledRoot: true,
    installRootContract: {
      cwd: '.',
      command: options.runtimeCommand,
      node: options.node,
      dependencyModeRequired: 'install-root-pnpm-prod-materialized',
    },
    copyPlanReady: options.dependencyLayout.copyPlan.ready,
    blockers: [],
    nextSteps: [
      'Use the Proma Host installer so the fixed pnpm production install materializes node_modules in the installed package root before launch.',
      'Replace install-time online pnpm materialization with a signed offline dependency bundle before a public release.',
    ],
  }
}

function formatStandaloneBlockerReason(options: {
  dependencyLayout: DependencyLayoutSummary
  standaloneReadiness: StandaloneReadiness
  workspaceDependencies: string[]
  externalDependencies: string[]
  knownNativeDependencies: string[]
}): string {
  const copyPlan = options.dependencyLayout.copyPlan
  return [
    'The package is launch-ready after install-root dependency materialization runs. It still does not bundle node_modules inside the zip.',
    `Copy plan readiness: ${copyPlan.ready ? 'ready' : 'not used for first-stage materialization'} (mode=${copyPlan.mode}, entries=${copyPlan.entryCount}, uniqueSources=${copyPlan.uniqueSourceCount}, unresolvedEntries=${copyPlan.unresolvedEntryCount}).`,
    `Direct runtime dependency layout: total=${options.dependencyLayout.dependencyCount}, symlinked=${options.dependencyLayout.symlinkDependencyCount}, directories=${options.dependencyLayout.directoryDependencyCount}, missing=${options.dependencyLayout.missingDependencyCount}.`,
    `Workspace dependencies materialized by pnpm workspace install: ${options.workspaceDependencies.length}. External dependencies materialized by pnpm production install: ${options.externalDependencies.length}. Known native dependency candidates: ${options.knownNativeDependencies.length}.`,
    `Blockers: ${options.standaloneReadiness.blockers.length > 0 ? options.standaloneReadiness.blockers.join(' | ') : 'none after install materialization'}`,
    `Next steps: ${options.standaloneReadiness.nextSteps.join(' | ')}`,
  ].join('\n')
}

function collectGeneratedPackageMetadata(
  metadata: readonly Array<{ relativePath: string; buffer: Buffer | undefined }>,
): GeneratedPackageMetadata[] {
  return metadata
    .filter((item): item is { relativePath: string; buffer: Buffer } => Boolean(item.buffer))
    .map((item) => ({
      relativePath: normalizePath(item.relativePath),
      bytes: item.buffer.length,
    }))
}

function collectPackageInputStats(
  openDesignRoot: string,
  generatedFiles: ReadonlyMap<string, Buffer> = new Map(),
): PackageInputStats {
  const inputs: PackageSizeInput[] = []

  for (const file of OPEN_DESIGN_PACKAGE_FILES) {
    if (generatedFiles.has(file)) continue
    const absolutePath = path.join(openDesignRoot, file)
    if (!existsSync(absolutePath)) continue
    const stats = lstatSync(absolutePath)
    if (!stats.isFile()) continue
    inputs.push({
      category: 'source-file',
      relativePath: normalizePath(file),
      fileCount: 1,
      uncompressedBytes: stats.size,
    })
  }
  for (const directory of OPEN_DESIGN_PACKAGE_DIRS) {
    const stats = collectDirectoryInputStats(openDesignRoot, directory)
    pushPackageSizeInput(inputs, {
      category: 'source-directory',
      relativePath: normalizePath(directory),
      ...stats,
    })
  }

  return {
    fileCount: inputs.reduce((total, input) => total + input.fileCount, 0),
    uncompressedBytes: inputs.reduce((total, input) => total + input.uncompressedBytes, 0),
    inputs,
  }
}

function pushPackageSizeInput(inputs: PackageSizeInput[], input: PackageSizeInput): void {
  if (input.fileCount === 0 && input.uncompressedBytes === 0) return
  inputs.push(input)
}

function createPackageSizeReport(options: {
  runtimeManifest: OpenDesignRuntimeManifest
  inputStats: PackageInputStats
  generatedMetadata: readonly GeneratedPackageMetadata[]
  archivePath?: string
  archiveSizeBytes?: number
  runtimeNodeModulesResourcePack?: RuntimeNodeModulesResourcePackResult
}): OpenDesignPackageSizeReport {
  const generatedUncompressedBytes = options.generatedMetadata.reduce((total, item) => total + item.bytes, 0)
  const generatedInputs = options.generatedMetadata.map((item): PackageSizeInput => ({
    category: 'generated-metadata',
    relativePath: item.relativePath,
    fileCount: 1,
    uncompressedBytes: item.bytes,
  }))
  const resourcePacks = options.runtimeNodeModulesResourcePack
    ? [
        {
          id: options.runtimeNodeModulesResourcePack.id,
          name: options.runtimeNodeModulesResourcePack.name,
          path: options.runtimeNodeModulesResourcePack.archivePath,
          sizeBytes: options.runtimeNodeModulesResourcePack.sizeBytes,
          fileCount: options.runtimeNodeModulesResourcePack.fileCount,
          uncompressedBytes: options.runtimeNodeModulesResourcePack.uncompressedBytes,
          compressionRatio: options.runtimeNodeModulesResourcePack.uncompressedBytes > 0
            ? roundRatio(options.runtimeNodeModulesResourcePack.sizeBytes / options.runtimeNodeModulesResourcePack.uncompressedBytes)
            : 0,
        },
      ]
    : []
  const resourcePackInputs = resourcePacks.map((resourcePack): PackageSizeInput => ({
    category: 'resource-pack',
    relativePath: resourcePack.id,
    fileCount: resourcePack.fileCount,
    uncompressedBytes: resourcePack.uncompressedBytes,
    archiveSizeBytes: resourcePack.sizeBytes,
  }))
  const inputs = [...options.inputStats.inputs, ...generatedInputs, ...resourcePackInputs]
  const sourceFileCount = options.inputStats.fileCount
  const sourceUncompressedBytes = options.inputStats.uncompressedBytes
  const generatedFileCount = generatedInputs.length
  const resourcePackFileCount = resourcePacks.reduce((total, item) => total + item.fileCount, 0)
  const resourcePackUncompressedBytes = resourcePacks.reduce((total, item) => total + item.uncompressedBytes, 0)
  const resourcePackArchiveSizeBytes = resourcePacks.reduce((total, item) => total + item.sizeBytes, 0)
  const packageUncompressedBytes = sourceUncompressedBytes + generatedUncompressedBytes
  const uncompressedBytes = packageUncompressedBytes + resourcePackUncompressedBytes
  const archiveCompressionRatio = options.archiveSizeBytes && packageUncompressedBytes > 0
    ? roundRatio(options.archiveSizeBytes / packageUncompressedBytes)
    : undefined
  const totalDownloadSizeBytes = options.archiveSizeBytes !== undefined || resourcePackArchiveSizeBytes > 0
    ? (options.archiveSizeBytes ?? 0) + resourcePackArchiveSizeBytes
    : undefined
  const totalCompressionRatio = totalDownloadSizeBytes !== undefined && uncompressedBytes > 0
    ? roundRatio(totalDownloadSizeBytes / uncompressedBytes)
    : undefined
  const archive = options.archiveSizeBytes
    ? {
        ...(options.archivePath ? { path: options.archivePath } : {}),
        sizeBytes: options.archiveSizeBytes,
        compressionRatio: archiveCompressionRatio ?? 0,
      }
    : undefined

  return {
    schemaVersion: 'simulator-open-design-package-size-report-v0',
    id: 'open-design',
    dependencyMode: options.runtimeManifest.dependencyMode,
    nodeModulesBundled: options.runtimeManifest.dependencyMaterialization.nodeModulesBundled === true,
    pnpmVirtualStoreProvidedByResourcePack: options.runtimeManifest.dependencyMaterialization.pnpmVirtualStoreProvidedByResourcePack === true,
    packageSymlinksProvidedByPackage: options.runtimeManifest.dependencyMaterialization.packageSymlinksProvided === true,
    generatedAt: new Date().toISOString(),
    ...(archive ? { archive } : {}),
    resourcePacks,
    totals: {
      sourceFileCount,
      sourceUncompressedBytes,
      generatedFileCount,
      generatedUncompressedBytes,
      resourcePackFileCount,
      resourcePackUncompressedBytes,
      resourcePackArchiveSizeBytes,
      fileCount: sourceFileCount + generatedFileCount + resourcePackFileCount,
      uncompressedBytes,
      ...(options.archiveSizeBytes ? { archiveSizeBytes: options.archiveSizeBytes } : {}),
      ...(totalDownloadSizeBytes !== undefined ? { totalDownloadSizeBytes } : {}),
      ...(totalCompressionRatio !== undefined ? { compressionRatio: totalCompressionRatio } : {}),
    },
    inputs: inputs.sort((left, right) => left.relativePath.localeCompare(right.relativePath)),
    largestInputs: [...inputs]
      .sort((left, right) => right.uncompressedBytes - left.uncompressedBytes || left.relativePath.localeCompare(right.relativePath))
      .slice(0, 10),
  }
}

function collectDirectoryInputStats(root: string, relativeDirectory: string): { fileCount: number; uncompressedBytes: number } {
  const absoluteDirectory = path.join(root, relativeDirectory)
  if (!existsSync(absoluteDirectory)) return { fileCount: 0, uncompressedBytes: 0 }
  if (!lstatSync(absoluteDirectory).isDirectory()) return { fileCount: 0, uncompressedBytes: 0 }

  let fileCount = 0
  let uncompressedBytes = 0
  for (const entry of readdirSync(absoluteDirectory, { withFileTypes: true })) {
    const relativePath = path.join(relativeDirectory, entry.name)
    if (shouldExclude(relativePath, entry.name)) continue

    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing to package symlink: ${relativePath}`)
    }
    if (entry.isDirectory()) {
      const stats = collectDirectoryInputStats(root, relativePath)
      fileCount += stats.fileCount
      uncompressedBytes += stats.uncompressedBytes
      continue
    }
    if (!entry.isFile()) continue

    fileCount += 1
    uncompressedBytes += lstatSync(path.join(root, relativePath)).size
  }
  return { fileCount, uncompressedBytes }
}

function collectDirectoryInputStatsWithExclusions(
  root: string,
  relativeDirectory: string,
  shouldExcludeEntry: (relativePath: string, entryName: string) => boolean,
  countSymlinkTargets: boolean,
): { fileCount: number; uncompressedBytes: number } {
  const absoluteDirectory = path.join(root, relativeDirectory)
  if (!existsSync(absoluteDirectory)) return { fileCount: 0, uncompressedBytes: 0 }
  if (!lstatSync(absoluteDirectory).isDirectory()) return { fileCount: 0, uncompressedBytes: 0 }

  let fileCount = 0
  let uncompressedBytes = 0
  for (const entry of readdirSync(absoluteDirectory, { withFileTypes: true })) {
    const relativePath = path.join(relativeDirectory, entry.name)
    if (shouldExcludeEntry(relativePath, entry.name)) continue

    if (entry.isSymbolicLink()) {
      if (!countSymlinkTargets) continue
      const stats = statSync(path.join(root, relativePath))
      if (stats.isFile()) {
        fileCount += 1
        uncompressedBytes += stats.size
      }
      continue
    }
    if (entry.isDirectory()) {
      const stats = collectDirectoryInputStatsWithExclusions(
        root,
        relativePath,
        shouldExcludeEntry,
        countSymlinkTargets,
      )
      fileCount += stats.fileCount
      uncompressedBytes += stats.uncompressedBytes
      continue
    }
    if (!entry.isFile()) continue

    fileCount += 1
    uncompressedBytes += lstatSync(path.join(root, relativePath)).size
  }
  return { fileCount, uncompressedBytes }
}

function assertOpenDesignRoot(openDesignRoot: string): void {
  const packageJsonPath = path.join(openDesignRoot, 'package.json')
  if (!existsSync(packageJsonPath)) throw new Error(`OpenDesign package.json not found: ${packageJsonPath}`)
  const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as { name?: unknown }
  if (packageJson.name !== 'open-design') {
    throw new Error(`Expected OpenDesign root package name "open-design", got ${String(packageJson.name)}`)
  }
}

function assertRequiredArtifacts(openDesignRoot: string): void {
  const requiredArtifacts = ['LICENSE', ...OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS]
  const missing = requiredArtifacts.filter((artifact) => {
    const artifactPath = path.join(openDesignRoot, artifact)
    if (!existsSync(artifactPath)) return true
    return artifact === 'LICENSE' && !lstatSync(artifactPath).isFile()
  })
  if (missing.length > 0) {
    throw new Error([
      'OpenDesign packaged-headless build artifacts are missing.',
      `Missing: ${missing.join(', ')}`,
      'Build OpenDesign with Node 24 before packaging.',
    ].join('\n'))
  }
}

function addFileIfExists(zip: AdmZip, root: string, relativePath: string): boolean {
  const absolutePath = path.join(root, relativePath)
  if (!existsSync(absolutePath)) return false
  const stats = lstatSync(absolutePath)
  if (!stats.isFile()) return false
  zip.addFile(toZipPath(relativePath), readFileSync(absolutePath))
  return true
}

function addDirectory(zip: AdmZip, root: string, relativeDirectory: string): number {
  const absoluteDirectory = path.join(root, relativeDirectory)
  if (!existsSync(absoluteDirectory)) return 0
  if (!lstatSync(absoluteDirectory).isDirectory()) return 0
  return addDirectoryEntries(zip, root, relativeDirectory)
}

function addDirectoryEntries(zip: AdmZip, root: string, relativeDirectory: string): number {
  let fileCount = 0
  const absoluteDirectory = path.join(root, relativeDirectory)
  for (const entry of readdirSync(absoluteDirectory, { withFileTypes: true })) {
    const relativePath = path.join(relativeDirectory, entry.name)
    if (shouldExclude(relativePath, entry.name)) continue

    if (entry.isSymbolicLink()) {
      throw new Error(`Refusing to package symlink: ${relativePath}`)
    }
    if (entry.isDirectory()) {
      fileCount += addDirectoryEntries(zip, root, relativePath)
      continue
    }
    if (!entry.isFile()) continue

    zip.addFile(toZipPath(relativePath), readFileSync(path.join(root, relativePath)))
    fileCount += 1
  }
  return fileCount
}

function addDirectoryToResourcePackZipWithSymlinkManifest(
  zip: AdmZip,
  root: string,
  relativeDirectory: string,
  resourceDirectoryName: string,
  symlinks: PackageSymlinkRecord[],
): number {
  const absoluteDirectory = path.join(root, relativeDirectory)
  if (!existsSync(absoluteDirectory)) return 0
  if (!lstatSync(absoluteDirectory).isDirectory()) return 0
  return addDirectoryEntriesToResourcePackZipWithSymlinkManifest(
    zip,
    root,
    relativeDirectory,
    resourceDirectoryName,
    symlinks,
  )
}

function addDirectoryEntriesToResourcePackZipWithSymlinkManifest(
  zip: AdmZip,
  root: string,
  relativeDirectory: string,
  resourceDirectoryName: string,
  symlinks: PackageSymlinkRecord[],
): number {
  let fileCount = 0
  const absoluteDirectory = path.join(root, relativeDirectory)
  for (const entry of readdirSync(absoluteDirectory, { withFileTypes: true })) {
    const relativePath = path.join(relativeDirectory, entry.name)
    if (shouldExcludeRuntimeNodeModulesEntry(relativePath, entry.name)) continue

    if (entry.isSymbolicLink()) {
      symlinks.push({
        path: normalizePath(relativePath),
        target: normalizePath(readlinkSync(path.join(root, relativePath))),
      })
      continue
    }
    if (entry.isDirectory()) {
      fileCount += addDirectoryEntriesToResourcePackZipWithSymlinkManifest(
        zip,
        root,
        relativePath,
        resourceDirectoryName,
        symlinks,
      )
      continue
    }
    if (!entry.isFile()) continue

    zip.addFile(toResourcePackZipPath(resourceDirectoryName, relativePath), readFileSync(path.join(root, relativePath)))
    fileCount += 1
  }
  return fileCount
}

function createPackageSymlinksManifestBuffer(symlinks: readonly PackageSymlinkRecord[]): Buffer {
  return Buffer.from(JSON.stringify({
    schemaVersion: 'simulator-package-symlinks-v0',
    links: uniqueSortedSymlinks(symlinks),
  }, null, 2), 'utf-8')
}

function shouldExclude(relativePath: string, entryName: string): boolean {
  const normalized = normalizePath(relativePath)
  if (EXCLUDED_DIR_NAMES.has(entryName)) return true
  return EXCLUDED_RELATIVE_PREFIXES.some((prefix) => (
    normalized === prefix || normalized.startsWith(`${prefix}/`)
  ))
}

function shouldExcludeRuntimeNodeModulesEntry(relativePath: string, entryName: string): boolean {
  const normalized = normalizePath(relativePath)
  return normalized.endsWith('.map') ||
    normalized.endsWith('.d.ts') ||
    normalized.endsWith('.d.mts') ||
    normalized.endsWith('.d.cts') ||
    (isMarkdownDocument(normalized) && !isLegalDocumentName(entryName)) ||
    shouldExcludeNodePtyPlatformEntry(normalized) ||
    entryName === '.git' ||
    entryName === '.turbo' ||
    entryName === 'coverage' ||
    entryName === 'playwright-report' ||
    entryName === 'test-results'
}

function shouldExcludeNodePtyPlatformEntry(normalizedPath: string): boolean {
  const nodePtyPackageMarker = '/node_modules/node-pty/'
  if (!normalizedPath.includes(nodePtyPackageMarker)) return false

  const prebuildsMarker = `${nodePtyPackageMarker}prebuilds/`
  const prebuildsIndex = normalizedPath.indexOf(prebuildsMarker)
  if (prebuildsIndex >= 0) {
    const prebuildRelativePath = normalizedPath.slice(prebuildsIndex + prebuildsMarker.length)
    const prebuildName = prebuildRelativePath.split('/')[0]
    return Boolean(prebuildName) && prebuildName !== TARGET_NODE_PTY_PREBUILD
  }

  if (process.platform !== 'win32') {
    return normalizedPath.includes(`${nodePtyPackageMarker}third_party/conpty/`) ||
      normalizedPath.includes(`${nodePtyPackageMarker}deps/winpty/`)
  }

  return false
}

function isMarkdownDocument(normalizedPath: string): boolean {
  const lower = normalizedPath.toLowerCase()
  return lower.endsWith('.md') || lower.endsWith('.markdown')
}

function isLegalDocumentName(entryName: string): boolean {
  const normalized = entryName.toLowerCase().replace(/\.(md|markdown)$/u, '')
  return normalized === 'license' ||
    normalized === 'licence' ||
    normalized === 'notice' ||
    normalized === 'copying' ||
    normalized === 'copyright' ||
    normalized.startsWith('license-') ||
    normalized.startsWith('licence-') ||
    normalized.startsWith('notice-') ||
    normalized.startsWith('copying-') ||
    normalized.startsWith('copyright-')
}

function toZipPath(relativePath: string): string {
  return `open-design/${normalizePath(relativePath)}`
}

function toResourcePackZipPath(resourceDirectoryName: string, relativePath: string): string {
  return `${resourceDirectoryName}/${normalizePath(relativePath)}`
}

function normalizePath(value: string): string {
  return value.split(path.sep).join('/')
}

function roundRatio(value: number): number {
  return Number(value.toFixed(4))
}

function isPathInside(childPath: string, parentPath: string): boolean {
  const relative = path.relative(path.resolve(parentPath), path.resolve(childPath))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function readJsonFile(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, 'utf-8'))
}

function readPackageVersion(root: string): string | undefined {
  const packageJson = readJsonFile(path.join(root, 'package.json')) as { version?: unknown }
  return typeof packageJson.version === 'string' && packageJson.version.trim().length > 0
    ? packageJson.version.trim()
    : undefined
}

function readPackageInfo(packageJsonPath: string): OpenDesignHostAppPackageInfo | undefined {
  try {
    const value = readJsonFile(packageJsonPath) as {
      name?: unknown
      version?: unknown
      packageManager?: unknown
    }
    const info: OpenDesignHostAppPackageInfo = {
      ...(typeof value.name === 'string' ? { name: value.name } : {}),
      ...(typeof value.version === 'string' ? { version: value.version } : {}),
      ...(typeof value.packageManager === 'string' ? { packageManager: value.packageManager } : {}),
    }
    return Object.keys(info).length > 0 ? info : undefined
  } catch {
    return undefined
  }
}

function readToolVersions(): OpenDesignHostAppPackageToolVersions {
  return {
    bun: readCommandVersion(process.execPath, ['--version']),
    node: readCommandVersion('node', ['--version']),
  }
}

function readCommandVersion(command: string, args: string[]): string | undefined {
  try {
    const output = execFileSync(command, args, {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return output || undefined
  } catch {
    return undefined
  }
}

function readGitInfo(sourceRoot: string): OpenDesignHostAppPackageGitInfo | null {
  if (!existsSync(sourceRoot)) return null
  try {
    execGit(sourceRoot, ['rev-parse', '--show-toplevel'])
    const commit = execGit(sourceRoot, ['rev-parse', 'HEAD'])
    const describe = tryExecGit(sourceRoot, ['describe', '--tags', '--always', '--dirty'])
    const statusShort = execGit(sourceRoot, ['status', '--short'])
      .split('\n')
      .map((line) => line.trimEnd())
      .filter(Boolean)
    return {
      commit,
      ...(describe ? { describe } : {}),
      dirty: statusShort.length > 0,
    }
  } catch {
    return null
  }
}

function execGit(sourceRoot: string, args: string[]): string {
  return execFileSync('git', ['-C', sourceRoot, ...args], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
}

function tryExecGit(sourceRoot: string, args: string[]): string | undefined {
  try {
    return execGit(sourceRoot, args)
  } catch {
    return undefined
  }
}

function jsonBuffer(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf-8')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function sortedObjectKeys(value: unknown): string[] {
  if (!isRecord(value)) return []
  return Object.keys(value).sort()
}

function sortRecordEntries(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)))
}

function omitUndefinedValues(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, entryValue]) => entryValue !== undefined))
}

function yamlString(value: string): string {
  if (/^[A-Za-z0-9_./*@+-]+$/.test(value)) return value
  return JSON.stringify(value)
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort()
}

function uniqueSortedSymlinks(symlinks: readonly PackageSymlinkRecord[]): PackageSymlinkRecord[] {
  return [...new Map(
    symlinks
      .map((symlink) => ({
        path: normalizePath(symlink.path),
        target: normalizePath(symlink.target),
      }))
      .map((symlink) => [`${symlink.path}\0${symlink.target}`, symlink]),
  ).values()].sort((left, right) => `${left.path}\0${left.target}`.localeCompare(`${right.path}\0${right.target}`))
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const content = `${JSON.stringify(value, null, 2)}\n`
  writeFileSync(filePath, content, 'utf-8')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
