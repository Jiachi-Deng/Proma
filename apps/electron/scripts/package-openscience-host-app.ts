#!/usr/bin/env bun
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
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
}

interface PackageResult {
  archivePath?: string
  catalogPath?: string
  runtimeManifestPath?: string
  sha256?: string
  sizeBytes?: number
  fileCount: number
  uncompressedBytes: number
  expectedRootMarkers: string[]
  runtimeManifest: OpenScienceRuntimeManifest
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
  launchReady: false
  status: 'blocked'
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
  standaloneReady: false
  blockers: Array<{
    id: string
    severity: 'blocking'
    reason: string
    evidence: string[]
    requiredBeforeStandalone: string[]
  }>
}

interface OpenScienceRuntimeManifest {
  schemaVersion: 'simulator-openscience-runtime-manifest-v0'
  id: 'openscience'
  mode: 'source-layout'
  standalone: false
  dependencyMode: 'external-bun-workspace-required'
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
  requiredArtifacts: string[]
  requiredArtifactGroups: ArtifactGroup[]
  expectedRootMarkers: string[]
  packageInputs: {
    files: string[]
    directories: string[]
    excludedDirectoryNames: string[]
  }
  packageManifests: PackageJsonSummary[]
  launchReadyContract: LaunchReadyContract
  standaloneBlockers: StandaloneBlockerMetadata
  unresolvedDependencies: {
    externalBunWorkspaceRequired: true
    reason: string
    workspaceDependencies: string[]
    externalDependencies: string[]
  }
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

const LAUNCH_READY_BLOCKED_BY = [
  'bun-workspace-dependencies-not-packaged',
  'source-layout-runtime-requires-install-root-dependency-materialization',
] as const

const LAUNCH_READY_REQUIRED_BEFORE_START = [
  'Materialize the Bun workspace dependency graph inside the installed OpenScience root before runtime-manager starts the package.',
  'Bundle or install the external package dependencies used by backend/cli and frontend/workspace.',
  'Only switch standalone to true after an isolated installed root can run the serve command and pass /global/health.',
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

const OPENSCIENCE_PACKAGE_DIRS = [
  'backend/cli/src',
  'backend/cli/skills',
  'frontend/workspace/dist',
  '.openscience',
] as const

const OPENSCIENCE_PACKAGE_FILES = [
  'package.json',
  'bun.lock',
  'bunfig.toml',
  'backend/cli/package.json',
  'backend/cli/tsconfig.json',
  'backend/cli/bin/openscience',
  'frontend/workspace/package.json',
] as const

const OPENSCIENCE_RUNTIME_PACKAGE_MANIFESTS = [
  'package.json',
  'backend/cli/package.json',
  'frontend/workspace/package.json',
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
  ...flattenRequiredArtifacts(SOURCE_REQUIRED_ARTIFACT_GROUPS),
])

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  const result = createOpenSciencePackage(options)

  console.log(JSON.stringify({
    mode: 'source-layout',
    dependencyMode: 'external-bun-workspace-required',
    note: 'This package records OpenScience downloadable module metadata and runtime semantics. It is not yet a standalone dependency bundle because the source-layout runtime still expects the Bun workspace dependency graph.',
    ...formatPackageResultForCli(result, options.dryRun),
  }, null, 2))
}

function parseArgs(args: string[]): CliOptions {
  let openScienceRoot = process.env.PROMA_OPENSCIENCE_ROOT?.trim() || defaultOpenScienceRoot
  let outDir = process.env.PROMA_OPENSCIENCE_PACKAGE_OUT_DIR?.trim() || defaultOutDir
  let dryRun = process.env.PROMA_OPENSCIENCE_PACKAGE_DRY_RUN === '1'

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
    if (arg === '--help' || arg === '-h') {
      printHelp()
      process.exit(0)
    }
    throw new Error(`Unknown argument: ${arg}`)
  }

  return {
    openScienceRoot: path.resolve(openScienceRoot),
    outDir: path.resolve(outDir),
    dryRun,
  }
}

function printHelp(): void {
  console.log([
    'Usage: bun run scripts/package-openscience-host-app.ts [--openscience-root <path>] [--out-dir <path>] [--dry-run]',
    '',
    'Creates a source-layout OpenScience Host App package zip, catalog JSON, and runtime manifest.',
    '--dry-run prints the runtime manifest and package input summary without writing zip/catalog files.',
  ].join('\n'))
}

