#!/usr/bin/env bun
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type {
  HostAppId,
  HostAppInstallationManifest,
  HostAppModuleCatalog,
  HostAppModuleCatalogEntry,
  HostAppResourceDependency,
  HostAppRuntimePackCatalogEntry,
} from '@proma/shared'
import { parseHostAppModuleCatalog } from '../src/main/lib/host-apps/catalog'
import {
  formatHostAppPackageSizeSummaryMarkdown,
  summarizeHostAppPackageSizeReports,
  type HostAppPackageSizeSummary,
} from './summarize-host-app-package-sizes'
import AdmZip from 'adm-zip'

interface CliOptions {
  catalogPaths: string[]
  reportPaths: string[]
  outDir: string
  baseUrl?: string
  platformArch?: string
  sourceRoots: Partial<Record<HostAppReleaseSourceId, string>>
  buildInputs: Record<string, string>
  runtimeArtifacts: HostAppRuntimeArtifactInput[]
  json: boolean
}

export interface AssembleHostAppReleaseOptions {
  catalogPaths: string[]
  reportPaths?: string[]
  outDir: string
  baseUrl?: string
  platformArch?: string
  sourceRoots?: Partial<Record<HostAppReleaseSourceId, string>>
  buildInputs?: Record<string, string>
  runtimeArtifacts?: HostAppRuntimeArtifactInput[]
}

export interface HostAppRuntimeArtifactInput {
  ownerId: HostAppId
  dependencyId: string
  path: string
}

export interface HostAppReleaseAssembly {
  schemaVersion: 'host-app-release-assembly-v0'
  generatedAt: string
  outDir: string
  catalogPath: string
  catalogSha256: string
  platform: HostAppReleasePlatform
  provenance: HostAppReleaseProvenance
  provenancePath: string
  sizeSummaryJsonPath?: string
  sizeSummaryMarkdownPath?: string
  artifacts: HostAppReleaseArtifact[]
  packageSizeSummary?: HostAppPackageSizeSummary
}

export type HostAppReleaseSourceId = HostAppId | 'proma'

export interface HostAppReleasePlatform {
  os: NodeJS.Platform
  arch: NodeJS.Architecture
  platformArch: string
}

export interface HostAppReleaseProvenance {
  schemaVersion: 'host-app-release-provenance-v0'
  builder: {
    name: '@proma/electron'
    version?: string
    script: 'assemble-host-app-release.ts'
    sourceRoot?: string
    tools: HostAppReleaseToolVersions
    git?: HostAppReleaseGitInfo
  }
  sources: HostAppReleaseSourceProvenance[]
  buildInputs: Record<string, string>
  warnings: string[]
}

export interface HostAppReleaseToolVersions {
  bun?: string
  node?: string
}

export interface HostAppReleaseSourceProvenance {
  id: HostAppId
  catalogPath: string
  catalogSha256: string
  version?: string
  channel?: string
  dependencyMode?: string
  packageSizeReportPath?: string
  packageProvenance?: HostAppReleasePackageProvenance
  package?: HostAppReleasePackageInfo
  openscienceCli?: HostAppReleasePackageInfo
  modelsDevSnapshot?: HostAppReleaseModelsDevSnapshot
  sourceRoot?: string
  git?: HostAppReleaseGitInfo
}

export type HostAppReleasePackageProvenance = Record<string, unknown>

export interface HostAppReleasePackageInfo {
  name?: string
  version?: string
  packageManager?: string
}

export interface HostAppReleaseModelsDevSnapshot {
  risk: 'network-fetch-if-no-override'
  generatedFilePath?: string
  generatedFileSha256?: string
  pinnedGeneratedFileSha256?: string
  sourceOverrideSha256?: string
}

export interface HostAppReleaseGitInfo {
  root: string
  commit: string
  describe?: string
  dirty: boolean
  statusShort: string[]
}

export interface HostAppReleaseArtifact {
  ownerId: HostAppId
  role: 'module-package' | 'resource-pack' | 'runtime-pack'
  dependencyId?: string
  sourcePath: string
  relativePath: string
  path: string
  url: string
  sha256: string
  sizeBytes: number
}

type MutableCatalogEntry = HostAppModuleCatalogEntry & {
  installation: HostAppInstallationManifest
}

type MutableResourceDependency = HostAppResourceDependency

interface SourceCatalogEntry {
  id: HostAppId
  catalogPath: string
  installation: HostAppInstallationManifest
}

