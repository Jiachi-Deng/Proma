#!/usr/bin/env bun
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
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
  runtimeManifest: OpenDesignRuntimeManifest
}

interface PackageJsonSummary {
  name: string
  relativePath: string
  dependencies: string[]
  workspaceDependencies: string[]
  externalDependencies: string[]
}

interface OpenDesignRuntimeManifest {
  schemaVersion: 'simulator-open-design-runtime-manifest-v0'
  id: 'open-design'
  mode: 'source-layout'
  standalone: false
  dependencyMode: 'external-node-modules-required'
  generatedAt: string
  runtime: {
    command: string[]
    node: string | null
    packageManager: string | null
  }
  requiredArtifacts: string[]
  expectedRootMarkers: string[]
  packageInputs: {
    files: string[]
    directories: string[]
    excludedDirectoryNames: string[]
    excludedRelativePrefixes: string[]
  }
  packageManifests: PackageJsonSummary[]
  unresolvedDependencies: {
    externalNodeModulesRequired: true
    reason: string
    workspaceDependencies: string[]
    externalDependencies: string[]
    knownNativeDependencies: string[]
  }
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
  'apps/daemon/bin/od.mjs',
  ...OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS,
]

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  const result = createOpenDesignPackage(options)

  console.log(JSON.stringify({
    mode: 'source-layout',
    dependencyMode: 'external-node-modules-required',
    note: 'This package contains real OpenDesign build outputs and catalog metadata. It is not yet a standalone runtime bundle because OpenDesign packaged-headless still resolves dependencies from node_modules.',
    ...formatPackageResultForCli(result, options.dryRun),
  }, null, 2))
}

function parseArgs(args: string[]): CliOptions {
  let openDesignRoot = process.env.PROMA_OPEN_DESIGN_ROOT?.trim() || defaultOpenDesignRoot
  let outDir = process.env.PROMA_OPEN_DESIGN_PACKAGE_OUT_DIR?.trim() || defaultOutDir
  let dryRun = process.env.PROMA_OPEN_DESIGN_PACKAGE_DRY_RUN === '1'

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
    if (arg === '--help' || arg === '-h') {
      printHelp()
      process.exit(0)
    }
    throw new Error(`Unknown argument: ${arg}`)
  }

  return {
    openDesignRoot: path.resolve(openDesignRoot),
    outDir: path.resolve(outDir),
    dryRun,
  }
}

function printHelp(): void {
  console.log([
    'Usage: bun run scripts/package-open-design-host-app.ts [--open-design-root <path>] [--out-dir <path>] [--dry-run]',
    '',
    'Creates a source-layout OpenDesign Host App package zip and catalog JSON.',
    '--dry-run prints the runtime manifest and package input summary without writing zip/catalog files.',
    'The output is useful for installer/catalog validation, but is not standalone until dependency bundling is solved.',
  ].join('\n'))
}