function createOpenSciencePackage(options: CliOptions): PackageResult {
  assertOpenScienceRoot(options.openScienceRoot)
  assertRequiredArtifacts(options.openScienceRoot)
  const runtimeManifest = createOpenScienceRuntimeManifest(options.openScienceRoot)
  const inputStats = collectPackageInputStats(options.openScienceRoot)
  const runtimeManifestBuffer = Buffer.from(JSON.stringify(runtimeManifest, null, 2), 'utf-8')
  const modulePackageBuffer = createModulePackageManifestBuffer(runtimeManifest)

  if (options.dryRun) {
    return {
      fileCount: inputStats.fileCount + 2,
      uncompressedBytes: inputStats.uncompressedBytes + runtimeManifestBuffer.length + modulePackageBuffer.length,
      expectedRootMarkers: EXPECTED_ROOT_MARKERS,
      runtimeManifest,
    }
  }

  mkdirSync(options.outDir, { recursive: true })

  const archivePath = path.join(options.outDir, 'openscience-source-layout.zip')
  const catalogPath = path.join(options.outDir, 'host-app-catalog.openscience.json')
  const runtimeManifestPath = path.join(options.outDir, 'openscience-runtime-manifest.json')
  const zip = new AdmZip()
  let fileCount = 0

  for (const file of OPENSCIENCE_PACKAGE_FILES) {
    if (addFileIfExists(zip, options.openScienceRoot, file)) fileCount += 1
  }
  for (const directory of OPENSCIENCE_PACKAGE_DIRS) {
    fileCount += addDirectory(zip, options.openScienceRoot, directory)
  }

  zip.addFile('openscience/SIMULATOR_RUNTIME_MANIFEST.json', runtimeManifestBuffer)
  fileCount += 1

  zip.addFile('openscience/SIMULATOR_MODULE_PACKAGE.json', modulePackageBuffer)
  fileCount += 1

  zip.writeZip(archivePath)
  const sha256 = sha256File(archivePath)
  const sizeBytes = statSync(archivePath).size
  const catalog = {
    schemaVersion: 'host-app-module-catalog-v0',
    packages: [
      {
        id: 'openscience',
        installation: {
          source: 'downloadable',
          installHint: 'OpenScience source-layout package generated from local server, workspace web, skills, and adapter metadata.',
          downloadUrl: pathToFileURL(archivePath).toString(),
          archiveType: 'zip',
          sha256,
          sizeBytes,
          expectedRootMarkers: EXPECTED_ROOT_MARKERS,
          packageManifestPath: 'SIMULATOR_MODULE_PACKAGE.json',
          runtimeManifestPath: 'SIMULATOR_RUNTIME_MANIFEST.json',
          runtimeDependencies: [
            {
              id: 'bun',
              name: 'Bun',
              version: '>=1.3.5',
              required: true,
            },
          ],
          resourceDependencies: [
            {
              id: 'openscience-workspace-web',
              name: 'OpenScience workspace web',
              required: true,
            },
            {
              id: 'openscience-skills',
              name: 'OpenScience skills',
              required: true,
            },
          ],
        },
      },
    ],
  }
  writeJson(catalogPath, catalog)
  writeJson(runtimeManifestPath, runtimeManifest)

  return {
    archivePath,
    catalogPath,
    runtimeManifestPath,
    sha256,
    sizeBytes,
    fileCount,
    uncompressedBytes: inputStats.uncompressedBytes + runtimeManifestBuffer.length + modulePackageBuffer.length,
    expectedRootMarkers: EXPECTED_ROOT_MARKERS,
    runtimeManifest,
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
      workspaceDependencyCount: runtimeManifest.unresolvedDependencies.workspaceDependencies.length,
      externalDependencyCount: runtimeManifest.unresolvedDependencies.externalDependencies.length,
      launchReady: runtimeManifest.launchReadyContract.launchReady,
      standaloneBlockerCount: runtimeManifest.standaloneBlockers.blockers.length,
      reportedUrlSource: runtimeManifest.adapter.readiness.source,
      healthUrlTemplate: runtimeManifest.health.urlTemplate,
    },
    ...(includeRuntimeManifest ? { runtimeManifest } : {}),
  }
}