const DEFAULT_CATALOG_FILE = 'host-app-catalog.json'
const RELEASE_MANIFEST_FILE = 'host-app-release-manifest.json'
const RELEASE_PROVENANCE_FILE = 'host-app-release-provenance.json'
const SIZE_SUMMARY_JSON_FILE = 'host-app-package-size-summary.json'
const SIZE_SUMMARY_MARKDOWN_FILE = 'host-app-package-size-summary.md'
const electronDir = path.resolve(import.meta.dir, '..')
const repoRoot = path.resolve(electronDir, '../..')
const electronPackageJsonPath = path.join(electronDir, 'package.json')

export function assembleHostAppRelease(options: AssembleHostAppReleaseOptions): HostAppReleaseAssembly {
  if (options.catalogPaths.length === 0) throw new Error('--catalog is required and can be repeated')

  const outDir = path.resolve(options.outDir)
  mkdirSync(outDir, { recursive: true })

  const artifacts: HostAppReleaseArtifact[] = []
  const runtimePacks: HostAppRuntimePackCatalogEntry[] = []
  const packages: MutableCatalogEntry[] = []
  const sourceEntries: SourceCatalogEntry[] = []
  const seenPackageIds = new Set<HostAppId>()

  for (const catalogPath of options.catalogPaths) {
    const resolvedCatalogPath = path.resolve(catalogPath)
    const catalog = readCatalog(catalogPath)
    for (const entry of catalog.packages) {
      if (seenPackageIds.has(entry.id)) throw new Error(`duplicate host app package id: ${entry.id}`)
      seenPackageIds.add(entry.id)
      sourceEntries.push({
        id: entry.id,
        catalogPath: resolvedCatalogPath,
        installation: entry.installation as HostAppInstallationManifest,
      })
      packages.push(rewriteCatalogEntry(entry, options, artifacts))
    }
  }

  for (const runtimeArtifact of options.runtimeArtifacts ?? []) {
    const artifact = copyAndDescribeArtifact({
      ownerId: runtimeArtifact.ownerId,
      role: 'runtime-pack',
      dependencyId: runtimeArtifact.dependencyId,
      sourceUrl: runtimeArtifact.path,
      relativePath: posixJoin(
        'artifacts',
        runtimeArtifact.ownerId,
        'runtime-packs',
        runtimeArtifact.dependencyId,
        `${sanitizePathSegment(runtimeArtifact.ownerId)}-${inferArtifactFileName(runtimeArtifact.path, `${runtimeArtifact.dependencyId}.zip`)}`,
      ),
      outDir: options.outDir,
      baseUrl: options.baseUrl,
    })
    artifacts.push(artifact)
    runtimePacks.push(readRuntimePackCatalogEntry(runtimeArtifact, artifact, options.platformArch))
  }

  const mergedCatalog: HostAppModuleCatalog = {
    schemaVersion: 'host-app-module-catalog-v0',
    packages,
    ...(runtimePacks.length > 0 ? { runtimePacks } : {}),
  }
  const catalogPath = path.join(outDir, DEFAULT_CATALOG_FILE)
  writeJson(catalogPath, mergedCatalog)
  const catalogSha256 = sha256File(catalogPath)

  let packageSizeSummary: HostAppPackageSizeSummary | undefined
  let sizeSummaryJsonPath: string | undefined
  let sizeSummaryMarkdownPath: string | undefined
  if (options.reportPaths && options.reportPaths.length > 0) {
    packageSizeSummary = summarizeHostAppPackageSizeReports(options.reportPaths)
    sizeSummaryJsonPath = path.join(outDir, SIZE_SUMMARY_JSON_FILE)
    sizeSummaryMarkdownPath = path.join(outDir, SIZE_SUMMARY_MARKDOWN_FILE)
    writeJson(sizeSummaryJsonPath, packageSizeSummary)
    writeFileSync(sizeSummaryMarkdownPath, formatHostAppPackageSizeSummaryMarkdown(packageSizeSummary), 'utf-8')
  }

  const platform = createReleasePlatform(options.platformArch)
  const provenance = createReleaseProvenance({
    sourceEntries,
    packageSizeSummary,
    reportPaths: options.reportPaths ?? [],
    sourceRoots: options.sourceRoots ?? {},
    buildInputs: options.buildInputs ?? {},
  })
  const provenancePath = path.join(outDir, RELEASE_PROVENANCE_FILE)
  writeJson(provenancePath, provenance)
  const assembly: HostAppReleaseAssembly = {
    schemaVersion: 'host-app-release-assembly-v0',
    generatedAt: new Date().toISOString(),
    outDir,
    catalogPath,
    catalogSha256,
    platform,
    provenance,
    provenancePath,
    ...(sizeSummaryJsonPath ? { sizeSummaryJsonPath } : {}),
    ...(sizeSummaryMarkdownPath ? { sizeSummaryMarkdownPath } : {}),
    artifacts,
    ...(packageSizeSummary ? { packageSizeSummary } : {}),
  }

  writeJson(path.join(outDir, RELEASE_MANIFEST_FILE), assembly)
  return assembly
}