function createOpenDesignPackage(options: CliOptions): PackageResult {
  assertOpenDesignRoot(options.openDesignRoot)
  assertRequiredArtifacts(options.openDesignRoot)
  const runtimeManifest = createOpenDesignRuntimeManifest(options.openDesignRoot)
  const inputStats = collectPackageInputStats(options.openDesignRoot)
  const runtimeManifestBuffer = Buffer.from(JSON.stringify(runtimeManifest, null, 2), 'utf-8')
  const modulePackageBuffer = createModulePackageManifestBuffer()

  if (options.dryRun) {
    return {
      fileCount: inputStats.fileCount + 2,
      uncompressedBytes: inputStats.uncompressedBytes + runtimeManifestBuffer.length + modulePackageBuffer.length,
      expectedRootMarkers: EXPECTED_ROOT_MARKERS,
      runtimeManifest,
    }
  }

  mkdirSync(options.outDir, { recursive: true })

  const archivePath = path.join(options.outDir, 'open-design-source-layout.zip')
  const catalogPath = path.join(options.outDir, 'host-app-catalog.open-design.json')
  const runtimeManifestPath = path.join(options.outDir, 'open-design-runtime-manifest.json')
  const zip = new AdmZip()
  let fileCount = 0

  for (const file of OPEN_DESIGN_PACKAGE_FILES) {
    if (addFileIfExists(zip, options.openDesignRoot, file)) fileCount += 1
  }
  for (const directory of OPEN_DESIGN_PACKAGE_DIRS) {
    fileCount += addDirectory(zip, options.openDesignRoot, directory)
  }

  zip.addFile('open-design/SIMULATOR_RUNTIME_MANIFEST.json', runtimeManifestBuffer)
  fileCount += 1

  zip.addFile('open-design/SIMULATOR_MODULE_PACKAGE.json', modulePackageBuffer)
  fileCount += 1

  zip.writeZip(archivePath)
  const sha256 = sha256File(archivePath)
  const sizeBytes = statSync(archivePath).size
  const catalog = {
    schemaVersion: 'host-app-module-catalog-v0',
    packages: [
      {
        id: 'open-design',
        installation: {
          source: 'downloadable',
          installHint: 'OpenDesign source-layout package generated from local build outputs. Dependencies are not bundled yet.',
          downloadUrl: pathToFileURL(archivePath).toString(),
          archiveType: 'zip',
          sha256,
          sizeBytes,
          expectedRootMarkers: EXPECTED_ROOT_MARKERS,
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
      packageManifestCount: runtimeManifest.packageManifests.length,
      workspaceDependencyCount: runtimeManifest.unresolvedDependencies.workspaceDependencies.length,
      externalDependencyCount: runtimeManifest.unresolvedDependencies.externalDependencies.length,
      knownNativeDependencyCount: runtimeManifest.unresolvedDependencies.knownNativeDependencies.length,
    },
    ...(includeRuntimeManifest ? { runtimeManifest } : {}),
  }
}

function createModulePackageManifestBuffer(): Buffer {
  return Buffer.from(JSON.stringify({
    schemaVersion: 'simulator-host-app-package-v0',
    id: 'open-design',
    mode: 'source-layout',
    dependencyMode: 'external-node-modules-required',
    createdAt: new Date().toISOString(),
    runtimeManifest: 'SIMULATOR_RUNTIME_MANIFEST.json',
    requiredArtifacts: OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS,
  }, null, 2), 'utf-8')
}

function createOpenDesignRuntimeManifest(openDesignRoot: string): OpenDesignRuntimeManifest {
  const rootPackageJson = readJsonFile(path.join(openDesignRoot, 'package.json')) as {
    engines?: { node?: unknown }
    packageManager?: unknown
    pnpm?: { onlyBuiltDependencies?: unknown }
  }
  const packageManifests = OPEN_DESIGN_RUNTIME_PACKAGE_MANIFESTS
    .map((relativePath) => readPackageJsonSummary(openDesignRoot, relativePath))
    .filter((summary): summary is PackageJsonSummary => Boolean(summary))
  const workspaceDependencies = uniqueSorted(packageManifests.flatMap((summary) => summary.workspaceDependencies))
  const externalDependencies = uniqueSorted(packageManifests.flatMap((summary) => summary.externalDependencies))
  const knownNativeDependencies = Array.isArray(rootPackageJson.pnpm?.onlyBuiltDependencies)
    ? rootPackageJson.pnpm.onlyBuiltDependencies.filter((value): value is string => typeof value === 'string').sort()
    : []

  return {
    schemaVersion: 'simulator-open-design-runtime-manifest-v0',
    id: 'open-design',
    mode: 'source-layout',
    standalone: false,
    dependencyMode: 'external-node-modules-required',
    generatedAt: new Date().toISOString(),
    runtime: {
      command: ['node', 'apps/packaged/dist/headless.mjs'],
      node: typeof rootPackageJson.engines?.node === 'string' ? rootPackageJson.engines.node : null,
      packageManager: typeof rootPackageJson.packageManager === 'string' ? rootPackageJson.packageManager : null,
    },
    requiredArtifacts: [...OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS],
    expectedRootMarkers: EXPECTED_ROOT_MARKERS,
    packageInputs: {
      files: [...OPEN_DESIGN_PACKAGE_FILES],
      directories: [...OPEN_DESIGN_PACKAGE_DIRS],
      excludedDirectoryNames: [...EXCLUDED_DIR_NAMES].sort(),
      excludedRelativePrefixes: [...EXCLUDED_RELATIVE_PREFIXES],
    },
    packageManifests,
    unresolvedDependencies: {
      externalNodeModulesRequired: true,
      reason: 'The current source-layout package does not include a resolved node_modules tree. OpenDesign packaged-headless still imports workspace packages and third-party dependencies at runtime.',
      workspaceDependencies,
      externalDependencies,
      knownNativeDependencies,
    },
  }
}

function readPackageJsonSummary(openDesignRoot: string, relativePath: string): PackageJsonSummary | null {
  const absolutePath = path.join(openDesignRoot, relativePath)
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

function collectPackageInputStats(openDesignRoot: string): { fileCount: number; uncompressedBytes: number } {
  let fileCount = 0
  let uncompressedBytes = 0

  for (const file of OPEN_DESIGN_PACKAGE_FILES) {
    const absolutePath = path.join(openDesignRoot, file)
    if (!existsSync(absolutePath)) continue
    const stats = lstatSync(absolutePath)
    if (!stats.isFile()) continue
    fileCount += 1
    uncompressedBytes += stats.size
  }
  for (const directory of OPEN_DESIGN_PACKAGE_DIRS) {
    const stats = collectDirectoryInputStats(openDesignRoot, directory)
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

function assertOpenDesignRoot(openDesignRoot: string): void {
  const packageJsonPath = path.join(openDesignRoot, 'package.json')
  if (!existsSync(packageJsonPath)) throw new Error(`OpenDesign package.json not found: ${packageJsonPath}`)
  const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as { name?: unknown }
  if (packageJson.name !== 'open-design') {
    throw new Error(`Expected OpenDesign root package name "open-design", got ${String(packageJson.name)}`)
  }
}

function assertRequiredArtifacts(openDesignRoot: string): void {
  const missing = OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS.filter((artifact) => (
    !existsSync(path.join(openDesignRoot, artifact))
  ))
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

function shouldExclude(relativePath: string, entryName: string): boolean {
  const normalized = normalizePath(relativePath)
  if (EXCLUDED_DIR_NAMES.has(entryName)) return true
  return EXCLUDED_RELATIVE_PREFIXES.some((prefix) => (
    normalized === prefix || normalized.startsWith(`${prefix}/`)
  ))
}

function toZipPath(relativePath: string): string {
  return `open-design/${normalizePath(relativePath)}`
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

function uniqueSorted(values: string[]): string[] {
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
