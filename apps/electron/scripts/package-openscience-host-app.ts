#!/usr/bin/env bun
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'

const electronDir = path.resolve(import.meta.dir, '..')
const defaultOpenScienceRoot = path.resolve(electronDir, '..', '..', '..', 'openscience')
const defaultOutDir = path.join(tmpdir(), 'proma-openscience-host-app-package')

interface CliOptions {
  openScienceRoot: string
  outDir: string
  dryRun: boolean
  bundleNodeModules: boolean
  bundleRuntimeNodeModules: boolean
  externalizeRuntimeNodeModules: boolean
  compiledRuntime: boolean
  compiledBinaryPath?: string
}

interface PackageResult {
  archivePath?: string
  catalogPath?: string
  dependencyMaterializationReportPath?: string
  packageSizeReportPath?: string
  runtimeNodeModulesResourcePack?: RuntimeNodeModulesResourcePackResult
  runtimeManifestPath?: string
  sha256?: string
  sizeBytes?: number
  fileCount: number
  uncompressedBytes: number
  expectedRootMarkers: string[]
  runtimeManifest: OpenScienceRuntimeManifest
  packageSizeReport: OpenSciencePackageSizeReport
}

type PackageInputCategory =
  | 'source-file'
  | 'source-directory'
  | 'compiled-binary'
  | 'install-support-directory'
  | 'materialized-workspace-package'
  | 'bundled-node-modules'
  | 'bundled-runtime-node-modules'
  | 'resource-pack'
  | 'generated-metadata'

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

type OpenScienceRuntimeMode = 'source-ts-bun' | 'compiled-binary'
type NodeModulesBundleMode = 'none' | 'full' | 'runtime-closure' | 'runtime-closure-resource-pack'

interface NodeModulesBundlePlan {
  mode: Exclude<NodeModulesBundleMode, 'none'>
  packageDirectories: string[]
  symlinks: PackageSymlinkRecord[]
  fileCount: number
  uncompressedBytes: number
}

interface PackageSizeWarning {
  id: 'bundled-node-modules-fallback' | 'bundled-runtime-node-modules-fallback' | 'archive-size-over-budget' | 'uncompressed-size-over-budget'
  severity: 'warning'
  message: string
  budgetBytes?: number
  actualBytes?: number
}

interface OpenSciencePackageSizeReport {
  schemaVersion: 'simulator-openscience-package-size-report-v0'
  id: 'openscience'
  dependencyMode: OpenScienceRuntimeManifest['dependencyMode']
  nodeModulesBundled: boolean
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
  sizeBudgetWarnings: PackageSizeWarning[]
}

interface OpenSciencePackageProvenance {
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
    script: 'package-openscience-host-app.ts'
    tools: {
      bun?: string
      node?: string
    }
    git?: PackageGitInfo
  }
  source: {
    id: 'openscience'
    package?: PackageInfo
    cliPackage?: PackageInfo
    git?: PackageGitInfo
    modelsSnapshot?: {
      relativePath: 'backend/cli/src/provider/models-snapshot.ts'
      sha256?: string
    }
  }
  artifacts?: {
    compiledBinarySha256?: string
  }
  warnings: string[]
}

interface PackageInfo {
  name?: string
  version?: string
  packageManager?: string
}

interface PackageGitInfo {
  commit: string
  describe?: string
  dirty: boolean
}

interface PackageJsonSummary {
  name: string
  relativePath: string
  packageDirectory: string
  dependencies: string[]
  workspaceDependencies: string[]
  externalDependencies: string[]
}

interface ArtifactGroup {
  role: 'server' | 'workspace-web' | 'skills' | 'adapter'
  description: string
  requiredArtifacts: string[]
}

interface ReportedUrlSemantics {
  source: 'stdout'
  pattern: string
  acceptedProtocols: string[]
  acceptedHosts: string[]
  runtimeFields: {
    url: 'reportedUrl'
    port: 'reportedUrl.port'
  }
  uiUrl: 'reportedUrl'
  healthUrlTemplate: '${reportedUrl}/global/health'
}

interface LaunchReadyContract {
  schemaVersion: 'simulator-host-app-launch-contract-v0'
  launchReady: boolean
  status: 'ready-after-install-materialization' | 'ready-after-resource-pack-mount' | 'ready-after-unpack'
  installRoot: '.'
  cwd: '.'
  command: string[]
  adapterType: 'openscience-cli'
  profile: 'cli-serve'
  readiness: ReportedUrlSemantics
  uiUrlTemplate: '${reportedUrl}'
  healthUrlTemplate: '${reportedUrl}/global/health'
  requiredBeforeStart: string[]
  blockedBy: string[]
}

interface StandaloneBlockerMetadata {
  standaloneReady: boolean
  blockers: Array<{
    id: string
    severity: 'blocking'
    reason: string
    evidence: string[]
    requiredBeforeStandalone: string[]
  }>
}

interface WorkspacePackageMaterialization {
  name: string
  packageDirectory: string
  packageJsonPath: string
  requestedBy: string[]
  dependencies: string[]
  workspaceDependencies: string[]
  externalDependencies: string[]
}

interface MissingWorkspacePackage {
  name: string
  requestedBy: string[]
}

interface DependencyMaterializationReport {
  schemaVersion: 'simulator-openscience-dependency-materialization-v0'
  strategy: 'copy-workspace-package-sources-and-record-install-inputs' | 'compiled-binary-no-install-materialization'
  status: 'requires-install-materialization' | 'provided-by-resource-pack' | 'not-required'
  standaloneReady: boolean
  installRoot: '.'
  workspacePackageSourcesBundled: true
  nodeModulesBundled: boolean
  nodeModulesBundleMode: NodeModulesBundleMode
  nodeModulesProvidedByResourcePack: boolean
  nodeModulesResourcePackId?: string
  materializedWorkspacePackages: WorkspacePackageMaterialization[]
  missingWorkspacePackages: MissingWorkspacePackage[]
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

interface OpenScienceRuntimeManifest {
  schemaVersion: 'simulator-openscience-runtime-manifest-v0'
  id: 'openscience'
  mode: 'install-root-materialized' | 'compiled-binary'
  standalone: boolean
  dependencyMode: 'install-root-bun-production-frozen-online-materialized' | 'bundled-node-modules' | 'bundled-runtime-node-modules' | 'resource-pack-runtime-node-modules' | 'compiled-binary'
  generatedAt: string
  runtime: {
    command: string[]
    packageManager: string | null
    bun: string | null
  }
  adapter: {
    type: 'openscience-cli'
    profile: 'cli-serve'
    cwd: '.'
    readiness: ReportedUrlSemantics
  }
  ui: {
    mode: 'embedded-localhost'
    route: '/host-apps/openscience'
    title: 'OpenScience'
    urlTemplate: '${reportedUrl}'
  }
  health: {
    type: 'http'
    urlTemplate: '${reportedUrl}/global/health'
    timeoutMs: 30000
    usesReportedUrl: true
  }
  requirements: {
    runtimes: Array<{
      name: string
      command: string
      versionArgs: string[]
      minVersion: string
      installHint: string
    }>
  }
  requiredArtifacts: string[]
  requiredArtifactGroups: ArtifactGroup[]
  expectedRootMarkers: string[]
  packageInputs: {
    files: string[]
    directories: string[]
    installSupportDirectories: string[]
    materializedWorkspaceDirectories: string[]
    excludedDirectoryNames: string[]
  }
  packageManifests: PackageJsonSummary[]
  dependencyMaterialization: DependencyMaterializationReport
  launchReadyContract: LaunchReadyContract
  standaloneBlockers: StandaloneBlockerMetadata
  unresolvedDependencies: {
    externalBunWorkspaceRequired: boolean
    reason: string
    workspaceDependencies: string[]
    externalDependencies: string[]
  }
}

interface PackageSymlinkRecord {
  path: string
  target: string
}

const OPENSCIENCE_RUNTIME_COMMAND = [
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
] as const

const OPENSCIENCE_COMPILED_RUNTIME_COMMAND = [
  './backend/cli/bin/openscience',
  '--print-logs',
  '--log-level',
  'INFO',
  'serve',
  '--port',
  '0',
  '--cors',
  '${promaOrigin}',
] as const

const REPORTED_URL_SEMANTICS: ReportedUrlSemantics = {
  source: 'stdout',
  pattern: 'openscience server listening on <reportedUrl>',
  acceptedProtocols: ['http', 'https'],
  acceptedHosts: ['localhost', '127.0.0.1'],
  runtimeFields: {
    url: 'reportedUrl',
    port: 'reportedUrl.port',
  },
  uiUrl: 'reportedUrl',
  healthUrlTemplate: '${reportedUrl}/global/health',
}

const LAUNCH_READY_REQUIRED_BEFORE_START = [
  'Install through the Proma Host installer so bun install --production --frozen-lockfile materializes runtime node_modules before runtime-manager starts the package.',
  'Keep SIMULATOR_DEPENDENCY_MATERIALIZATION.json with installCommand ["bun", "install", "--production", "--frozen-lockfile"].',
  'Require the isolated installed root to run the serve command and pass /global/health.',
] as const

const SOURCE_REQUIRED_ARTIFACT_GROUPS: readonly ArtifactGroup[] = [
  {
    role: 'server',
    description: 'OpenScience local server entry and health route used by the serve command.',
    requiredArtifacts: [
      'backend/cli/src/index.ts',
      'backend/cli/src/server/server.ts',
      'backend/cli/src/server/routes/global.ts',
    ],
  },
  {
    role: 'workspace-web',
    description: 'Built workspace web UI served by the OpenScience server.',
    requiredArtifacts: [
      'frontend/workspace/dist/index.html',
    ],
  },
  {
    role: 'skills',
    description: 'Bundled scientific skills available to the OpenScience CLI.',
    requiredArtifacts: [
      'backend/cli/skills',
    ],
  },
  {
    role: 'adapter',
    description: 'CLI package metadata and bin wrapper needed by the Proma openscience-cli adapter profile.',
    requiredArtifacts: [
      'backend/cli/package.json',
      'backend/cli/bin/openscience',
    ],
  },
] as const

const COMPILED_REQUIRED_ARTIFACT_GROUPS: readonly ArtifactGroup[] = [
  {
    role: 'server',
    description: 'Compiled OpenScience CLI/server binary used by the Proma openscience-cli adapter profile.',
    requiredArtifacts: [
      'backend/cli/bin/openscience',
    ],
  },
  {
    role: 'skills',
    description: 'Bundled scientific skills available to the compiled OpenScience CLI.',
    requiredArtifacts: [
      'backend/cli/skills',
    ],
  },
] as const

const OPENSCIENCE_PACKAGE_DIRS = [
  'backend/cli/src',
  'backend/cli/skills',
  'frontend/workspace/dist',
  '.openscience',
] as const

const OPENSCIENCE_INSTALL_SUPPORT_DIRS = [
  'tooling/patches',
] as const

const OPENSCIENCE_COMPLIANCE_FILES = [
  'LICENSE',
  'NOTICE',
] as const

const OPENSCIENCE_PACKAGE_FILES = [
  'bun.lock',
  'bunfig.toml',
  'backend/cli/package.json',
  'backend/cli/tsconfig.json',
  'backend/cli/bunfig.toml',
  'backend/cli/bin/openscience',
  '.openscience/bun.lock',
] as const

const OPENSCIENCE_RUNTIME_PACKAGE_MANIFESTS = [
  'package.json',
  'backend/cli/package.json',
  '.openscience/package.json',
] as const

const EXCLUDED_DIR_NAMES = new Set([
  '.git',
  '.turbo',
  'coverage',
  'node_modules',
  'playwright-report',
  'test-results',
])

const EXPECTED_ROOT_MARKERS = uniqueSorted([
  'package.json',
  'bun.lock',
  'SIMULATOR_MODULE_PACKAGE.json',
  'SIMULATOR_RUNTIME_MANIFEST.json',
  'SIMULATOR_DEPENDENCY_MATERIALIZATION.json',
  ...flattenRequiredArtifacts(SOURCE_REQUIRED_ARTIFACT_GROUPS),
])

const COMPILED_EXPECTED_ROOT_MARKERS = uniqueSorted([
  'package.json',
  'SIMULATOR_MODULE_PACKAGE.json',
  'SIMULATOR_RUNTIME_MANIFEST.json',
  ...flattenRequiredArtifacts(COMPILED_REQUIRED_ARTIFACT_GROUPS),
])

const PACKAGE_SYMLINKS_MANIFEST = 'SIMULATOR_PACKAGE_SYMLINKS.json'
const PACKAGE_SIZE_REPORT_FILE = 'openscience-package-size-report.json'
const RUNTIME_NODE_MODULES_RESOURCE_PACK_ID = 'openscience-runtime-node-modules'
const RUNTIME_NODE_MODULES_RESOURCE_PACK_MANIFEST_FILE = 'RESOURCE_PACK_MANIFEST.json'
const RUNTIME_NODE_MODULES_RESOURCE_PACK_SYMLINKS_FILE = 'RESOURCE_PACK_SYMLINKS.json'
const ARCHIVE_SIZE_WARNING_BYTES = 250 * 1024 * 1024
const UNCOMPRESSED_SIZE_WARNING_BYTES = 1024 * 1024 * 1024
const OPENSCIENCE_MODELS_SNAPSHOT_RELATIVE_PATH = 'backend/cli/src/provider/models-snapshot.ts' as const

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  const result = createOpenSciencePackage(options)