function readRuntimePackCatalogEntry(
  input: HostAppRuntimeArtifactInput,
  artifact: HostAppReleaseArtifact,
  expectedPlatformArch?: string,
): HostAppRuntimePackCatalogEntry {
  const zip = new AdmZip(input.path)
  const manifestEntry = zip.getEntries().find((entry) =>
    !entry.isDirectory && entry.entryName.endsWith('/RUNTIME_PACK_MANIFEST.json'),
  )
  if (!manifestEntry) throw new Error(`runtime pack manifest is missing: ${input.path}`)
  const manifest = JSON.parse(manifestEntry.getData().toString('utf-8')) as Record<string, unknown>
  const id = requiredRuntimeManifestString(manifest, 'id', input.path)
  const version = requiredRuntimeManifestString(manifest, 'version', input.path)
  const platformArch = requiredRuntimeManifestString(manifest, 'platformArch', input.path)
  const resourceDirectoryName = requiredRuntimeManifestString(manifest, 'runtimeDirectoryName', input.path)
  if (id !== input.dependencyId) {
    throw new Error(`runtime pack id mismatch: expected ${input.dependencyId}, got ${id}`)
  }
  if (expectedPlatformArch && platformArch !== expectedPlatformArch) {
    throw new Error(`runtime pack platform mismatch: expected ${expectedPlatformArch}, got ${platformArch}`)
  }
  return {
    id,
    version,
    resourceDirectoryName,
    manifestFileName: 'RUNTIME_PACK_MANIFEST.json',
    artifacts: {
      [platformArch]: {
        downloadUrl: artifact.url,
        archiveType: 'zip',
        sha256: artifact.sha256,
        sizeBytes: artifact.sizeBytes,
      },
    },
  }
}

function requiredRuntimeManifestString(
  manifest: Record<string, unknown>,
  field: string,
  archivePath: string,
): string {
  const value = manifest[field]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`runtime pack manifest ${field} is invalid: ${archivePath}`)
  }
  return value
}

function createReleasePlatform(platformArch = `${process.platform}-${process.arch}`): HostAppReleasePlatform {
  return {
    os: process.platform,
    arch: process.arch,
    platformArch,
  }
}

function createReleaseProvenance(options: {
  sourceEntries: SourceCatalogEntry[]
  packageSizeSummary?: HostAppPackageSizeSummary
  reportPaths: string[]
  sourceRoots: Partial<Record<HostAppReleaseSourceId, string>>
  buildInputs: Record<string, string>
}): HostAppReleaseProvenance {
  const sourceRoots = normalizeSourceRoots(options.sourceRoots)
  const reportsById = new Map(options.packageSizeSummary?.reports.map((report, index) => [
    report.id,
    {
      report,
      path: options.reportPaths[index] ? path.resolve(options.reportPaths[index]) : undefined,
    },
  ]))
  const warnings: string[] = []
  const sources = options.sourceEntries.map((entry) => {
    const sourceRoot = sourceRoots[entry.id]
    if (!sourceRoot) warnings.push(`${entry.id} sourceRoot not provided; git provenance omitted`)
    const reportInfo = reportsById.get(entry.id)
    const packageProvenance = readPackageProvenanceFromArchive(entry, warnings)
    return {
      id: entry.id,
      catalogPath: entry.catalogPath,
      catalogSha256: sha256File(entry.catalogPath),
      ...(entry.installation.version ? { version: entry.installation.version } : {}),
      ...(entry.installation.channel ? { channel: entry.installation.channel } : {}),
      ...(reportInfo?.report.dependencyMode ? { dependencyMode: reportInfo.report.dependencyMode } : {}),
      ...(reportInfo?.path ? { packageSizeReportPath: reportInfo.path } : {}),
      ...(packageProvenance ? { packageProvenance } : {}),
      ...readSourcePackageProvenance(entry.id, sourceRoot, options.buildInputs),
      ...(sourceRoot ? { sourceRoot } : {}),
      ...(sourceRoot ? optionalGitInfo(sourceRoot) : {}),
    }
  })

  if (sources.some((source) => source.id === 'openscience') && !hasPinnedOpenScienceModelsInput(options.buildInputs)) {
    warnings.push('OpenScience models snapshot build input not provided; compiled release may depend on an unpinned models.dev snapshot')
  }

  const promaRoot = sourceRoots.proma ?? repoRoot
  return {
    schemaVersion: 'host-app-release-provenance-v0',
    builder: {
      name: '@proma/electron',
      version: readPackageVersion(electronPackageJsonPath),
      script: 'assemble-host-app-release.ts',
      sourceRoot: promaRoot,
      tools: readToolVersions(),
      ...optionalGitInfo(promaRoot),
    },
    sources,
    buildInputs: sortRecord(options.buildInputs),
    warnings,
  }
}

