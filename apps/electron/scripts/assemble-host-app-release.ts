#!/usr/bin/env bun
import { createHash } from 'node:crypto'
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
} from '@proma/shared'
import { parseHostAppModuleCatalog } from '../src/main/lib/host-apps/catalog'
import {
  formatHostAppPackageSizeSummaryMarkdown,
  summarizeHostAppPackageSizeReports,
  type HostAppPackageSizeSummary,
} from './summarize-host-app-package-sizes'

interface CliOptions {
  catalogPaths: string[]
  reportPaths: string[]
  outDir: string
  baseUrl?: string
  json: boolean
}

export interface AssembleHostAppReleaseOptions {
  catalogPaths: string[]
  reportPaths?: string[]
  outDir: string
  baseUrl?: string
}

export interface HostAppReleaseAssembly {
  schemaVersion: 'host-app-release-assembly-v0'
  generatedAt: string
  outDir: string
  catalogPath: string
  catalogSha256: string
  sizeSummaryJsonPath?: string
  sizeSummaryMarkdownPath?: string
  artifacts: HostAppReleaseArtifact[]
  packageSizeSummary?: HostAppPackageSizeSummary
}

export interface HostAppReleaseArtifact {
  ownerId: HostAppId
  role: 'module-package' | 'resource-pack'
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

const DEFAULT_CATALOG_FILE = 'host-app-catalog.json'
const RELEASE_MANIFEST_FILE = 'host-app-release-manifest.json'
const SIZE_SUMMARY_JSON_FILE = 'host-app-package-size-summary.json'
const SIZE_SUMMARY_MARKDOWN_FILE = 'host-app-package-size-summary.md'

export function assembleHostAppRelease(options: AssembleHostAppReleaseOptions): HostAppReleaseAssembly {
  if (options.catalogPaths.length === 0) throw new Error('--catalog is required and can be repeated')

  const outDir = path.resolve(options.outDir)
  mkdirSync(outDir, { recursive: true })

  const artifacts: HostAppReleaseArtifact[] = []
  const packages: MutableCatalogEntry[] = []
  const seenPackageIds = new Set<HostAppId>()

  for (const catalogPath of options.catalogPaths) {
    const catalog = readCatalog(catalogPath)
    for (const entry of catalog.packages) {
      if (seenPackageIds.has(entry.id)) throw new Error(`duplicate host app package id: ${entry.id}`)
      seenPackageIds.add(entry.id)
      packages.push(rewriteCatalogEntry(entry, options, artifacts))
    }
  }

  const mergedCatalog: HostAppModuleCatalog = {
    schemaVersion: 'host-app-module-catalog-v0',
    packages,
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

  const assembly: HostAppReleaseAssembly = {
    schemaVersion: 'host-app-release-assembly-v0',
    generatedAt: new Date().toISOString(),
    outDir,
    catalogPath,
    catalogSha256,
    ...(sizeSummaryJsonPath ? { sizeSummaryJsonPath } : {}),
    ...(sizeSummaryMarkdownPath ? { sizeSummaryMarkdownPath } : {}),
    artifacts,
    ...(packageSizeSummary ? { packageSizeSummary } : {}),
  }

  writeJson(path.join(outDir, RELEASE_MANIFEST_FILE), assembly)
  return assembly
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
    url: formatReleaseUrl(options.relativePath, destinationPath, options.baseUrl),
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

function formatReleaseUrl(relativePath: string, destinationPath: string, baseUrl?: string): string {
  if (!baseUrl) return pathToFileURL(destinationPath).href
  const normalizedBaseUrl = baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  return new URL(relativePath, normalizedBaseUrl).href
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
  let outDir = ''
  let baseUrl: string | undefined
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
  return { catalogPaths, reportPaths, outDir, baseUrl, json }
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
    '  bun run scripts/assemble-host-app-release.ts --catalog <catalog.json> --out-dir <release-dir> [--catalog <catalog.json>] [--report <report.json>] [--base-url <url>] [--json]',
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