  console.log(JSON.stringify({
    mode: result.runtimeManifest.mode,
    dependencyMode: result.runtimeManifest.dependencyMode,
    note: formatDependencyModeNote(result.runtimeManifest),
    ...formatPackageResultForCli(result, options.dryRun),
  }, null, 2))
}

function formatDependencyModeNote(runtimeManifest: OpenScienceRuntimeManifest): string {
  if (runtimeManifest.dependencyMode === 'compiled-binary') {
    return 'This package is launch-ready after unzip with the compiled OpenScience binary; no install-time Bun dependency materialization is required.'
  }
  if (runtimeManifest.dependencyMode === 'bundled-node-modules') {
    return 'This package is launch-ready with the full bundled node_modules fallback and restored symlinks after install.'
  }
  if (runtimeManifest.dependencyMode === 'bundled-runtime-node-modules') {
    return 'This package is launch-ready with a bundled runtime node_modules closure and restored symlinks after install.'
  }
  if (runtimeManifest.dependencyMode === 'resource-pack-runtime-node-modules') {
    return 'This package is launch-ready after Proma Host installs and mounts the runtime node_modules resource pack.'
  }
  return 'This package is launch-ready after Proma Host installer runs bun install --production --frozen-lockfile inside the installed root.'
}

function parseArgs(args: string[]): CliOptions {
  let openScienceRoot = process.env.PROMA_OPENSCIENCE_ROOT?.trim() || defaultOpenScienceRoot
  let outDir = process.env.PROMA_OPENSCIENCE_PACKAGE_OUT_DIR?.trim() || defaultOutDir
  let dryRun = process.env.PROMA_OPENSCIENCE_PACKAGE_DRY_RUN === '1'
  let bundleNodeModules = process.env.PROMA_OPENSCIENCE_PACKAGE_BUNDLE_NODE_MODULES === '1'
  let bundleRuntimeNodeModules = process.env.PROMA_OPENSCIENCE_PACKAGE_BUNDLE_RUNTIME_NODE_MODULES === '1'
  let externalizeRuntimeNodeModules = process.env.PROMA_OPENSCIENCE_PACKAGE_EXTERNALIZE_RUNTIME_NODE_MODULES === '1'
  let compiledRuntime = process.env.PROMA_OPENSCIENCE_PACKAGE_COMPILED_RUNTIME === '1'
  let compiledBinaryPath = process.env.PROMA_OPENSCIENCE_COMPILED_BINARY_PATH?.trim()

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    const next = args[index + 1]
    if (arg === '--openscience-root' && next) {
      openScienceRoot = next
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
    if (arg === '--bundle-node-modules') {
      bundleNodeModules = true
      continue
    }
    if (arg === '--bundle-runtime-node-modules') {
      bundleRuntimeNodeModules = true
      continue
    }
    if (arg === '--externalize-runtime-node-modules') {
      externalizeRuntimeNodeModules = true
      continue
    }
    if (arg === '--compiled-runtime') {
      compiledRuntime = true
      continue
    }
    if (arg === '--compiled-binary' && next) {
      compiledBinaryPath = next
      index += 1
      continue
    }
    if (arg === '--help' || arg === '-h') {
      printHelp()
      process.exit(0)
    }
    throw new Error(`Unknown argument: ${arg}`)
  }

  const nodeModulesModeCount = [
    bundleNodeModules,
    bundleRuntimeNodeModules,
    externalizeRuntimeNodeModules,
  ].filter(Boolean).length
  if (nodeModulesModeCount > 1) {
    throw new Error('--bundle-node-modules, --bundle-runtime-node-modules, and --externalize-runtime-node-modules are mutually exclusive')
  }
  if (compiledRuntime && nodeModulesModeCount > 0) {
    throw new Error('--compiled-runtime cannot be combined with node_modules bundling modes')
  }

  return {
    openScienceRoot: path.resolve(openScienceRoot),
    outDir: path.resolve(outDir),
    dryRun,
    bundleNodeModules,
    bundleRuntimeNodeModules,
    externalizeRuntimeNodeModules,
    compiledRuntime,
    compiledBinaryPath: compiledBinaryPath ? path.resolve(compiledBinaryPath) : undefined,
  }
}

function printHelp(): void {
  console.log([
    'Usage: bun run scripts/package-openscience-host-app.ts [--openscience-root <path>] [--out-dir <path>] [--dry-run] [--bundle-node-modules | --bundle-runtime-node-modules | --externalize-runtime-node-modules | --compiled-runtime]',
    '',
    'Creates an install-root-materialized OpenScience Host App package zip, catalog JSON, and runtime manifest.',
    '--dry-run prints the runtime manifest and package input summary without writing zip/catalog files.',
    '--bundle-node-modules packages the full source node_modules tree as a smoke/recovery fallback.',
    '--bundle-runtime-node-modules packages only the runtime node_modules symlink closure to avoid install-time registry access.',
    '--externalize-runtime-node-modules writes the runtime node_modules closure to a resource pack and declares a mount in the module catalog.',
    '--compiled-runtime packages a current-platform compiled OpenScience binary instead of the Bun source runtime.',
    '--compiled-binary points --compiled-runtime at an explicit binary path; otherwise the current-platform backend/cli/dist binary is detected.',
  ].join('\n'))
}

function resolveRuntimeMode(options: CliOptions): OpenScienceRuntimeMode {
  return options.compiledRuntime ? 'compiled-binary' : 'source-ts-bun'
}

function resolveNodeModulesBundleMode(options: CliOptions): NodeModulesBundleMode {
  if (options.bundleNodeModules) return 'full'
  if (options.bundleRuntimeNodeModules) return 'runtime-closure'
  if (options.externalizeRuntimeNodeModules) return 'runtime-closure-resource-pack'
  return 'none'
}

function resolveDependencyMode(
  runtimeMode: OpenScienceRuntimeMode,
  nodeModulesBundleMode: NodeModulesBundleMode,
): OpenScienceRuntimeManifest['dependencyMode'] {
  if (runtimeMode === 'compiled-binary') return 'compiled-binary'
  if (nodeModulesBundleMode === 'full') return 'bundled-node-modules'
  if (nodeModulesBundleMode === 'runtime-closure') return 'bundled-runtime-node-modules'
  if (nodeModulesBundleMode === 'runtime-closure-resource-pack') return 'resource-pack-runtime-node-modules'
  return 'install-root-bun-production-frozen-online-materialized'
}

function createOpenScienceRuntimeDependencies(
  runtimeManifest: OpenScienceRuntimeManifest,
): Array<Record<string, unknown>> {
  if (runtimeManifest.dependencyMode === 'compiled-binary') return []
  return [
    {
      id: 'bun',
      name: 'Bun',
      version: '>=1.3.5',
      required: true,
    },
  ]
}

function shouldWriteDependencyMaterializationReport(runtimeManifest: OpenScienceRuntimeManifest): boolean {
  return runtimeManifest.dependencyMode !== 'compiled-binary'
}

function resolveCompiledBinaryPath(openScienceRoot: string, explicitPath?: string): string {
  if (explicitPath) {
    assertCompiledBinaryPath(explicitPath)
    return explicitPath
  }

  const candidate = path.join(
    openScienceRoot,
    'backend/cli/dist/@synsci',
    `openscience-${runtimePlatformName()}-${runtimeArchName()}`,
    'bin',
    process.platform === 'win32' ? 'openscience.exe' : 'openscience',
  )
  assertCompiledBinaryPath(candidate)
  return candidate
}

function assertCompiledBinaryPath(binaryPath: string): void {
  if (!existsSync(binaryPath)) {
    throw new Error(`OpenScience compiled binary not found: ${binaryPath}`)
  }
  if (!lstatSync(binaryPath).isFile()) {
    throw new Error(`OpenScience compiled binary is not a file: ${binaryPath}`)
  }
}

function runtimePlatformName(): string {
  if (process.platform === 'win32') return 'windows'
  return process.platform
}

function runtimeArchName(): string {
  return process.arch
}