function normalizeSourceRoots(
  value: Partial<Record<HostAppReleaseSourceId, string>>,
): Partial<Record<HostAppReleaseSourceId, string>> {
  const result: Partial<Record<HostAppReleaseSourceId, string>> = {}
  for (const [key, sourceRoot] of Object.entries(value)) {
    if (!isHostAppReleaseSourceId(key) || !sourceRoot) continue
    result[key] = path.resolve(sourceRoot)
  }
  return result
}

function optionalGitInfo(sourceRoot: string): { git?: HostAppReleaseGitInfo } {
  const git = readGitInfo(sourceRoot)
  return git ? { git } : {}
}

function readGitInfo(sourceRoot: string): HostAppReleaseGitInfo | null {
  if (!existsSync(sourceRoot)) return null
  try {
    const root = execGit(sourceRoot, ['rev-parse', '--show-toplevel'])
    const commit = execGit(sourceRoot, ['rev-parse', 'HEAD'])
    const describe = tryExecGit(sourceRoot, ['describe', '--tags', '--always', '--dirty'])
    const statusShort = execGit(sourceRoot, ['status', '--short'])
      .split('\n')
      .map((line) => line.trimEnd())
      .filter(Boolean)
    return {
      root,
      commit,
      ...(describe ? { describe } : {}),
      dirty: statusShort.length > 0,
      statusShort,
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

function readToolVersions(): HostAppReleaseToolVersions {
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

function readSourcePackageProvenance(
  id: HostAppId,
  sourceRoot: string | undefined,
  buildInputs: Record<string, string>,
): Partial<HostAppReleaseSourceProvenance> {
  if (!sourceRoot) return {}
  const packageInfo = readPackageInfo(path.join(sourceRoot, 'package.json'))
  if (id !== 'openscience') return packageInfo ? { package: packageInfo } : {}

  const openscienceCli = readPackageInfo(path.join(sourceRoot, 'backend', 'cli', 'package.json'))
  return {
    ...(packageInfo ? { package: packageInfo } : {}),
    ...(openscienceCli ? { openscienceCli } : {}),
    modelsDevSnapshot: readOpenScienceModelsDevSnapshot(sourceRoot, buildInputs),
  }
}

function readPackageInfo(packageJsonPath: string): HostAppReleasePackageInfo | undefined {
  try {
    const value = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as {
      name?: unknown
      version?: unknown
      packageManager?: unknown
    }
    const info: HostAppReleasePackageInfo = {
      ...(typeof value.name === 'string' ? { name: value.name } : {}),
      ...(typeof value.version === 'string' ? { version: value.version } : {}),
      ...(typeof value.packageManager === 'string' ? { packageManager: value.packageManager } : {}),
    }
    return Object.keys(info).length > 0 ? info : undefined
  } catch {
    return undefined
  }
}

function readOpenScienceModelsDevSnapshot(
  sourceRoot: string,
  buildInputs: Record<string, string>,
): HostAppReleaseModelsDevSnapshot {
  const generatedFilePath = path.join(sourceRoot, 'backend', 'cli', 'src', 'provider', 'models-snapshot.ts')
  return {
    risk: 'network-fetch-if-no-override',
    ...(existsSync(generatedFilePath)
      ? {
          generatedFilePath,
          generatedFileSha256: sha256File(generatedFilePath),
        }
      : {}),
    ...(buildInputs['openscience.modelsSnapshotSha256']
      ? { pinnedGeneratedFileSha256: buildInputs['openscience.modelsSnapshotSha256'] }
      : {}),
    ...(buildInputs['openscience.modelsDevApiSha256']
      ? { sourceOverrideSha256: buildInputs['openscience.modelsDevApiSha256'] }
      : {}),
  }
}

function hasPinnedOpenScienceModelsInput(buildInputs: Record<string, string>): boolean {
  return Boolean(buildInputs['openscience.modelsDevApiSha256'] || buildInputs['openscience.modelsSnapshotSha256'])
}

function readPackageProvenanceFromArchive(
  entry: SourceCatalogEntry,
  warnings: string[],
): HostAppReleasePackageProvenance | undefined {
  const downloadUrl = entry.installation.downloadUrl
  if (!downloadUrl) {
    warnings.push(`${entry.id} package downloadUrl not provided; package provenance omitted`)
    return undefined
  }

  const manifestPath = entry.installation.packageManifestPath
  if (!manifestPath) {
    warnings.push(`${entry.id} packageManifestPath not provided; package provenance omitted`)
    return undefined
  }

  const normalizedManifestPath = normalizeZipRelativePath(manifestPath)
  if (!normalizedManifestPath) {
    warnings.push(`${entry.id} packageManifestPath is invalid; package provenance omitted`)
    return undefined
  }

  try {
    const archivePath = resolveLocalArtifactPath(downloadUrl)
    const zip = new AdmZip(archivePath)
    const candidates = [
      path.posix.join(sanitizePathSegment(entry.id), normalizedManifestPath),
      normalizedManifestPath,
    ]
    const manifestEntry = candidates
      .map((candidate) => zip.getEntry(candidate))
      .find((candidate) => candidate != null)
    if (!manifestEntry) {
      warnings.push(`${entry.id} package manifest not found in archive; package provenance omitted`)
      return undefined
    }

    const manifest = JSON.parse(manifestEntry.getData().toString('utf-8')) as { provenance?: unknown }
    if (!isPlainRecord(manifest.provenance)) {
      warnings.push(`${entry.id} package manifest has no provenance; package provenance omitted`)
      return undefined
    }
    return manifest.provenance
  } catch (error) {
    warnings.push(`${entry.id} package provenance unavailable: ${stringifyError(error)}`)
    return undefined
  }
}

function normalizeZipRelativePath(value: string): string | null {
  const parts = value.replace(/\\/g, '/').split('/').filter(Boolean)
  if (parts.length === 0) return null
  if (parts.some((part) => part === '.' || part === '..')) return null
  return parts.join('/')
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readPackageVersion(packageJsonPath: string): string | undefined {
  try {
    const value = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as { version?: unknown }
    return typeof value.version === 'string' ? value.version : undefined
  } catch {
    return undefined
  }
}

function readCatalog(catalogPath: string): HostAppModuleCatalog {
  const resolvedPath = path.resolve(catalogPath)
  if (!existsSync(resolvedPath)) throw new Error(`catalog not found: ${resolvedPath}`)
  if (!statSync(resolvedPath).isFile()) throw new Error(`catalog is not a file: ${resolvedPath}`)

  let value: unknown
  try {
    value = JSON.parse(readFileSync(resolvedPath, 'utf-8'))
  } catch (error) {
    throw new Error(`failed to parse catalog JSON: ${resolvedPath}: ${stringifyError(error)}`)
  }
  return parseHostAppModuleCatalog(value)
}

function rewriteCatalogEntry(
  entry: HostAppModuleCatalogEntry,
  options: AssembleHostAppReleaseOptions,
  artifacts: HostAppReleaseArtifact[],
): MutableCatalogEntry {
  const installation = { ...entry.installation } as HostAppInstallationManifest
  const packageArtifact = copyAndDescribeArtifact({
    ownerId: entry.id,
    role: 'module-package',
    sourceUrl: installation.downloadUrl,
    expectedSha256: installation.sha256,
    expectedSizeBytes: installation.sizeBytes,
    relativePath: posixJoin('artifacts', entry.id, 'packages', inferArtifactFileName(installation.downloadUrl, `${entry.id}.zip`)),
    outDir: options.outDir,
    baseUrl: options.baseUrl,
  })

  installation.downloadUrl = packageArtifact.url
  installation.sha256 = packageArtifact.sha256
  installation.sizeBytes = packageArtifact.sizeBytes
  artifacts.push(packageArtifact)

  if (installation.fallbackUrl) {
    const fallbackArtifact = copyAndDescribeArtifact({
      ownerId: entry.id,
      role: 'module-package',
      sourceUrl: installation.fallbackUrl,
      expectedSha256: undefined,
      expectedSizeBytes: undefined,
      relativePath: posixJoin('artifacts', entry.id, 'fallbacks', inferArtifactFileName(installation.fallbackUrl, `${entry.id}.fallback.zip`)),
      outDir: options.outDir,
      baseUrl: options.baseUrl,
    })
    installation.fallbackUrl = fallbackArtifact.url
    artifacts.push(fallbackArtifact)
  }

  installation.resourceDependencies = installation.resourceDependencies?.map((dependency) =>
    rewriteResourceDependency(entry.id, dependency, options, artifacts),
  )

  return {
    id: entry.id,
    installation,
  }
}

function rewriteResourceDependency(
  ownerId: HostAppId,
  dependency: HostAppResourceDependency,
  options: AssembleHostAppReleaseOptions,
  artifacts: HostAppReleaseArtifact[],
): MutableResourceDependency {
  const rewritten = { ...dependency }
  if (rewritten.delivery !== 'resource-pack') return rewritten

  const resourceArtifact = copyAndDescribeArtifact({
    ownerId,
    role: 'resource-pack',
    dependencyId: rewritten.id,
    sourceUrl: rewritten.downloadUrl,
    expectedSha256: rewritten.sha256,
    expectedSizeBytes: rewritten.sizeBytes,
    relativePath: posixJoin(
      'artifacts',
      ownerId,
      'resource-packs',
      sanitizePathSegment(rewritten.id),
      inferArtifactFileName(rewritten.downloadUrl, `${rewritten.id}.zip`),
    ),
    outDir: options.outDir,
    baseUrl: options.baseUrl,
  })

  rewritten.downloadUrl = resourceArtifact.url
  rewritten.sha256 = resourceArtifact.sha256
  rewritten.sizeBytes = resourceArtifact.sizeBytes
  artifacts.push(resourceArtifact)

  if (rewritten.fallbackUrl) {
    const fallbackArtifact = copyAndDescribeArtifact({
      ownerId,
      role: 'resource-pack',
      dependencyId: rewritten.id,
      sourceUrl: rewritten.fallbackUrl,
      expectedSha256: undefined,
      expectedSizeBytes: undefined,
      relativePath: posixJoin(
        'artifacts',
        ownerId,
        'resource-packs',
        sanitizePathSegment(rewritten.id),
        'fallbacks',
        inferArtifactFileName(rewritten.fallbackUrl, `${rewritten.id}.fallback.zip`),
      ),
      outDir: options.outDir,
      baseUrl: options.baseUrl,
    })
    rewritten.fallbackUrl = fallbackArtifact.url
    artifacts.push(fallbackArtifact)
  }

  return rewritten
}

function copyAndDescribeArtifact(options: {
  ownerId: HostAppId
  role: HostAppReleaseArtifact['role']
  dependencyId?: string
  sourceUrl?: string
  expectedSha256?: string
  expectedSizeBytes?: number
  relativePath: string
  outDir: string
  baseUrl?: string
}): HostAppReleaseArtifact {
  if (!options.sourceUrl) {
    const dependencySuffix = options.dependencyId ? ` ${options.dependencyId}` : ''
    throw new Error(`${options.ownerId}${dependencySuffix} ${options.role} missing downloadUrl`)
  }

  const sourcePath = resolveLocalArtifactPath(options.sourceUrl)
  if (!existsSync(sourcePath)) throw new Error(`artifact not found: ${sourcePath}`)
  if (!statSync(sourcePath).isFile()) throw new Error(`artifact is not a file: ${sourcePath}`)

  const sha256 = sha256File(sourcePath)
  assertExpectedSha256(sha256, options.expectedSha256, sourcePath)

  const sizeBytes = statSync(sourcePath).size
  if (options.expectedSizeBytes != null && options.expectedSizeBytes !== sizeBytes) {
    throw new Error(`artifact size mismatch for ${sourcePath}: expected ${options.expectedSizeBytes}, actual ${sizeBytes}`)
  }

  const destinationPath = path.join(path.resolve(options.outDir), ...options.relativePath.split('/'))
  mkdirSync(path.dirname(destinationPath), { recursive: true })
  copyFileSync(sourcePath, destinationPath)

  return {
    ownerId: options.ownerId,
    role: options.role,
    ...(options.dependencyId ? { dependencyId: options.dependencyId } : {}),
    sourcePath,
    relativePath: options.relativePath,
    path: destinationPath,
    url: formatReleaseUrl(destinationPath, options.baseUrl),
    sha256,
    sizeBytes,
  }
}

function resolveLocalArtifactPath(sourceUrl: string): string {
  try {
    const parsed = new URL(sourceUrl)
    if (parsed.protocol !== 'file:') throw new Error(`unsupported artifact URL protocol: ${parsed.protocol}`)
    return fileURLToPath(parsed)
  } catch (error) {
    if (sourceUrl.includes('://')) throw error
    return path.resolve(sourceUrl)
  }
}

function formatReleaseUrl(destinationPath: string, baseUrl?: string): string {
  if (!baseUrl) return pathToFileURL(destinationPath).href
  const normalizedBaseUrl = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  return new URL(encodeURIComponent(path.basename(destinationPath)), normalizedBaseUrl).href
}

function inferArtifactFileName(sourceUrl: string | undefined, fallback: string): string {
  if (!sourceUrl) return fallback
  try {
    const parsed = new URL(sourceUrl)
    const basename = path.basename(parsed.protocol === 'file:' ? fileURLToPath(parsed) : parsed.pathname)
    return sanitizePathSegment(basename || fallback)
  } catch {
    return sanitizePathSegment(path.basename(sourceUrl) || fallback)
  }
}

function assertExpectedSha256(actualSha256: string, expectedSha256: string | undefined, sourcePath: string): void {
  const expected = expectedSha256?.replace(/^sha256:/, '').toLowerCase()
  if (!expected) return
  if (expected !== actualSha256.toLowerCase()) {
    throw new Error(`artifact sha256 mismatch for ${sourcePath}: expected ${expected}, actual ${actualSha256}`)
  }
}

function sanitizePathSegment(value: string): string {
  const sanitized = value.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+|-+$/g, '')
  if (!sanitized || sanitized === '.' || sanitized === '..') return 'artifact.zip'
  return sanitized
}

function posixJoin(...parts: string[]): string {
  return path.posix.join(...parts.map((part) => sanitizePathSegment(part)))
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8')
}

function parseArgs(args: string[]): CliOptions {
  const catalogPaths: string[] = []
  const reportPaths: string[] = []
  const sourceRoots: Partial<Record<HostAppReleaseSourceId, string>> = {}
  const buildInputs: Record<string, string> = {}
  const runtimeArtifacts: HostAppRuntimeArtifactInput[] = []
  let outDir = ''
  let baseUrl: string | undefined
  let platformArch: string | undefined
  let json = false

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--catalog') {
      catalogPaths.push(readArgValue(args, index, '--catalog'))
      index += 1
      continue
    }
    if (arg?.startsWith('--catalog=')) {
      catalogPaths.push(readEqualsArgValue(arg, '--catalog='))
      continue
    }
    if (arg === '--report') {
      reportPaths.push(readArgValue(args, index, '--report'))
      index += 1
      continue
    }
    if (arg?.startsWith('--report=')) {
      reportPaths.push(readEqualsArgValue(arg, '--report='))
      continue
    }
    if (arg === '--out-dir') {
      outDir = readArgValue(args, index, '--out-dir')
      index += 1
      continue
    }
    if (arg?.startsWith('--out-dir=')) {
      outDir = readEqualsArgValue(arg, '--out-dir=')
      continue
    }
    if (arg === '--base-url') {
      baseUrl = readArgValue(args, index, '--base-url')
      index += 1
      continue
    }
    if (arg?.startsWith('--base-url=')) {
      baseUrl = readEqualsArgValue(arg, '--base-url=')
      continue
    }
    if (arg === '--platform-arch') {
      platformArch = readArgValue(args, index, '--platform-arch')
      index += 1
      continue
    }
    if (arg?.startsWith('--platform-arch=')) {
      platformArch = readEqualsArgValue(arg, '--platform-arch=')
      continue
    }
    if (arg === '--source-root') {
      assignSourceRoot(sourceRoots, readArgValue(args, index, '--source-root'))
      index += 1
      continue
    }
    if (arg?.startsWith('--source-root=')) {
      assignSourceRoot(sourceRoots, readEqualsArgValue(arg, '--source-root='))
      continue
    }
    if (arg === '--build-input') {
      assignBuildInput(buildInputs, readArgValue(args, index, '--build-input'))
      index += 1
      continue
    }
    if (arg?.startsWith('--build-input=')) {
      assignBuildInput(buildInputs, readEqualsArgValue(arg, '--build-input='))
      continue
    }
    if (arg === '--build-input-file') {
      assignBuildInputFile(buildInputs, readArgValue(args, index, '--build-input-file'))
      index += 1
      continue
    }
    if (arg === '--runtime-artifact') {
      runtimeArtifacts.push(parseRuntimeArtifact(readArgValue(args, index, '--runtime-artifact')))
      index += 1
      continue
    }
    if (arg?.startsWith('--runtime-artifact=')) {
      runtimeArtifacts.push(parseRuntimeArtifact(readEqualsArgValue(arg, '--runtime-artifact=')))
      continue
    }
    if (arg?.startsWith('--build-input-file=')) {
      assignBuildInputFile(buildInputs, readEqualsArgValue(arg, '--build-input-file='))
      continue
    }
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      printHelpAndExit()
    }
    throw new Error(`unknown argument: ${String(arg)}`)
  }

  if (catalogPaths.length === 0) throw new Error('--catalog is required and can be repeated')
  if (!outDir) throw new Error('--out-dir is required')
  return { catalogPaths, reportPaths, outDir, baseUrl, platformArch, sourceRoots, buildInputs, runtimeArtifacts, json }
}

function parseRuntimeArtifact(value: string): HostAppRuntimeArtifactInput {
  const [identity, artifactPath] = splitKeyValue(value, '--runtime-artifact')
  const separator = identity.indexOf(':')
  if (separator <= 0 || separator === identity.length - 1) {
    throw new Error('--runtime-artifact expects <ownerId>:<dependencyId>=<path>')
  }
  const ownerId = identity.slice(0, separator)
  const dependencyId = identity.slice(separator + 1)
  if (!isHostAppReleaseSourceId(ownerId) || ownerId === 'proma') {
    throw new Error(`unsupported --runtime-artifact owner: ${ownerId}`)
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(dependencyId)) {
    throw new Error(`invalid --runtime-artifact dependency id: ${dependencyId}`)
  }
  return { ownerId, dependencyId, path: artifactPath }
}

function assignSourceRoot(
  sourceRoots: Partial<Record<HostAppReleaseSourceId, string>>,
  value: string,
): void {
  const [id, sourceRoot] = splitKeyValue(value, '--source-root')
  if (!isHostAppReleaseSourceId(id)) {
    throw new Error(`unsupported --source-root id: ${id}`)
  }
  sourceRoots[id] = sourceRoot
}

function assignBuildInput(buildInputs: Record<string, string>, value: string): void {
  const [key, inputValue] = splitKeyValue(value, '--build-input')
  assertBuildInputKey(key, '--build-input')
  buildInputs[key] = inputValue
}

function assignBuildInputFile(buildInputs: Record<string, string>, value: string): void {
  const [key, inputPath] = splitKeyValue(value, '--build-input-file')
  assertBuildInputKey(key, '--build-input-file')
  const filePath = path.resolve(inputPath)
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    throw new Error(`--build-input-file path is not a file: ${inputPath}`)
  }
  buildInputs[key] = sha256File(filePath)
}