function createModulePackageManifestBuffer(runtimeManifest: OpenScienceRuntimeManifest): Buffer {
  return Buffer.from(JSON.stringify({
    schemaVersion: 'simulator-host-app-package-v0',
    id: 'openscience',
    mode: 'source-layout',
    dependencyMode: 'external-bun-workspace-required',
    createdAt: new Date().toISOString(),
    runtimeManifest: 'SIMULATOR_RUNTIME_MANIFEST.json',
    launchReadyContract: runtimeManifest.launchReadyContract,
    standaloneBlockers: runtimeManifest.standaloneBlockers,
    requiredArtifacts: flattenRequiredArtifacts(SOURCE_REQUIRED_ARTIFACT_GROUPS),
    requiredArtifactGroups: SOURCE_REQUIRED_ARTIFACT_GROUPS,
    runtimeDependencies: [
      {
        id: 'bun',
        name: 'Bun',
        version: '>=1.3.5',
        required: true,
      },
    ],
    resourceDependencies: [
      {
        id: 'openscience-workspace-web',
        name: 'OpenScience workspace web',
        required: true,
      },
      {
        id: 'openscience-skills',
        name: 'OpenScience skills',
        required: true,
      },
    ],
    reportedUrl: REPORTED_URL_SEMANTICS,
  }, null, 2), 'utf-8')
}