function createOpenSciencePackage(options: CliOptions): PackageResult {
  assertOpenScienceRoot(options.openScienceRoot)
  const runtimeMode = resolveRuntimeMode(options)
  const nodeModulesBundleMode = resolveNodeModulesBundleMode(options)
  const compiledBinaryPath = runtimeMode === 'compiled-binary'
    ? resolveCompiledBinaryPath(options.openScienceRoot, options.compiledBinaryPath)
    : undefined
  assertRequiredArtifacts(options.openScienceRoot, runtimeMode, compiledBinaryPath)
  const packageVersion = readPackageVersion(options.openScienceRoot)
  const runtimeManifest = createOpenScienceRuntimeManifest(options.openScienceRoot, {
    nodeModulesBundleMode,
    runtimeMode,
    compiledBinaryPath,
  })
  const materializedWorkspaceDirectories = runtimeManifest.dependencyMaterialization.materializedWorkspacePackages
    .map((workspacePackage) => workspacePackage.packageDirectory)
  const installRootPackageJsonBuffer = createInstallRootPackageJsonBuffer(
    options.openScienceRoot,
    materializedWorkspaceDirectories,
    runtimeMode,
  )
  const runtimeManifestBuffer = Buffer.from(JSON.stringify(runtimeManifest, null, 2), 'utf-8')
  const modulePackageBuffer = createModulePackageManifestBuffer(runtimeManifest, packageVersion, {
    openScienceRoot: options.openScienceRoot,
    compiledBinaryPath,
  })
  const dependencyMaterializationBuffer = shouldWriteDependencyMaterializationReport(runtimeManifest)
    ? Buffer.from(JSON.stringify(runtimeManifest.dependencyMaterialization, null, 2), 'utf-8')
    : undefined
  const nodeModulesBundlePlan = createNodeModulesBundlePlan(
    options.openScienceRoot,
    materializedWorkspaceDirectories,
    runtimeManifest.dependencyMaterialization.materializedWorkspacePackages,
    runtimeManifest.dependencyMaterialization.unresolvedExternalDependencies,
    nodeModulesBundleMode,
  )
  const shouldExternalizeRuntimeNodeModules = nodeModulesBundlePlan?.mode === 'runtime-closure-resource-pack'
  const initialPackageSymlinks = nodeModulesBundlePlan?.mode === 'runtime-closure-resource-pack'
    ? filterModuleRootRuntimeSymlinks(nodeModulesBundlePlan.symlinks)
    : nodeModulesBundlePlan?.symlinks ?? []
  const packageSymlinksManifestBuffer = nodeModulesBundlePlan
    ? createPackageSymlinksManifestBuffer(initialPackageSymlinks)
    : undefined
  const generatedMetadata = collectGeneratedPackageMetadata([
    { relativePath: 'package.json', buffer: installRootPackageJsonBuffer },
    { relativePath: 'SIMULATOR_RUNTIME_MANIFEST.json', buffer: runtimeManifestBuffer },
    { relativePath: 'SIMULATOR_MODULE_PACKAGE.json', buffer: modulePackageBuffer },
    { relativePath: 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json', buffer: dependencyMaterializationBuffer },
    ...(packageSymlinksManifestBuffer
      ? [{ relativePath: PACKAGE_SYMLINKS_MANIFEST, buffer: packageSymlinksManifestBuffer }]
      : []),
  ])
  const inputStats = collectPackageInputStats(
    options.openScienceRoot,
    materializedWorkspaceDirectories,
    { nodeModulesBundlePlan, runtimeMode, compiledBinaryPath },
  )

  if (options.dryRun) {
    const packageSizeReport = createPackageSizeReport({
      runtimeManifest,
      inputStats,
      generatedMetadata,
    })
    return {
      fileCount: packageSizeReport.totals.fileCount,
      uncompressedBytes: packageSizeReport.totals.uncompressedBytes,
      expectedRootMarkers: runtimeManifest.expectedRootMarkers,
      runtimeManifest,
      packageSizeReport,
    }
  }

  mkdirSync(options.outDir, { recursive: true })

  const archivePath = path.join(
    options.outDir,
    runtimeMode === 'compiled-binary' ? 'openscience-compiled-runtime.zip' : 'openscience-source-layout.zip',
  )
  const catalogPath = path.join(options.outDir, 'host-app-catalog.openscience.json')
  const dependencyMaterializationReportPath = path.join(options.outDir, 'openscience-dependency-materialization-report.json')
  const packageSizeReportPath = path.join(options.outDir, PACKAGE_SIZE_REPORT_FILE)
  const runtimeManifestPath = path.join(options.outDir, 'openscience-runtime-manifest.json')
  const runtimeNodeModulesResourcePack = shouldExternalizeRuntimeNodeModules
    ? createRuntimeNodeModulesResourcePack({
        outDir: options.outDir,
        openScienceRoot: options.openScienceRoot,
        packageVersion,
        plan: nodeModulesBundlePlan,
      })
    : undefined
  const zip = new AdmZip()
  let fileCount = 0
  const packageSymlinks: PackageSymlinkRecord[] = [...initialPackageSymlinks]

  zip.addFile('openscience/package.json', installRootPackageJsonBuffer)
  fileCount += 1

  for (const file of OPENSCIENCE_COMPLIANCE_FILES) {
    if (addFileIfExists(zip, options.openScienceRoot, file)) fileCount += 1
  }

  if (runtimeMode === 'source-ts-bun') {
    for (const file of OPENSCIENCE_PACKAGE_FILES) {
      if (addFileIfExists(zip, options.openScienceRoot, file)) fileCount += 1
    }
    for (const directory of OPENSCIENCE_PACKAGE_DIRS) {
      fileCount += addDirectory(zip, options.openScienceRoot, directory)
    }
    for (const directory of OPENSCIENCE_INSTALL_SUPPORT_DIRS) {
      fileCount += addDirectory(zip, options.openScienceRoot, directory)
    }
    for (const materializedPackage of runtimeManifest.dependencyMaterialization.materializedWorkspacePackages) {
      fileCount += addDirectory(zip, options.openScienceRoot, materializedPackage.packageDirectory)
    }
  } else {
    if (!compiledBinaryPath) throw new Error('OpenScience compiled binary path was not resolved')
    addExternalFile(zip, compiledBinaryPath, 'backend/cli/bin/openscience')
    fileCount += 1
    fileCount += addDirectory(zip, options.openScienceRoot, 'backend/cli/skills')
  }
  if (nodeModulesBundlePlan?.mode === 'full') {
    fileCount += addDirectoryWithSymlinkManifest(zip, options.openScienceRoot, 'node_modules', packageSymlinks)
    addBundledNodeModulesWorkspaceSymlinks(
      runtimeManifest.dependencyMaterialization.materializedWorkspacePackages,
      packageSymlinks,
    )
    addBundledNodeModulesDependencySymlinks(
      options.openScienceRoot,
      runtimeManifest.dependencyMaterialization.unresolvedExternalDependencies,
      packageSymlinks,
    )
    zip.addFile(`openscience/${PACKAGE_SYMLINKS_MANIFEST}`, createPackageSymlinksManifestBuffer(packageSymlinks))
    fileCount += 1
  }
  if (nodeModulesBundlePlan?.mode === 'runtime-closure') {
    for (const packageDirectory of nodeModulesBundlePlan.packageDirectories) {
      fileCount += addDirectoryWithSymlinkManifest(
        zip,
        options.openScienceRoot,
        packageDirectory,
        packageSymlinks,
        shouldExcludeRuntimeNodeModulesEntry,
      )
    }
    zip.addFile(`openscience/${PACKAGE_SYMLINKS_MANIFEST}`, createPackageSymlinksManifestBuffer(packageSymlinks))
    fileCount += 1
  }
  if (nodeModulesBundlePlan?.mode === 'runtime-closure-resource-pack') {
    zip.addFile(`openscience/${PACKAGE_SYMLINKS_MANIFEST}`, createPackageSymlinksManifestBuffer(packageSymlinks))
    fileCount += 1
  }

  zip.addFile('openscience/SIMULATOR_RUNTIME_MANIFEST.json', runtimeManifestBuffer)
  fileCount += 1

  zip.addFile('openscience/SIMULATOR_MODULE_PACKAGE.json', modulePackageBuffer)
  fileCount += 1

  if (dependencyMaterializationBuffer) {
    zip.addFile('openscience/SIMULATOR_DEPENDENCY_MATERIALIZATION.json', dependencyMaterializationBuffer)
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
        id: 'openscience',
        installation: {
          source: 'downloadable',
          channel: 'stable',
          version: packageVersion,
          installHint: runtimeManifest.dependencyMode === 'compiled-binary'
            ? 'OpenScience compiled binary package; no install-time Bun dependency materialization is required.'
            : 'OpenScience install-root package with Bun production frozen online dependency materialization.',
          downloadUrl: pathToFileURL(archivePath).toString(),
          archiveType: 'zip',
          sha256,
          sizeBytes,
          expectedRootMarkers: runtimeManifest.expectedRootMarkers,
          packageManifestPath: 'SIMULATOR_MODULE_PACKAGE.json',
          runtimeManifestPath: 'SIMULATOR_RUNTIME_MANIFEST.json',
          ...(shouldWriteDependencyMaterializationReport(runtimeManifest)
            ? { dependencyMaterializationReportPath: 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json' }
            : {}),
          runtimeDependencies: createOpenScienceRuntimeDependencies(runtimeManifest),
          resourceDependencies: [
            ...createOpenScienceResourceDependencies({
              includeRuntimeNodeModulesResourcePack: shouldExternalizeRuntimeNodeModules,
              runtimeNodeModulesResourcePack,
            }),
          ],
        },
      },
    ],
  }
  writeJson(catalogPath, catalog)
  if (shouldWriteDependencyMaterializationReport(runtimeManifest)) {
    writeJson(dependencyMaterializationReportPath, runtimeManifest.dependencyMaterialization)
  }
  writeJson(packageSizeReportPath, packageSizeReport)
  writeJson(runtimeManifestPath, runtimeManifest)

  return {
    archivePath,
    catalogPath,
    dependencyMaterializationReportPath: shouldWriteDependencyMaterializationReport(runtimeManifest)
      ? dependencyMaterializationReportPath
      : undefined,
    packageSizeReportPath,
    runtimeNodeModulesResourcePack,
    runtimeManifestPath,
    sha256,
    sizeBytes,
    fileCount: packageSizeReport.totals.fileCount,
    uncompressedBytes: packageSizeReport.totals.uncompressedBytes,
    expectedRootMarkers: runtimeManifest.expectedRootMarkers,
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
      requiredArtifactGroupCount: runtimeManifest.requiredArtifactGroups.length,
      requiredArtifactCount: runtimeManifest.requiredArtifacts.length,
      packageManifestCount: runtimeManifest.packageManifests.length,
      materializedWorkspacePackageCount: runtimeManifest.dependencyMaterialization.materializedWorkspacePackages.length,
      missingWorkspacePackageCount: runtimeManifest.dependencyMaterialization.missingWorkspacePackages.length,
      workspaceDependencyCount: runtimeManifest.unresolvedDependencies.workspaceDependencies.length,
      externalDependencyCount: runtimeManifest.unresolvedDependencies.externalDependencies.length,
      nodeModulesBundled: runtimeManifest.dependencyMaterialization.nodeModulesBundled,
      launchReady: runtimeManifest.launchReadyContract.launchReady,
      standaloneBlockerCount: runtimeManifest.standaloneBlockers.blockers.length,
      reportedUrlSource: runtimeManifest.adapter.readiness.source,
      healthUrlTemplate: runtimeManifest.health.urlTemplate,
      packageInputCount: result.packageSizeReport.inputs.length,
      largestPackageInput: result.packageSizeReport.largestInputs[0]?.relativePath ?? null,
      sizeBudgetWarningCount: result.packageSizeReport.sizeBudgetWarnings.length,
    },
    ...(includeRuntimeManifest ? { runtimeManifest } : {}),
  }
}