function assertBuildInputKey(key: string, flag: string): void {
  if (!/^[a-zA-Z0-9._:-]+$/.test(key)) throw new Error(`invalid ${flag} key: ${key}`)
}

function splitKeyValue(value: string, flag: string): [string, string] {
  const separatorIndex = value.indexOf('=')
  if (separatorIndex <= 0 || separatorIndex === value.length - 1) {
    throw new Error(`${flag} expects <key>=<value>`)
  }
  return [value.slice(0, separatorIndex), value.slice(separatorIndex + 1)]
}

function isHostAppReleaseSourceId(value: string): value is HostAppReleaseSourceId {
  return value === 'proma' || value === 'open-design' || value === 'openscience'
}

function sortRecord(record: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(record).sort(([left], [right]) => left.localeCompare(right)))
}

function readArgValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`missing value for ${flag}`)
  return value
}

function readEqualsArgValue(arg: string, prefix: string): string {
  const value = arg.slice(prefix.length)
  if (!value) throw new Error(`missing value for ${prefix.slice(0, -1)}`)
  return value
}

function printHelpAndExit(): never {
  console.log([
    'Assembles module package catalogs into one release directory.',
    '',
    'Usage:',
    '  bun run scripts/assemble-host-app-release.ts --catalog <catalog.json> --out-dir <release-dir> [--catalog <catalog.json>] [--report <report.json>] [--runtime-artifact <ownerId:dependencyId=path>] [--base-url <url>] [--platform-arch <platform-arch>] [--source-root <id=path>] [--build-input <key=value>] [--build-input-file <key=path>] [--json]',
  ].join('\n'))
  process.exit(0)
}

function stringifyError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

if (import.meta.main) {
  try {
    const options = parseArgs(process.argv.slice(2))
    const assembly = assembleHostAppRelease(options)
    if (options.json) {
      console.log(JSON.stringify(assembly, null, 2))
    } else {
      console.log([
        `catalog: ${assembly.catalogPath}`,
        `catalogSha256: ${assembly.catalogSha256}`,
        `artifacts: ${assembly.artifacts.length}`,
        ...(assembly.sizeSummaryJsonPath ? [`sizeSummary: ${assembly.sizeSummaryJsonPath}`] : []),
      ].join('\n'))
    }
  } catch (error) {
    console.error(stringifyError(error))
    process.exit(1)
  }
}