function createOpenScienceRuntimeManifest(openScienceRoot: string): OpenScienceRuntimeManifest {
  const rootPackageJson = readJsonFile(path.join(openScienceRoot, 'package.json')) as {
    packageManager?: unknown
  }
  const packageManifests = OPENSCIENCE_RUNTIME_PACKAGE_MANIFESTS
    .map((relativePath) => readPackageJsonSummary(openScienceRoot, relativePath))
    .filter((summary): summary is PackageJsonSummary => Boolean(summary))
  const workspaceDependencies = uniqueSorted(packageManifests.flatMap((summary) => summary.workspaceDependencies))
  const externalDependencies = uniqueSorted(packageManifests.flatMap((summary) => summary.externalDependencies))
  const launchReadyContract = createLaunchReadyContract()

  return {
    schemaVersion: 'simulator-openscience-runtime-manifest-v0',
    id: 'openscience',
    mode: 'source-layout',
    standalone: false,
    dependencyMode: 'external-bun-workspace-required',
    generatedAt: new Date().toISOString(),
    runtime: {
      command: [...OPENSCIENCE_RUNTIME_COMMAND],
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
    requiredArtifacts: flattenRequiredArtifacts(SOURCE_REQUIRED_ARTIFACT_GROUPS),
    requiredArtifactGroups: SOURCE_REQUIRED_ARTIFACT_GROUPS.map((group) => ({
      ...group,
      requiredArtifacts: [...group.requiredArtifacts],
    })),
    expectedRootMarkers: EXPECTED_ROOT_MARKERS,
    packageInputs: {
      files: [...OPENSCIENCE_PACKAGE_FILES],
      directories: [...OPENSCIENCE_PACKAGE_DIRS],
      excludedDirectoryNames: [...EXCLUDED_DIR_NAMES].sort(),
    },
    packageManifests,
    launchReadyContract,
    standaloneBlockers: createStandaloneBlockers(workspaceDependencies, externalDependencies),
    unresolvedDependencies: {
      externalBunWorkspaceRequired: true,
      reason: 'The current source-layout package does not include a materialized Bun workspace dependency tree. OpenScience serve still expects workspace dependencies to be installed before launch.',
      workspaceDependencies,
      externalDependencies,
    },
  }
}

function createLaunchReadyContract(): LaunchReadyContract {
  return {
    schemaVersion: 'simulator-host-app-launch-contract-v0',
    launchReady: false,
    status: 'blocked',
    installRoot: '.',
    cwd: '.',
    command: [...OPENSCIENCE_RUNTIME_COMMAND],
    adapterType: 'openscience-cli',
    profile: 'cli-serve',
    readiness: REPORTED_URL_SEMANTICS,
    uiUrlTemplate: '${reportedUrl}',
    healthUrlTemplate: '${reportedUrl}/global/health',
    requiredBeforeStart: [...LAUNCH_READY_REQUIRED_BEFORE_START],
    blockedBy: [...LAUNCH_READY_BLOCKED_BY],
  }
}

function createStandaloneBlockers(
  workspaceDependencies: readonly string[],
  externalDependencies: readonly string[],
): StandaloneBlockerMetadata {
  return {
    standaloneReady: false,
    blockers: [
      {
        id: 'bun-workspace-dependencies-not-packaged',
        severity: 'blocking',
        reason: 'The package intentionally excludes node_modules and does not include a materialized Bun workspace dependency graph.',
        evidence: [
          `workspaceDependencies: ${workspaceDependencies.length > 0 ? workspaceDependencies.join(', ') : '(none detected in package manifests)'}`,
          `externalDependencies: ${externalDependencies.length > 0 ? externalDependencies.join(', ') : '(none detected in package manifests)'}`,
          'packageInputs.excludedDirectoryNames includes node_modules',
        ],
        requiredBeforeStandalone: [
          'Copy or install dependencies into the installed root, including workspace:* packages referenced by OpenScience packages.',
          'Verify the installed root can run the launchReadyContract.command with launchReadyContract.cwd as the process cwd.',
        ],
      },
      {
        id: 'runtime-manager-standalone-gate',
        severity: 'blocking',
        reason: 'Proma runtime-manager only starts downloadable packages whose runtime manifest sets standalone to true; this manifest remains false until dependency bundling is solved.',
        evidence: [
          'standalone: false',
          'dependencyMode: external-bun-workspace-required',
        ],
        requiredBeforeStandalone: [
          'Keep source profile fallback disabled for downloadable packages.',
          'Flip standalone only after isolated install-root launch and health checks pass.',
        ],
      },
    ],
  }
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

function collectPackageInputStats(openScienceRoot: string): { fileCount: number; uncompressedBytes: number } {
  let fileCount = 0
  let uncompressedBytes = 0

  for (const file of OPENSCIENCE_PACKAGE_FILES) {
    const absolutePath = path.join(openScienceRoot, file)
    if (!existsSync(absolutePath)) continue
    const stats = lstatSync(absolutePath)
    if (!stats.isFile()) continue
    fileCount += 1
    uncompressedBytes += stats.size
  }
  for (const directory of OPENSCIENCE_PACKAGE_DIRS) {
    const stats = collectDirectoryInputStats(openScienceRoot, directory)
    fileCount += stats.fileCount
    uncompressedBytes += stats.uncompressedBytes
  }

  return { fileCount, uncompressedBytes }
}

function collectDirectoryInputStats(root: string, relativeDirectory: string): { fileCount: number; uncompressedBytes: number } {
  const absoluteDirectory = path.join(root, relativeDirectory)
  if (!existsSync(absoluteDirectory)) return { fileCount: 0, uncompressedBytes: 0 }
  if (!lstatSync(absoluteDirectory).isDirectory()) return { fileCount: 0, uncompressedBytes: 0 }

  let fileCount = 0
  let uncompressedBytes = 0
  for (const entry of readdirSync(absoluteDirectory, { withFileTypes: true })) {
    const relativePath = path.join(relativeDirectory, entry.name)
    if (shouldExclude(entry.name)) continue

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

function assertOpenScienceRoot(openScienceRoot: string): void {
  const packageJsonPath = path.join(openScienceRoot, 'package.json')
  if (!existsSync(packageJsonPath)) throw new Error(`OpenScience package.json not found: ${packageJsonPath}`)
  const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as { name?: unknown }
  if (packageJson.name !== '@synsci/monorepo' && packageJson.name !== 'openscience') {
    throw new Error(`Expected OpenScience root package name "@synsci/monorepo", got ${String(packageJson.name)}`)
  }
}

function assertRequiredArtifacts(openScienceRoot: string): void {
  const missing = flattenRequiredArtifacts(SOURCE_REQUIRED_ARTIFACT_GROUPS).filter((artifact) => (
    !existsSync(path.join(openScienceRoot, artifact))
  ))
  if (missing.length > 0) {
    throw new Error([
      'OpenScience downloadable module artifacts are missing.',
      `Missing: ${missing.join(', ')}`,
      'Build OpenScience workspace-web and keep server/skills/adapter files present before packaging.',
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
    if (shouldExclude(entry.name)) continue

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

function shouldExclude(entryName: string): boolean {
  return EXCLUDED_DIR_NAMES.has(entryName)
}

function toZipPath(relativePath: string): string {
  return `openscience/${normalizePath(relativePath)}`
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

function flattenRequiredArtifacts(groups: readonly ArtifactGroup[]): string[] {
  return uniqueSorted(groups.flatMap((group) => group.requiredArtifacts))
}

function uniqueSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort()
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