function createModulePackageManifestBuffer(
  runtimeManifest: OpenScienceRuntimeManifest,
  version: string | undefined,
  options: {
    openScienceRoot: string
    compiledBinaryPath?: string
  },
): Buffer {
  return Buffer.from(JSON.stringify(omitUndefinedValues({
    schemaVersion: 'simulator-host-app-package-v0',
    id: 'openscience',
    channel: 'stable',
    version,
    mode: runtimeManifest.mode,
    dependencyMode: runtimeManifest.dependencyMode,
    createdAt: new Date().toISOString(),
    runtimeManifest: 'SIMULATOR_RUNTIME_MANIFEST.json',
    dependencyMaterializationReport: shouldWriteDependencyMaterializationReport(runtimeManifest)
      ? 'SIMULATOR_DEPENDENCY_MATERIALIZATION.json'
      : undefined,
    dependencyMaterialization: runtimeManifest.dependencyMaterialization,
    launchReadyContract: runtimeManifest.launchReadyContract,
    standaloneBlockers: runtimeManifest.standaloneBlockers,
    requiredArtifacts: runtimeManifest.requiredArtifacts,
    requiredArtifactGroups: runtimeManifest.requiredArtifactGroups,
    runtimeDependencies: createOpenScienceRuntimeDependencies(runtimeManifest),
    resourceDependencies: createOpenScienceResourceDependencies({
      includeRuntimeNodeModulesResourcePack: runtimeManifest.dependencyMode === 'resource-pack-runtime-node-modules',
    }),
    reportedUrl: REPORTED_URL_SEMANTICS,
    provenance: createOpenSciencePackageProvenance(options.openScienceRoot, {
      compiledBinaryPath: options.compiledBinaryPath,
    }),
  }), null, 2), 'utf-8')
}

function createOpenSciencePackageProvenance(
  openScienceRoot: string,
  options: {
    compiledBinaryPath?: string
  } = {},
): OpenSciencePackageProvenance {
  const warnings: string[] = []
  const builderGit = readOptionalGitInfo(electronDir, 'builder', warnings)
  const sourceGit = readOptionalGitInfo(openScienceRoot, 'openscience', warnings)
  const builderVersion = readPackageInfo(path.join(electronDir, 'package.json'))?.version
  const sourcePackage = readPackageInfo(path.join(openScienceRoot, 'package.json'))
  const cliPackage = readPackageInfo(path.join(openScienceRoot, 'backend', 'cli', 'package.json'))
  const modelsSnapshot = readOpenScienceModelsSnapshot(openScienceRoot, warnings)
  const artifacts = options.compiledBinaryPath
    ? readCompiledBinaryArtifacts(options.compiledBinaryPath, warnings)
    : undefined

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
      ...(builderVersion ? { version: builderVersion } : {}),
      script: 'package-openscience-host-app.ts',
      tools: readToolVersions(),
      ...(builderGit ? { git: builderGit } : {}),
    },
    source: {
      id: 'openscience',
      ...(sourcePackage ? { package: sourcePackage } : {}),
      ...(cliPackage ? { cliPackage } : {}),
      ...(sourceGit ? { git: sourceGit } : {}),
      ...(modelsSnapshot ? { modelsSnapshot } : {}),
    },
    ...(artifacts ? { artifacts } : {}),
    warnings,
  }
}

function readOptionalGitInfo(sourceRoot: string, label: string, warnings: string[]): PackageGitInfo | undefined {
  const git = readGitInfo(sourceRoot)
  if (!git) {
    warnings.push(`${label} git provenance unavailable`)
    return undefined
  }
  return git
}

function readGitInfo(sourceRoot: string): PackageGitInfo | null {
  if (!existsSync(sourceRoot)) return null
  try {
    const commit = execGit(sourceRoot, ['rev-parse', 'HEAD'])
    const describe = tryExecGit(sourceRoot, ['describe', '--tags', '--always', '--dirty'])
    const statusShort = execGit(sourceRoot, ['status', '--short'])
      .split('\n')
      .map((line) => line.trim())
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

function readToolVersions(): OpenSciencePackageProvenance['builder']['tools'] {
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

function readPackageInfo(packageJsonPath: string): PackageInfo | undefined {
  try {
    const value = readJsonFile(packageJsonPath) as {
      name?: unknown
      version?: unknown
      packageManager?: unknown
    }
    const info: PackageInfo = {
      ...(typeof value.name === 'string' ? { name: value.name } : {}),
      ...(typeof value.version === 'string' ? { version: value.version } : {}),
      ...(typeof value.packageManager === 'string' ? { packageManager: value.packageManager } : {}),
    }
    return Object.keys(info).length > 0 ? info : undefined
  } catch {
    return undefined
  }
}

function readOpenScienceModelsSnapshot(
  openScienceRoot: string,
  warnings: string[],
): OpenSciencePackageProvenance['source']['modelsSnapshot'] | undefined {
  const absolutePath = path.join(openScienceRoot, OPENSCIENCE_MODELS_SNAPSHOT_RELATIVE_PATH)
  try {
    if (!existsSync(absolutePath) || !lstatSync(absolutePath).isFile()) throw new Error('missing models snapshot')
    return {
      relativePath: OPENSCIENCE_MODELS_SNAPSHOT_RELATIVE_PATH,
      sha256: sha256File(absolutePath),
    }
  } catch {
    warnings.push(`openscience models snapshot sha256 unavailable: ${OPENSCIENCE_MODELS_SNAPSHOT_RELATIVE_PATH}`)
    return undefined
  }
}

function readCompiledBinaryArtifacts(
  compiledBinaryPath: string,
  warnings: string[],
): OpenSciencePackageProvenance['artifacts'] | undefined {
  try {
    return {
      compiledBinarySha256: sha256File(compiledBinaryPath),
    }
  } catch {
    warnings.push('compiled OpenScience binary sha256 unavailable')
    return undefined
  }
}

function createOpenScienceResourceDependencies(options: {
  includeRuntimeNodeModulesResourcePack?: boolean
  runtimeNodeModulesResourcePack?: RuntimeNodeModulesResourcePackResult
} = {}): Array<Record<string, unknown>> {
  const dependencies: Array<Record<string, unknown>> = [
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
  ]

  if (options.includeRuntimeNodeModulesResourcePack || options.runtimeNodeModulesResourcePack) {
    const resourcePack = options.runtimeNodeModulesResourcePack
    dependencies.push(omitUndefinedValues({
      id: RUNTIME_NODE_MODULES_RESOURCE_PACK_ID,
      name: 'OpenScience runtime node_modules',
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
          source: 'node_modules/.bun',
          target: 'node_modules/.bun',
          kind: 'symlink-directory',
        },
      ],
    }))
  }

  return dependencies
}

function createRuntimeNodeModulesResourcePack(options: {
  outDir: string
  openScienceRoot: string
  packageVersion: string | undefined
  plan: NodeModulesBundlePlan
}): RuntimeNodeModulesResourcePackResult {
  const resourceDirectoryName = RUNTIME_NODE_MODULES_RESOURCE_PACK_ID
  const manifestFileName = RUNTIME_NODE_MODULES_RESOURCE_PACK_MANIFEST_FILE
  const archivePath = path.join(options.outDir, `${resourceDirectoryName}.zip`)
  const version = options.packageVersion ?? '0.0.0'
  const zip = new AdmZip()
  const resourceManifestBuffer = Buffer.from(JSON.stringify({
    schemaVersion: 'host-app-resource-pack-v0',
    id: RUNTIME_NODE_MODULES_RESOURCE_PACK_ID,
    version,
  }, null, 2), 'utf-8')
  let fileCount = 0
  const symlinks: PackageSymlinkRecord[] = []

  zip.addFile(`${resourceDirectoryName}/${manifestFileName}`, resourceManifestBuffer)
  fileCount += 1

  for (const packageDirectory of options.plan.packageDirectories) {
    fileCount += addDirectoryToResourcePackZipWithSymlinkManifest(
      zip,
      options.openScienceRoot,
      packageDirectory,
      resourceDirectoryName,
      symlinks,
    )
  }
  if (symlinks.length > 0) {
    zip.addFile(
      `${resourceDirectoryName}/${RUNTIME_NODE_MODULES_RESOURCE_PACK_SYMLINKS_FILE}`,
      createPackageSymlinksManifestBuffer(symlinks),
    )
    fileCount += 1
  }

  zip.writeZip(archivePath)

  return {
    id: RUNTIME_NODE_MODULES_RESOURCE_PACK_ID,
    name: 'OpenScience runtime node_modules',
    version,
    archivePath,
    sha256: sha256File(archivePath),
    sizeBytes: statSync(archivePath).size,
    fileCount,
    uncompressedBytes: options.plan.uncompressedBytes + resourceManifestBuffer.length,
    resourceDirectoryName,
    manifestFileName,
  }
}

function createOpenScienceRuntimeManifest(
  openScienceRoot: string,
  options: {
    nodeModulesBundleMode?: NodeModulesBundleMode
    runtimeMode?: OpenScienceRuntimeMode
    compiledBinaryPath?: string
  } = {},
): OpenScienceRuntimeManifest {
  const nodeModulesBundleMode = options.nodeModulesBundleMode ?? 'none'
  const runtimeMode = options.runtimeMode ?? 'source-ts-bun'
  const rootPackageJson = readJsonFile(path.join(openScienceRoot, 'package.json')) as {
    packageManager?: unknown
  }
  const sourcePackageManifests = OPENSCIENCE_RUNTIME_PACKAGE_MANIFESTS
    .map((relativePath) => readPackageJsonSummary(openScienceRoot, relativePath))
    .filter((summary): summary is PackageJsonSummary => Boolean(summary))
  const packageManifests = runtimeMode === 'compiled-binary' ? [] : sourcePackageManifests
  const workspaceDependencies = uniqueSorted(packageManifests.flatMap((summary) => summary.workspaceDependencies))
  const externalDependencies = uniqueSorted(packageManifests.flatMap((summary) => summary.externalDependencies))
  const dependencyMaterialization = createDependencyMaterializationReport(
    openScienceRoot,
    packageManifests,
    externalDependencies,
    { nodeModulesBundleMode, runtimeMode },
  )
  const launchReadyContract = createLaunchReadyContract(nodeModulesBundleMode, runtimeMode)
  const requiredArtifactGroups = runtimeMode === 'compiled-binary'
    ? COMPILED_REQUIRED_ARTIFACT_GROUPS
    : SOURCE_REQUIRED_ARTIFACT_GROUPS
  const expectedRootMarkers = runtimeMode === 'compiled-binary'
    ? COMPILED_EXPECTED_ROOT_MARKERS
    : EXPECTED_ROOT_MARKERS

  return {
    schemaVersion: 'simulator-openscience-runtime-manifest-v0',
    id: 'openscience',
    mode: runtimeMode === 'compiled-binary' ? 'compiled-binary' : 'install-root-materialized',
    standalone: true,
    dependencyMode: resolveDependencyMode(runtimeMode, nodeModulesBundleMode),
    generatedAt: new Date().toISOString(),
    runtime: {
      command: runtimeMode === 'compiled-binary'
        ? [...OPENSCIENCE_COMPILED_RUNTIME_COMMAND]
        : [...OPENSCIENCE_RUNTIME_COMMAND],
      packageManager: typeof rootPackageJson.packageManager === 'string' ? rootPackageJson.packageManager : null,
      bun: typeof rootPackageJson.packageManager === 'string' && rootPackageJson.packageManager.startsWith('bun@')
        ? rootPackageJson.packageManager.slice('bun@'.length)
        : null,
    },
    adapter: {
      type: 'openscience-cli',
      profile: 'cli-serve',
      cwd: '.',
      readiness: REPORTED_URL_SEMANTICS,
    },
    ui: {
      mode: 'embedded-localhost',
      route: '/host-apps/openscience',
      title: 'OpenScience',
      urlTemplate: '${reportedUrl}',
    },
    health: {
      type: 'http',
      urlTemplate: '${reportedUrl}/global/health',
      timeoutMs: 30000,
      usesReportedUrl: true,
    },
    requirements: {
      runtimes: runtimeMode === 'compiled-binary'
        ? []
        : [
            {
              name: 'Bun',
              command: 'bun',
              versionArgs: ['--version'],
              minVersion: '1.3.5',
              installHint: 'OpenScience downloadable packages require Bun because install-root dependency materialization uses bun install --production --frozen-lockfile.',
            },
          ],
    },
    requiredArtifacts: flattenRequiredArtifacts(requiredArtifactGroups),
    requiredArtifactGroups: requiredArtifactGroups.map((group) => ({
      ...group,
      requiredArtifacts: [...group.requiredArtifacts],
    })),
    expectedRootMarkers,
    packageInputs: {
      files: runtimeMode === 'compiled-binary'
        ? ['package.json', options.compiledBinaryPath ? path.relative(openScienceRoot, options.compiledBinaryPath) : 'backend/cli/bin/openscience']
        : ['package.json', ...OPENSCIENCE_PACKAGE_FILES],
      directories: runtimeMode === 'compiled-binary'
        ? ['backend/cli/skills']
        : [...OPENSCIENCE_PACKAGE_DIRS],
      installSupportDirectories: runtimeMode === 'compiled-binary'
        ? []
        : [...OPENSCIENCE_INSTALL_SUPPORT_DIRS],
      materializedWorkspaceDirectories: dependencyMaterialization.materializedWorkspacePackages
        .map((workspacePackage) => workspacePackage.packageDirectory),
      excludedDirectoryNames: [...EXCLUDED_DIR_NAMES].sort(),
    },
    packageManifests,
    dependencyMaterialization,
    launchReadyContract,
    standaloneBlockers: createStandaloneBlockers(),
    unresolvedDependencies: {
      externalBunWorkspaceRequired: false,
      reason: runtimeMode === 'compiled-binary'
        ? 'OpenScience compiled binary packages do not require Bun workspace dependency materialization at install time.'
        : 'Proma Host installer materializes the packaged Bun workspace with bun install --production --frozen-lockfile before activating the installed root.',
      workspaceDependencies,
      externalDependencies,
    },
  }
}

function createLaunchReadyContract(
  nodeModulesBundleMode: NodeModulesBundleMode,
  runtimeMode: OpenScienceRuntimeMode,
): LaunchReadyContract {
  if (runtimeMode === 'compiled-binary') {
    return {
      schemaVersion: 'simulator-host-app-launch-contract-v0',
      launchReady: true,
      status: 'ready-after-unpack',
      installRoot: '.',
      cwd: '.',
      command: [...OPENSCIENCE_COMPILED_RUNTIME_COMMAND],
      adapterType: 'openscience-cli',
      profile: 'cli-serve',
      readiness: REPORTED_URL_SEMANTICS,
      uiUrlTemplate: '${reportedUrl}',
      healthUrlTemplate: '${reportedUrl}/global/health',
      requiredBeforeStart: [
        'Unzip package into an isolated install root.',
        'Ensure backend/cli/bin/openscience is executable.',
        'Run the compiled serve command and require a localhost reportedUrl plus /global/health success.',
      ],
      blockedBy: [],
    }
  }

  const usesRuntimeResourcePack = nodeModulesBundleMode === 'runtime-closure-resource-pack'
  return {
    schemaVersion: 'simulator-host-app-launch-contract-v0',
    launchReady: true,
    status: usesRuntimeResourcePack ? 'ready-after-resource-pack-mount' : 'ready-after-install-materialization',
    installRoot: '.',
    cwd: '.',
    command: [...OPENSCIENCE_RUNTIME_COMMAND],
    adapterType: 'openscience-cli',
    profile: 'cli-serve',
    readiness: REPORTED_URL_SEMANTICS,
    uiUrlTemplate: '${reportedUrl}',
    healthUrlTemplate: '${reportedUrl}/global/health',
    requiredBeforeStart: usesRuntimeResourcePack
      ? [
          `Install resource pack ${RUNTIME_NODE_MODULES_RESOURCE_PACK_ID}.`,
          'Mount resource pack path node_modules/.bun into the installed module root before restoring SIMULATOR_PACKAGE_SYMLINKS.json.',
          'Run the serve command and require a localhost reportedUrl plus /global/health success.',
        ]
      : [...LAUNCH_READY_REQUIRED_BEFORE_START],
    blockedBy: [],
  }
}

function createStandaloneBlockers(): StandaloneBlockerMetadata {
  return {
    standaloneReady: true,
    blockers: [],
  }
}

function createDependencyMaterializationReport(
  openScienceRoot: string,
  packageManifests: readonly PackageJsonSummary[],
  entryExternalDependencies: readonly string[],
  options: {
    nodeModulesBundleMode?: NodeModulesBundleMode
    runtimeMode?: OpenScienceRuntimeMode
  } = {},
): DependencyMaterializationReport {
  const nodeModulesBundleMode = options.nodeModulesBundleMode ?? 'none'
  const runtimeMode = options.runtimeMode ?? 'source-ts-bun'
  if (runtimeMode === 'compiled-binary') {
    return {
      schemaVersion: 'simulator-openscience-dependency-materialization-v0',
      strategy: 'compiled-binary-no-install-materialization',
      status: 'not-required',
      standaloneReady: true,
      installRoot: '.',
      workspacePackageSourcesBundled: true,
      nodeModulesBundled: true,
      nodeModulesBundleMode: 'none',
      nodeModulesProvidedByResourcePack: false,
      materializedWorkspacePackages: [],
      missingWorkspacePackages: [],
      unresolvedExternalDependencies: [],
      lockfiles: [],
      bunfigFiles: [],
      installSupportDirectories: [],
      resolvedSymlinkFiles: [],
      detectedNodeModulesPaths: [],
      isolatedInstallRootVerification: {
        installCommand: [],
        serveCommand: [...OPENSCIENCE_COMPILED_RUNTIME_COMMAND],
        requiredBeforeStandalone: [
          'Unzip package into an isolated install root.',
          'Ensure backend/cli/bin/openscience is executable.',
          'Run the compiled serve command and require a localhost reportedUrl plus /global/health success.',
        ],
      },
    }
  }
  const workspacePackages = readWorkspacePackageMap(openScienceRoot)
  const materializedByName = new Map<string, WorkspacePackageMaterialization>()
  const missingRequestedBy = new Map<string, Set<string>>()
  const pending = packageManifests.flatMap((summary) => (
    summary.workspaceDependencies.map((dependencyName) => ({
      dependencyName,
      requestedBy: describePackageRequester(summary),
    }))
  ))

  for (let index = 0; index < pending.length; index += 1) {
    const { dependencyName, requestedBy } = pending[index]!
    if (materializedByName.has(dependencyName)) {
      addRequester(materializedByName.get(dependencyName)!.requestedBy, requestedBy)
      continue
    }

    const packageDirectory = workspacePackages.get(dependencyName)
    if (!packageDirectory) {
      const requesters = missingRequestedBy.get(dependencyName) ?? new Set<string>()
      requesters.add(requestedBy)
      missingRequestedBy.set(dependencyName, requesters)
      continue
    }

    const summary = readPackageJsonSummary(openScienceRoot, path.join(packageDirectory, 'package.json'))
    if (!summary) continue
    const materializedPackage: WorkspacePackageMaterialization = {
      name: summary.name,
      packageDirectory: summary.packageDirectory,
      packageJsonPath: summary.relativePath,
      requestedBy: [requestedBy],
      dependencies: summary.dependencies,
      workspaceDependencies: summary.workspaceDependencies,
      externalDependencies: summary.externalDependencies,
    }
    materializedByName.set(dependencyName, materializedPackage)

    for (const transitiveDependency of summary.workspaceDependencies) {
      pending.push({
        dependencyName: transitiveDependency,
        requestedBy: describePackageRequester(summary),
      })
    }
  }

  const materializedWorkspacePackages = [...materializedByName.values()]
    .map((workspacePackage) => ({
      ...workspacePackage,
      requestedBy: uniqueSorted(workspacePackage.requestedBy),
    }))
    .sort((left, right) => left.packageDirectory.localeCompare(right.packageDirectory))
  const materializedExternalDependencies = materializedWorkspacePackages.flatMap((workspacePackage) => workspacePackage.externalDependencies)
  const lockfiles = [
    'bun.lock',
    '.openscience/bun.lock',
  ].map((relativePath) => ({
    relativePath,
    present: existsSync(path.join(openScienceRoot, relativePath)),
  }))
  const bunfigFiles = [
    'bunfig.toml',
    'backend/cli/bunfig.toml',
    'frontend/workspace/bunfig.toml',
  ].map((relativePath) => ({
    relativePath,
    present: existsSync(path.join(openScienceRoot, relativePath)),
  }))
  const installSupportDirectories = OPENSCIENCE_INSTALL_SUPPORT_DIRS.map((relativePath) => ({
    relativePath,
    present: existsSync(path.join(openScienceRoot, relativePath)),
  }))

  return {
    schemaVersion: 'simulator-openscience-dependency-materialization-v0',
    strategy: 'copy-workspace-package-sources-and-record-install-inputs',
    status: nodeModulesBundleMode === 'runtime-closure-resource-pack'
      ? 'provided-by-resource-pack'
      : 'requires-install-materialization',
    standaloneReady: true,
    installRoot: '.',
    workspacePackageSourcesBundled: true,
    nodeModulesBundled: nodeModulesBundleMode !== 'none',
    nodeModulesBundleMode,
    nodeModulesProvidedByResourcePack: nodeModulesBundleMode === 'runtime-closure-resource-pack',
    ...(nodeModulesBundleMode === 'runtime-closure-resource-pack'
      ? { nodeModulesResourcePackId: RUNTIME_NODE_MODULES_RESOURCE_PACK_ID }
      : {}),
    materializedWorkspacePackages,
    missingWorkspacePackages: [...missingRequestedBy.entries()]
      .map(([name, requestedBy]) => ({
        name,
        requestedBy: uniqueSorted([...requestedBy]),
      }))
      .sort((left, right) => left.name.localeCompare(right.name)),
    unresolvedExternalDependencies: uniqueSorted([
      ...entryExternalDependencies,
      ...materializedExternalDependencies,
    ]),
    lockfiles,
    bunfigFiles,
    installSupportDirectories,
    resolvedSymlinkFiles: collectResolvedSymlinkFiles(openScienceRoot, materializedWorkspacePackages.map((workspacePackage) => workspacePackage.packageDirectory)),
    detectedNodeModulesPaths: collectDetectedNodeModulesPaths(openScienceRoot, [
      '.',
      'backend/cli',
      '.openscience',
      ...materializedWorkspacePackages.map((workspacePackage) => workspacePackage.packageDirectory),
    ]),
    isolatedInstallRootVerification: {
      installCommand: ['bun', 'install', '--production', '--frozen-lockfile'],
      serveCommand: [...OPENSCIENCE_RUNTIME_COMMAND],
      requiredBeforeStandalone: [
        'Unzip package into an isolated install root.',
        'Run bun install --production --frozen-lockfile from that install root.',
        'Run the serve command and require a localhost reportedUrl plus /global/health success.',
      ],
    },
  }
}

function readWorkspacePackageMap(openScienceRoot: string): Map<string, string> {
  const rootPackageJson = readJsonFile(path.join(openScienceRoot, 'package.json')) as {
    workspaces?: string[] | { packages?: string[] }
  }
  const workspacePatterns = Array.isArray(rootPackageJson.workspaces)
    ? rootPackageJson.workspaces
    : Array.isArray(rootPackageJson.workspaces?.packages)
      ? rootPackageJson.workspaces.packages
      : []
  const workspacePackages = new Map<string, string>()

  for (const workspacePattern of workspacePatterns) {
    for (const packageDirectory of expandWorkspacePattern(openScienceRoot, workspacePattern)) {
      const packageJsonPath = path.join(openScienceRoot, packageDirectory, 'package.json')
      if (!existsSync(packageJsonPath)) continue
      const packageJson = readJsonFile(packageJsonPath) as { name?: unknown }
      if (typeof packageJson.name === 'string') {
        workspacePackages.set(packageJson.name, normalizePath(packageDirectory))
      }
    }
  }

  return workspacePackages
}

function expandWorkspacePattern(openScienceRoot: string, workspacePattern: string): string[] {
  if (!workspacePattern.includes('*')) return [normalizePath(workspacePattern)]
  const wildcardIndex = workspacePattern.indexOf('*')
  const beforeWildcard = workspacePattern.slice(0, wildcardIndex)
  const afterWildcard = workspacePattern.slice(wildcardIndex + 1)
  const baseDirectory = beforeWildcard.endsWith('/') ? beforeWildcard.slice(0, -1) : path.dirname(beforeWildcard)
  const absoluteBaseDirectory = path.join(openScienceRoot, baseDirectory)
  if (!existsSync(absoluteBaseDirectory) || !lstatSync(absoluteBaseDirectory).isDirectory()) return []

  return readdirSync(absoluteBaseDirectory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => normalizePath(path.join(baseDirectory, entry.name, afterWildcard)))
    .filter((packageDirectory) => existsSync(path.join(openScienceRoot, packageDirectory, 'package.json')))
}

function collectDetectedNodeModulesPaths(openScienceRoot: string, packageDirectories: readonly string[]): string[] {
  return uniqueSorted(packageDirectories
    .map((packageDirectory) => normalizePath(path.join(packageDirectory, 'node_modules')))
    .filter((relativePath) => existsSync(path.join(openScienceRoot, relativePath))))
}

function collectResolvedSymlinkFiles(openScienceRoot: string, packageDirectories: readonly string[]): string[] {
  return uniqueSorted(packageDirectories.flatMap((packageDirectory) => collectResolvedSymlinkFilesInDirectory(openScienceRoot, packageDirectory)))
}

function collectResolvedSymlinkFilesInDirectory(root: string, relativeDirectory: string): string[] {
  const absoluteDirectory = path.join(root, relativeDirectory)
  if (!existsSync(absoluteDirectory) || !lstatSync(absoluteDirectory).isDirectory()) return []

  const resolvedSymlinkFiles: string[] = []
  for (const entry of readdirSync(absoluteDirectory, { withFileTypes: true })) {
    const relativePath = path.join(relativeDirectory, entry.name)
    if (shouldExclude(entry.name)) continue

    if (entry.isSymbolicLink()) {
      if (statRequiredFileSymlink(root, relativePath)) resolvedSymlinkFiles.push(normalizePath(relativePath))
      continue
    }
    if (entry.isDirectory()) {
      resolvedSymlinkFiles.push(...collectResolvedSymlinkFilesInDirectory(root, relativePath))
    }
  }
  return resolvedSymlinkFiles
}

function describePackageRequester(summary: PackageJsonSummary): string {
  return `${summary.name} (${summary.packageDirectory})`
}

function addRequester(requestedBy: string[], requester: string): void {
  if (!requestedBy.includes(requester)) requestedBy.push(requester)
}

function readPackageJsonSummary(openScienceRoot: string, relativePath: string): PackageJsonSummary | null {
  const absolutePath = path.join(openScienceRoot, relativePath)
  if (!existsSync(absolutePath)) return null
  const packageJson = readJsonFile(absolutePath) as {
    name?: unknown
    dependencies?: Record<string, unknown>
  }
  const dependencies = Object.entries(packageJson.dependencies ?? {})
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

function createInstallRootPackageJsonBuffer(
  openScienceRoot: string,
  materializedWorkspaceDirectories: readonly string[],
  runtimeMode: OpenScienceRuntimeMode = 'source-ts-bun',
): Buffer {
  const sourcePackageJson = readJsonFile(path.join(openScienceRoot, 'package.json')) as Record<string, unknown>
  if (runtimeMode === 'compiled-binary') {
    const installRootPackageJson: Record<string, unknown> = {
      name: 'openscience',
      private: true,
      type: 'module',
    }
    for (const key of ['version', 'description', 'license', 'repository']) {
      if (sourcePackageJson[key] !== undefined) installRootPackageJson[key] = sourcePackageJson[key]
    }
    return Buffer.from(`${JSON.stringify(installRootPackageJson, null, 2)}\n`, 'utf-8')
  }

  const sourceWorkspaces = sourcePackageJson.workspaces as { catalog?: unknown } | undefined
  const installRootPackageJson: Record<string, unknown> = {}
  for (const key of [
    '$schema',
    'name',
    'version',
    'private',
    'type',
    'packageManager',
    'description',
    'license',
    'repository',
    'overrides',
    'trustedDependencies',
    'patchedDependencies',
  ]) {
    if (sourcePackageJson[key] !== undefined) installRootPackageJson[key] = sourcePackageJson[key]
  }

  installRootPackageJson.workspaces = {
    packages: uniqueSorted([
      'backend/cli',
      ...materializedWorkspaceDirectories,
    ]),
    ...(sourceWorkspaces && sourceWorkspaces.catalog ? { catalog: sourceWorkspaces.catalog } : {}),
  }

  return Buffer.from(`${JSON.stringify(installRootPackageJson, null, 2)}\n`, 'utf-8')
}

function collectGeneratedPackageMetadata(
  metadata: readonly Array<{ relativePath: string; buffer: Buffer | undefined }>,
): GeneratedPackageMetadata[] {
  return metadata
    .filter((item): item is { relativePath: string; buffer: Buffer } => Boolean(item.buffer))
    .map((item) => ({
      relativePath: item.relativePath,
      bytes: item.buffer.length,
    }))
}

function collectPackageInputStats(
  openScienceRoot: string,
  materializedWorkspaceDirectories: readonly string[],
  options: {
    nodeModulesBundlePlan?: NodeModulesBundlePlan
    runtimeMode?: OpenScienceRuntimeMode
    compiledBinaryPath?: string
  } = {},
): PackageInputStats {
  const inputs: PackageSizeInput[] = []
  const runtimeMode = options.runtimeMode ?? 'source-ts-bun'

  for (const file of OPENSCIENCE_COMPLIANCE_FILES) {
    const absolutePath = path.join(openScienceRoot, file)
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

  if (runtimeMode === 'compiled-binary') {
    if (options.compiledBinaryPath && existsSync(options.compiledBinaryPath)) {
      inputs.push({
        category: 'compiled-binary',
        relativePath: 'backend/cli/bin/openscience',
        fileCount: 1,
        uncompressedBytes: lstatSync(options.compiledBinaryPath).size,
      })
    }
    const skillsStats = collectDirectoryInputStats(openScienceRoot, 'backend/cli/skills')
    pushPackageSizeInput(inputs, {
      category: 'source-directory',
      relativePath: 'backend/cli/skills',
      ...skillsStats,
    })
    return {
      fileCount: inputs.reduce((total, input) => total + input.fileCount, 0),
      uncompressedBytes: inputs.reduce((total, input) => total + input.uncompressedBytes, 0),
      inputs,
    }
  }

  for (const file of OPENSCIENCE_PACKAGE_FILES) {
    const absolutePath = path.join(openScienceRoot, file)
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
  for (const directory of OPENSCIENCE_PACKAGE_DIRS) {
    const stats = collectDirectoryInputStats(openScienceRoot, directory)
    pushPackageSizeInput(inputs, {
      category: 'source-directory',
      relativePath: normalizePath(directory),
      ...stats,
    })
  }
  for (const directory of OPENSCIENCE_INSTALL_SUPPORT_DIRS) {
    const stats = collectDirectoryInputStats(openScienceRoot, directory)
    pushPackageSizeInput(inputs, {
      category: 'install-support-directory',
      relativePath: normalizePath(directory),
      ...stats,
    })
  }
  for (const directory of materializedWorkspaceDirectories) {
    const stats = collectDirectoryInputStats(openScienceRoot, directory)
    pushPackageSizeInput(inputs, {
      category: 'materialized-workspace-package',
      relativePath: normalizePath(directory),
      ...stats,
    })
  }
  if (options.nodeModulesBundlePlan?.mode === 'full') {
    const stats = collectBundledNodeModulesInputStats(openScienceRoot, 'node_modules')
    pushPackageSizeInput(inputs, {
      category: 'bundled-node-modules',
      relativePath: 'node_modules',
      ...stats,
    })
  }
  if (options.nodeModulesBundlePlan?.mode === 'runtime-closure') {
    pushPackageSizeInput(inputs, {
      category: 'bundled-runtime-node-modules',
      relativePath: 'node_modules/.bun runtime closure',
      fileCount: options.nodeModulesBundlePlan.fileCount,
      uncompressedBytes: options.nodeModulesBundlePlan.uncompressedBytes,
    })
  }

  return {
    fileCount: inputs.reduce((total, input) => total + input.fileCount, 0),
    uncompressedBytes: inputs.reduce((total, input) => total + input.uncompressedBytes, 0),
    inputs,
  }
}

function collectDirectoryInputStats(root: string, relativeDirectory: string): { fileCount: number; uncompressedBytes: number } {
  return collectDirectoryInputStatsWithExclusions(root, relativeDirectory, shouldExclude, true)
}

function collectBundledNodeModulesInputStats(root: string, relativeDirectory: string): { fileCount: number; uncompressedBytes: number } {
  return collectDirectoryInputStatsWithExclusions(root, relativeDirectory, shouldExcludeBundledNodeModulesEntry, false)
}

function collectDirectoryInputStatsWithExclusions(
  root: string,
  relativeDirectory: string,
  shouldExcludeEntry: (entryName: string) => boolean,
  includeSymlinkTargetFiles: boolean,
): { fileCount: number; uncompressedBytes: number } {
  const absoluteDirectory = path.join(root, relativeDirectory)
  if (!existsSync(absoluteDirectory)) return { fileCount: 0, uncompressedBytes: 0 }
  if (!lstatSync(absoluteDirectory).isDirectory()) return { fileCount: 0, uncompressedBytes: 0 }

  let fileCount = 0
  let uncompressedBytes = 0
  for (const entry of readdirSync(absoluteDirectory, { withFileTypes: true })) {
    const relativePath = path.join(relativeDirectory, entry.name)
    if (shouldExcludeEntry(entry.name)) continue

    if (entry.isSymbolicLink()) {
      if (!includeSymlinkTargetFiles) continue
      const stats = statRequiredFileSymlink(root, relativePath)
      fileCount += 1
      uncompressedBytes += stats.size
      continue
    }
    if (entry.isDirectory()) {
      const stats = collectDirectoryInputStatsWithExclusions(
        root,
        relativePath,
        shouldExcludeEntry,
        includeSymlinkTargetFiles,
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

function collectDirectoryInputStatsWithPathExclusions(
  root: string,
  relativeDirectory: string,
  shouldExcludeEntry: (relativePath: string, entryName: string) => boolean,
  includeSymlinkTargetFiles: boolean,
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
      if (!includeSymlinkTargetFiles) continue
      const stats = statRequiredFileSymlink(root, relativePath)
      fileCount += 1
      uncompressedBytes += stats.size
      continue
    }
    if (entry.isDirectory()) {
      const stats = collectDirectoryInputStatsWithPathExclusions(
        root,
        relativePath,
        shouldExcludeEntry,
        includeSymlinkTargetFiles,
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

function pushPackageSizeInput(inputs: PackageSizeInput[], input: PackageSizeInput): void {
  if (input.fileCount === 0 && input.uncompressedBytes === 0) return
  inputs.push(input)
}

function createPackageSizeReport(options: {
  runtimeManifest: OpenScienceRuntimeManifest
  inputStats: PackageInputStats
  generatedMetadata: readonly GeneratedPackageMetadata[]
  archivePath?: string
  archiveSizeBytes?: number
  runtimeNodeModulesResourcePack?: RuntimeNodeModulesResourcePackResult
}): OpenSciencePackageSizeReport {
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
  const fileCount = sourceFileCount + generatedFileCount + resourcePackFileCount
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
    schemaVersion: 'simulator-openscience-package-size-report-v0',
    id: 'openscience',
    dependencyMode: options.runtimeManifest.dependencyMode,
    nodeModulesBundled: options.runtimeManifest.dependencyMaterialization.nodeModulesBundled,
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
      fileCount,
      uncompressedBytes,
      ...(options.archiveSizeBytes ? { archiveSizeBytes: options.archiveSizeBytes } : {}),
      ...(totalDownloadSizeBytes !== undefined ? { totalDownloadSizeBytes } : {}),
      ...(totalCompressionRatio !== undefined ? { compressionRatio: totalCompressionRatio } : {}),
    },
    inputs: inputs.sort((left, right) => left.relativePath.localeCompare(right.relativePath)),
    largestInputs: [...inputs]
      .sort((left, right) => right.uncompressedBytes - left.uncompressedBytes || left.relativePath.localeCompare(right.relativePath))
      .slice(0, 10),
    sizeBudgetWarnings: createPackageSizeWarnings(
      options.runtimeManifest,
      uncompressedBytes,
      options.archiveSizeBytes,
    ),
  }
}

function createPackageSizeWarnings(
  runtimeManifest: OpenScienceRuntimeManifest,
  uncompressedBytes: number,
  archiveSizeBytes: number | undefined,
): PackageSizeWarning[] {
  const warnings: PackageSizeWarning[] = []
  if (runtimeManifest.dependencyMode === 'bundled-node-modules') {
    warnings.push({
      id: 'bundled-node-modules-fallback',
      severity: 'warning',
      message: 'Bundled node_modules is a smoke/recovery fallback; release packages should prefer install-root materialization or a shared runtime pack.',
    })
  }
  if (runtimeManifest.dependencyMode === 'bundled-runtime-node-modules') {
    warnings.push({
      id: 'bundled-runtime-node-modules-fallback',
      severity: 'warning',
      message: 'Bundled runtime node_modules closure avoids install-time registry access; future release packages should move this into a shared dependency pack.',
    })
  }
  if (archiveSizeBytes !== undefined && archiveSizeBytes > ARCHIVE_SIZE_WARNING_BYTES) {
    warnings.push({
      id: 'archive-size-over-budget',
      severity: 'warning',
      message: 'OpenScience archive size exceeds the provisional downloadable module budget.',
      budgetBytes: ARCHIVE_SIZE_WARNING_BYTES,
      actualBytes: archiveSizeBytes,
    })
  }
  if (uncompressedBytes > UNCOMPRESSED_SIZE_WARNING_BYTES) {
    warnings.push({
      id: 'uncompressed-size-over-budget',
      severity: 'warning',
      message: 'OpenScience unpacked package size exceeds the provisional install-root budget.',
      budgetBytes: UNCOMPRESSED_SIZE_WARNING_BYTES,
      actualBytes: uncompressedBytes,
    })
  }
  return warnings
}

function roundRatio(value: number): number {
  return Number(value.toFixed(4))
}

function assertOpenScienceRoot(openScienceRoot: string): void {
  const packageJsonPath = path.join(openScienceRoot, 'package.json')
  if (!existsSync(packageJsonPath)) throw new Error(`OpenScience package.json not found: ${packageJsonPath}`)
  const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as { name?: unknown }
  if (packageJson.name !== '@synsci/monorepo' && packageJson.name !== 'openscience') {
    throw new Error(`Expected OpenScience root package name "@synsci/monorepo", got ${String(packageJson.name)}`)
  }
}

function assertRequiredArtifacts(
  openScienceRoot: string,
  runtimeMode: OpenScienceRuntimeMode,
  compiledBinaryPath?: string,
): void {
  const artifacts = [
    ...OPENSCIENCE_COMPLIANCE_FILES,
    ...(runtimeMode === 'compiled-binary'
      ? ['backend/cli/skills']
      : flattenRequiredArtifacts(SOURCE_REQUIRED_ARTIFACT_GROUPS)),
  ]
  const missing = artifacts.filter((artifact) => {
    const artifactPath = path.join(openScienceRoot, artifact)
    if (!existsSync(artifactPath)) return true
    const isComplianceFile = OPENSCIENCE_COMPLIANCE_FILES.some((file) => file === artifact)
    return isComplianceFile && !lstatSync(artifactPath).isFile()
  })
  if (runtimeMode === 'compiled-binary') {
    if (!compiledBinaryPath) missing.push('backend/cli/dist/<current-platform>/bin/openscience')
    if (compiledBinaryPath && !existsSync(compiledBinaryPath)) missing.push(compiledBinaryPath)
  }
  if (missing.length > 0) {
    throw new Error([
      'OpenScience downloadable module artifacts are missing.',
      `Missing: ${missing.join(', ')}`,
      runtimeMode === 'compiled-binary'
        ? 'Build the current-platform OpenScience compiled binary before packaging with --compiled-runtime.'
        : 'Build OpenScience workspace-web and keep server/skills/adapter files present before packaging.',
    ].join('\n'))
  }
}

function createNodeModulesBundlePlan(
  openScienceRoot: string,
  materializedWorkspaceDirectories: readonly string[],
  workspacePackages: readonly WorkspacePackageMaterialization[],
  dependencyNames: readonly string[],
  mode: NodeModulesBundleMode,
): NodeModulesBundlePlan | undefined {
  if (mode === 'none') return undefined
  if (mode === 'full') {
    return {
      mode,
      packageDirectories: ['node_modules'],
      symlinks: createBundledPackageSymlinkRecords(openScienceRoot, workspacePackages, dependencyNames),
      fileCount: 0,
      uncompressedBytes: 0,
    }
  }

  return createRuntimeNodeModulesBundlePlan(openScienceRoot, materializedWorkspaceDirectories, mode)
}

function createRuntimeNodeModulesBundlePlan(
  openScienceRoot: string,
  materializedWorkspaceDirectories: readonly string[],
  mode: 'runtime-closure' | 'runtime-closure-resource-pack',
): NodeModulesBundlePlan {
  const symlinkRecords = new Map<string, PackageSymlinkRecord>()
  const packageDirectories = new Set<string>()
  const scannedDirectories = new Set<string>()
  const pendingDirectories = collectRuntimeNodeModulesRoots(materializedWorkspaceDirectories)

  for (let index = 0; index < pendingDirectories.length; index += 1) {
    collectRuntimeNodeModulesSymlinks(
      openScienceRoot,
      pendingDirectories[index]!,
      symlinkRecords,
      packageDirectories,
      pendingDirectories,
      scannedDirectories,
    )
  }

  const packageDirectoryList = uniqueSorted([...packageDirectories])
  const stats = collectRuntimeNodeModulesPackageStats(openScienceRoot, packageDirectoryList)

  return {
    mode,
    packageDirectories: packageDirectoryList,
    symlinks: uniqueSortedSymlinks([...symlinkRecords.values()]),
    fileCount: stats.fileCount,
    uncompressedBytes: stats.uncompressedBytes,
  }
}

function collectRuntimeNodeModulesRoots(materializedWorkspaceDirectories: readonly string[]): string[] {
  return uniqueSorted([
    'backend/cli/node_modules',
    '.openscience/node_modules',
    ...materializedWorkspaceDirectories.map((directory) => normalizePath(path.join(directory, 'node_modules'))),
  ])
}

function collectRuntimeNodeModulesSymlinks(
  openScienceRoot: string,
  relativeDirectory: string,
  symlinkRecords: Map<string, PackageSymlinkRecord>,
  packageDirectories: Set<string>,
  pendingDirectories: string[],
  scannedDirectories: Set<string>,
): void {
  const normalizedDirectory = normalizePath(relativeDirectory)
  if (scannedDirectories.has(normalizedDirectory)) return
  scannedDirectories.add(normalizedDirectory)

  const absoluteDirectory = path.join(openScienceRoot, normalizedDirectory)
  if (!existsSync(absoluteDirectory) || !lstatSync(absoluteDirectory).isDirectory()) return

  for (const entry of readdirSync(absoluteDirectory, { withFileTypes: true })) {
    if (shouldExcludeBundledNodeModulesEntry(entry.name)) continue
    const relativePath = normalizePath(path.join(normalizedDirectory, entry.name))
    const absolutePath = path.join(openScienceRoot, relativePath)

    if (entry.isSymbolicLink()) {
      const target = normalizePath(readlinkSync(absolutePath))
      symlinkRecords.set(`${relativePath}\0${target}`, { path: relativePath, target })
      const storeDirectory = resolveBunStorePackageDirectory(openScienceRoot, absolutePath)
      if (storeDirectory && !packageDirectories.has(storeDirectory)) {
        packageDirectories.add(storeDirectory)
        pendingDirectories.push(storeDirectory)
      }
      continue
    }

    if (entry.isDirectory()) {
      collectRuntimeNodeModulesSymlinks(
        openScienceRoot,
        relativePath,
        symlinkRecords,
        packageDirectories,
        pendingDirectories,
        scannedDirectories,
      )
    }
  }
}

function resolveBunStorePackageDirectory(openScienceRoot: string, symlinkPath: string): string | null {
  let realPath: string
  let realRoot: string
  try {
    realPath = realpathSync(symlinkPath)
    realRoot = realpathSync(openScienceRoot)
  } catch {
    return null
  }

  const relativePath = normalizePath(path.relative(realRoot, realPath))
  const storePrefix = 'node_modules/.bun/'
  if (!relativePath.startsWith(storePrefix)) return null
  const packageDirectoryName = relativePath.slice(storePrefix.length).split('/')[0]
  if (!packageDirectoryName || packageDirectoryName === 'node_modules') return null
  return `${storePrefix}${packageDirectoryName}`
}

function collectRuntimeNodeModulesPackageStats(
  openScienceRoot: string,
  packageDirectories: readonly string[],
): { fileCount: number; uncompressedBytes: number } {
  let fileCount = 0
  let uncompressedBytes = 0
  for (const packageDirectory of packageDirectories) {
    const stats = collectDirectoryInputStatsWithPathExclusions(
      openScienceRoot,
      packageDirectory,
      shouldExcludeRuntimeNodeModulesEntry,
      false,
    )
    fileCount += stats.fileCount
    uncompressedBytes += stats.uncompressedBytes
  }
  return { fileCount, uncompressedBytes }
}

function createBundledPackageSymlinkRecords(
  openScienceRoot: string,
  workspacePackages: readonly WorkspacePackageMaterialization[],
  dependencyNames: readonly string[],
): PackageSymlinkRecord[] {
  const symlinks = collectDirectorySymlinks(openScienceRoot, 'node_modules', shouldExcludeBundledNodeModulesEntry)
  addBundledNodeModulesWorkspaceSymlinks(workspacePackages, symlinks)
  addBundledNodeModulesDependencySymlinks(openScienceRoot, dependencyNames, symlinks)
  return uniqueSortedSymlinks(symlinks)
}

function createPackageSymlinksManifestBuffer(symlinks: readonly PackageSymlinkRecord[]): Buffer {
  return Buffer.from(JSON.stringify({
    schemaVersion: 'simulator-package-symlinks-v0',
    links: uniqueSortedSymlinks(symlinks),
  }, null, 2), 'utf-8')
}

function filterModuleRootRuntimeSymlinks(symlinks: readonly PackageSymlinkRecord[]): PackageSymlinkRecord[] {
  return symlinks.filter((symlink) => !symlink.path.startsWith('node_modules/.bun/'))
}

function collectDirectorySymlinks(
  root: string,
  relativeDirectory: string,
  shouldExcludeEntry: (entryName: string) => boolean,
): PackageSymlinkRecord[] {
  const absoluteDirectory = path.join(root, relativeDirectory)
  if (!existsSync(absoluteDirectory) || !lstatSync(absoluteDirectory).isDirectory()) return []

  const symlinks: PackageSymlinkRecord[] = []
  for (const entry of readdirSync(absoluteDirectory, { withFileTypes: true })) {
    const relativePath = path.join(relativeDirectory, entry.name)
    if (shouldExcludeEntry(entry.name)) continue

    if (entry.isSymbolicLink()) {
      symlinks.push({
        path: normalizePath(relativePath),
        target: normalizePath(readlinkSync(path.join(root, relativePath))),
      })
      continue
    }
    if (entry.isDirectory()) {
      symlinks.push(...collectDirectorySymlinks(root, relativePath, shouldExcludeEntry))
    }
  }
  return symlinks
}

function addFileIfExists(zip: AdmZip, root: string, relativePath: string): boolean {
  const absolutePath = path.join(root, relativePath)
  if (!existsSync(absolutePath)) return false
  const stats = lstatSync(absolutePath)
  if (!stats.isFile()) return false
  zip.addFile(toZipPath(relativePath), readFileSync(absolutePath))
  return true
}

function addExternalFile(zip: AdmZip, sourcePath: string, packageRelativePath: string): void {
  const stats = lstatSync(sourcePath)
  if (!stats.isFile()) throw new Error(`Expected file: ${sourcePath}`)
  zip.addFile(toZipPath(packageRelativePath), readFileSync(sourcePath))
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
    if (shouldExclude(entry.name)) continue

    if (entry.isSymbolicLink()) {
      statRequiredFileSymlink(root, relativePath)
      zip.addFile(toZipPath(relativePath), readFileSync(path.join(root, relativePath)))
      fileCount += 1
      continue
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

function addDirectoryWithSymlinkManifest(
  zip: AdmZip,
  root: string,
  relativeDirectory: string,
  symlinks: PackageSymlinkRecord[],
  shouldExcludeEntry: (relativePath: string, entryName: string) => boolean = shouldExcludeBundledNodeModulesPathEntry,
): number {
  const absoluteDirectory = path.join(root, relativeDirectory)
  if (!existsSync(absoluteDirectory)) return 0
  if (!lstatSync(absoluteDirectory).isDirectory()) return 0
  return addDirectoryEntriesWithSymlinkManifest(zip, root, relativeDirectory, symlinks, shouldExcludeEntry)
}

function addDirectoryEntriesWithSymlinkManifest(
  zip: AdmZip,
  root: string,
  relativeDirectory: string,
  symlinks: PackageSymlinkRecord[],
  shouldExcludeEntry: (relativePath: string, entryName: string) => boolean,
): number {
  let fileCount = 0
  const absoluteDirectory = path.join(root, relativeDirectory)
  for (const entry of readdirSync(absoluteDirectory, { withFileTypes: true })) {
    const relativePath = path.join(relativeDirectory, entry.name)
    if (shouldExcludeEntry(relativePath, entry.name)) continue

    if (entry.isSymbolicLink()) {
      symlinks.push({
        path: normalizePath(relativePath),
        target: normalizePath(readlinkSync(path.join(root, relativePath))),
      })
      continue
    }
    if (entry.isDirectory()) {
      fileCount += addDirectoryEntriesWithSymlinkManifest(zip, root, relativePath, symlinks, shouldExcludeEntry)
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

function addBundledNodeModulesDependencySymlinks(
  openScienceRoot: string,
  dependencyNames: readonly string[],
  symlinks: PackageSymlinkRecord[],
): void {
  const existingPaths = new Set(symlinks.map((symlink) => symlink.path))
  for (const dependencyName of uniqueSorted(dependencyNames)) {
    const dependencyTarget = normalizePath(path.join('node_modules', '.bun', 'node_modules', dependencyName))
    const absoluteTarget = path.join(openScienceRoot, dependencyTarget)
    if (!existsSync(absoluteTarget)) continue

    const dependencyLink = normalizePath(path.join('node_modules', dependencyName))
    if (existingPaths.has(dependencyLink)) continue

    symlinks.push({
      path: dependencyLink,
      target: normalizePath(path.relative(path.dirname(dependencyLink), dependencyTarget)),
    })
    existingPaths.add(dependencyLink)
  }
}

function addBundledNodeModulesWorkspaceSymlinks(
  workspacePackages: readonly WorkspacePackageMaterialization[],
  symlinks: PackageSymlinkRecord[],
): void {
  const existingPaths = new Set(symlinks.map((symlink) => symlink.path))
  for (const workspacePackage of workspacePackages) {
    const dependencyLink = normalizePath(path.join('node_modules', workspacePackage.name))
    if (existingPaths.has(dependencyLink)) continue
    symlinks.push({
      path: dependencyLink,
      target: normalizePath(path.relative(path.dirname(dependencyLink), workspacePackage.packageDirectory)),
    })
    existingPaths.add(dependencyLink)
  }
}

function statRequiredFileSymlink(root: string, relativePath: string): ReturnType<typeof statSync> {
  try {
    const stats = statSync(path.join(root, relativePath))
    if (!stats.isFile()) throw new Error(`Refusing to package non-file symlink: ${relativePath}`)
    return stats
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Refusing to package non-file symlink:')) throw error
    throw new Error(`Refusing to package unresolved symlink: ${relativePath}`)
  }
}

function shouldExclude(entryName: string): boolean {
  return EXCLUDED_DIR_NAMES.has(entryName)
}

function shouldExcludeBundledNodeModulesEntry(entryName: string): boolean {
  return entryName === '.git' ||
    entryName === '.turbo' ||
    entryName === 'coverage' ||
    entryName === 'playwright-report' ||
    entryName === 'test-results'
}

function shouldExcludeBundledNodeModulesPathEntry(_relativePath: string, entryName: string): boolean {
  return shouldExcludeBundledNodeModulesEntry(entryName)
}

function shouldExcludeRuntimeNodeModulesEntry(relativePath: string, entryName: string): boolean {
  const normalized = normalizePath(relativePath)
  return normalized.endsWith('.map') ||
    normalized.endsWith('.d.ts') ||
    normalized.endsWith('.d.mts') ||
    normalized.endsWith('.d.cts') ||
    (isMarkdownDocument(normalized) && !isLegalDocumentName(entryName)) ||
    shouldExcludeRuntimeNativePlatformEntry(normalized, entryName) ||
    shouldExcludeBundledNodeModulesEntry(entryName)
}

function shouldExcludeRuntimeNativePlatformEntry(normalizedPath: string, entryName: string): boolean {
  return shouldExcludeTreeSitterBashPrebuild(normalizedPath) ||
    shouldExcludeBunPtyPlatformLibrary(normalizedPath, entryName)
}

function shouldExcludeTreeSitterBashPrebuild(normalizedPath: string): boolean {
  const prebuildMarker = '/node_modules/tree-sitter-bash/prebuilds/'
  if (!normalizedPath.includes(prebuildMarker)) return false

  const prebuildPath = normalizedPath.slice(normalizedPath.indexOf(prebuildMarker) + prebuildMarker.length)
  const platformDirectory = prebuildPath.split('/')[0]
  if (!platformDirectory) return false

  return platformDirectory !== `${process.platform}-${process.arch}`
}

function shouldExcludeBunPtyPlatformLibrary(normalizedPath: string, entryName: string): boolean {
  const libraryMarker = '/node_modules/bun-pty/rust-pty/target/release/'
  if (!normalizedPath.includes(libraryMarker)) return false
  if (!entryName.endsWith('.dll') && !entryName.endsWith('.dylib') && !entryName.endsWith('.so')) return false

  return !getCurrentBunPtyLibraryNames().includes(entryName)
}

function getCurrentBunPtyLibraryNames(): string[] {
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

function isMarkdownDocument(normalizedPath: string): boolean {
  return normalizedPath.endsWith('.md') ||
    normalizedPath.endsWith('.markdown') ||
    normalizedPath.endsWith('.mdx')
}

function isLegalDocumentName(entryName: string): boolean {
  const normalizedName = entryName.toLowerCase()
  return normalizedName === 'license' ||
    normalizedName.startsWith('license.') ||
    normalizedName === 'licence' ||
    normalizedName.startsWith('licence.') ||
    normalizedName === 'notice' ||
    normalizedName.startsWith('notice.')
}

function toZipPath(relativePath: string): string {
  return `openscience/${normalizePath(relativePath)}`
}

function toResourcePackZipPath(resourceDirectoryName: string, relativePath: string): string {
  return `${resourceDirectoryName}/${normalizePath(relativePath)}`
}

function normalizePath(value: string): string {
  return value.split(path.sep).join('/')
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

function flattenRequiredArtifacts(groups: readonly ArtifactGroup[]): string[] {
  return uniqueSorted(groups.flatMap((group) => group.requiredArtifacts))
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort()
}

function uniqueSortedSymlinks(values: readonly PackageSymlinkRecord[]): PackageSymlinkRecord[] {
  return [...new Map(values.map((value) => [`${value.path}\0${value.target}`, value])).values()]
    .sort((left, right) => left.path.localeCompare(right.path) || left.target.localeCompare(right.target))
}

function omitUndefinedValues(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined))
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
