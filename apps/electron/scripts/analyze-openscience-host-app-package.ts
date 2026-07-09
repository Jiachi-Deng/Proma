#!/usr/bin/env bun
import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import AdmZip from 'adm-zip'

interface CliOptions {
  sourceZipPath: string
  resourceZipPaths: string[]
  top: number
  json: boolean
}

interface OpenSciencePackageAnalysis {
  schemaVersion: 'openscience-host-app-package-analysis-v0'
  source: ArchiveAnalysis
  resourcePacks: ArchiveAnalysis[]
  totals: TotalSummary
  largestTopLevelEntries: ArchiveScopedTopLevelSummary[]
  largestBunPackages: ArchiveScopedBunPackageSummary[]
}

interface TotalSummary {
  archiveCount: number
  archiveSizeBytes: number
  fileCount: number
  uncompressedBytes: number
}

interface ArchiveAnalysis {
  role: ArchiveRole
  archivePath: string
  archiveSizeBytes: number
  root: string | null
  entryCount: number
  fileCount: number
  uncompressedBytes: number
  topLevelEntries: TopLevelSummary[]
  bunPackages: BunPackageSummary[]
  categorySummary: CategorySummary[]
  largestFiles: FileSummary[]
}

interface TopLevelSummary {
  name: string
  fileCount: number
  uncompressedBytes: number
  categorySummary: CategorySummary[]
  largestFiles: FileSummary[]
}

interface BunPackageSummary {
  name: string
  version: string | null
  bunKey: string
  packageRoot: string
  fileCount: number
  uncompressedBytes: number
  categorySummary: CategorySummary[]
  largestFiles: FileSummary[]
}

interface ArchiveScopedTopLevelSummary extends TopLevelSummary {
  archiveRole: ArchiveRole
  archivePath: string
  root: string | null
}

interface ArchiveScopedBunPackageSummary extends BunPackageSummary {
  archiveRole: ArchiveRole
  archivePath: string
  root: string | null
}

interface FileSummary {
  path: string
  bytes: number
  category: FileCategory
}

interface CategorySummary {
  category: FileCategory
  fileCount: number
  uncompressedBytes: number
}

interface ParsedBunPackagePath {
  name: string
  bunKey: string
  packageRoot: string
}

interface EntryAccumulator {
  fileCount: number
  uncompressedBytes: number
  categories: Map<FileCategory, CategoryAccumulator>
  largestFiles: FileSummary[]
}

interface BunPackageAccumulator extends EntryAccumulator {
  name: string
  version: string | null
  bunKey: string
  packageRoot: string
}

interface CategoryAccumulator {
  fileCount: number
  uncompressedBytes: number
}

type ArchiveRole = 'source-layout' | 'resource-pack'
type FileCategory = 'source' | 'docs' | 'maps' | 'types' | 'metadata' | 'assets' | 'binary' | 'other'

const DEFAULT_TOP = 20
const LARGEST_FILES_PER_GROUP = 5
const FOCUS_CATEGORIES: FileCategory[] = ['source', 'docs', 'maps', 'types']

function main(): void {
  const options = parseArgs(process.argv.slice(2))
  const analysis = analyzeOpenScienceHostAppPackage({
    sourceZipPath: options.sourceZipPath,
    resourceZipPaths: options.resourceZipPaths,
  })
  const output = limitAnalysis(analysis, options.top)

  if (options.json) {
    console.log(JSON.stringify(output, null, 2))
    return
  }

  console.log(formatTextReport(output, options.top))
}

export function analyzeOpenScienceHostAppPackage(options: {
  sourceZipPath: string
  resourceZipPaths?: readonly string[]
}): OpenSciencePackageAnalysis {
  const source = analyzeArchive(options.sourceZipPath, 'source-layout')
  const resourcePacks = (options.resourceZipPaths ?? []).map((zipPath) => analyzeArchive(zipPath, 'resource-pack'))
  const archives = [source, ...resourcePacks]
  const largestTopLevelEntries = archives
    .flatMap((archive) => archive.topLevelEntries.map((entry): ArchiveScopedTopLevelSummary => ({
      ...entry,
      archiveRole: archive.role,
      archivePath: archive.archivePath,
      root: archive.root,
    })))
    .sort(compareByBytesThenName)
  const largestBunPackages = archives
    .flatMap((archive) => archive.bunPackages.map((packageSummary): ArchiveScopedBunPackageSummary => ({
      ...packageSummary,
      archiveRole: archive.role,
      archivePath: archive.archivePath,
      root: archive.root,
    })))
    .sort(compareByBytesThenPackageName)

  return {
    schemaVersion: 'openscience-host-app-package-analysis-v0',
    source,
    resourcePacks,
    totals: {
      archiveCount: archives.length,
      archiveSizeBytes: archives.reduce((total, archive) => total + archive.archiveSizeBytes, 0),
      fileCount: archives.reduce((total, archive) => total + archive.fileCount, 0),
      uncompressedBytes: archives.reduce((total, archive) => total + archive.uncompressedBytes, 0),
    },
    largestTopLevelEntries,
    largestBunPackages,
  }
}

function analyzeArchive(zipPath: string, role: ArchiveRole): ArchiveAnalysis {
  const archivePath = path.resolve(zipPath)
  if (!existsSync(archivePath)) throw new Error(`OpenScience package zip does not exist: ${archivePath}`)
  if (!statSync(archivePath).isFile()) throw new Error(`OpenScience package path is not a file: ${archivePath}`)

  const zip = new AdmZip(archivePath)
  const allEntries = zip.getEntries()
  const fileEntries = allEntries.filter((entry) => !entry.isDirectory)
  const entryNames = fileEntries.map((entry) => normalizePath(entry.entryName))
  const root = detectArchiveRoot(entryNames)
  const topLevelEntries = new Map<string, EntryAccumulator>()
  const bunPackages = new Map<string, BunPackageAccumulator>()
  const categories = new Map<FileCategory, CategoryAccumulator>()
  const largestFiles: FileSummary[] = []
  let uncompressedBytes = 0

  for (const entry of fileEntries) {
    const entryName = normalizePath(entry.entryName)
    const bytes = entry.header.size
    const category = classifyFile(entryName)
    const fileSummary = { path: entryName, bytes, category }
    uncompressedBytes += bytes
    addCategory(categories, category, bytes)
    pushLargestFile(largestFiles, fileSummary)

    const topLevelName = getTopLevelName(entryName, root)
    const topLevelAccumulator = topLevelEntries.get(topLevelName) ?? createEntryAccumulator()
    addFileToEntryAccumulator(topLevelAccumulator, fileSummary)
    topLevelEntries.set(topLevelName, topLevelAccumulator)

    const parsedBunPackage = parseBunPackagePath(entryName, root)
    if (parsedBunPackage) {
      const packageAccumulator = bunPackages.get(parsedBunPackage.packageRoot) ?? {
        ...parsedBunPackage,
        version: null,
        ...createEntryAccumulator(),
      }
      addFileToEntryAccumulator(packageAccumulator, fileSummary)
      if (entryName === `${parsedBunPackage.packageRoot}/package.json`) {
        packageAccumulator.version = readPackageVersion(zip, entryName)
      }
      bunPackages.set(parsedBunPackage.packageRoot, packageAccumulator)
    }
  }

  return {
    role,
    archivePath,
    archiveSizeBytes: statSync(archivePath).size,
    root,
    entryCount: allEntries.length,
    fileCount: fileEntries.length,
    uncompressedBytes,
    topLevelEntries: [...topLevelEntries.entries()]
      .map(([name, accumulator]) => toTopLevelSummary(name, accumulator))
      .sort(compareByBytesThenName),
    bunPackages: [...bunPackages.values()]
      .map(toBunPackageSummary)
      .sort(compareByBytesThenPackageName),
    categorySummary: toCategorySummary(categories),
    largestFiles,
  }
}

function parseArgs(args: string[]): CliOptions {
  let sourceZipPath = ''
  const resourceZipPaths: string[] = []
  let top = DEFAULT_TOP
  let json = false

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--source-zip' || arg === '--zip') {
      sourceZipPath = readArgValue(args, index, arg)
      index += 1
      continue
    }
    if (arg === '--resource-zip' || arg === '--runtime-pack-zip') {
      resourceZipPaths.push(readArgValue(args, index, arg))
      index += 1
      continue
    }
    if (arg === '--top') {
      const value = Number(readArgValue(args, index, arg))
      if (!Number.isInteger(value) || value < 1) throw new Error('--top must be a positive integer')
      top = value
      index += 1
      continue
    }
    if (arg === '--help' || arg === '-h') {
      printHelpAndExit()
    }
    throw new Error(`unknown argument: ${arg}`)
  }

  if (!sourceZipPath) throw new Error('--source-zip is required')
  return { sourceZipPath, resourceZipPaths, top, json }
}

function readArgValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`missing value for ${flag}`)
  return value
}

function printHelpAndExit(): never {
  console.log([
    'Analyzes an OpenScience downloadable Host App package zip.',
    '',
    'Usage:',
    '  bun run scripts/analyze-openscience-host-app-package.ts --source-zip <openscience-source-layout.zip> [--resource-zip <pack.zip> ...] [--top 20] [--json]',
    '',
    'Aliases:',
    '  --zip <path> is accepted as --source-zip.',
    '  --runtime-pack-zip <path> is accepted as --resource-zip.',
  ].join('\n'))
  process.exit(0)
}

function limitAnalysis(analysis: OpenSciencePackageAnalysis, top: number): OpenSciencePackageAnalysis {
  return {
    ...analysis,
    source: limitArchiveAnalysis(analysis.source, top),
    resourcePacks: analysis.resourcePacks.map((archive) => limitArchiveAnalysis(archive, top)),
    largestTopLevelEntries: analysis.largestTopLevelEntries.slice(0, top),
    largestBunPackages: analysis.largestBunPackages.slice(0, top),
  }
}

function limitArchiveAnalysis(analysis: ArchiveAnalysis, top: number): ArchiveAnalysis {
  return {
    ...analysis,
    topLevelEntries: analysis.topLevelEntries.slice(0, top),
    bunPackages: analysis.bunPackages.slice(0, top),
    largestFiles: analysis.largestFiles.slice(0, top),
  }
}

function parseBunPackagePath(entryName: string, root: string | null): ParsedBunPackagePath | null {
  const relativePath = getArchiveRelativePath(entryName, root)
  const segments = relativePath.split('/')
  const nodeModulesIndex = segments.findIndex((segment, index) => (
    segment === 'node_modules' && segments[index + 1] === '.bun'
  ))
  if (nodeModulesIndex < 0) return null

  const afterBunIndex = nodeModulesIndex + 2
  const bunEntry = segments[afterBunIndex]
  if (!bunEntry) return null

  let bunKey = bunEntry
  let packageStartIndex: number
  if (bunEntry === 'node_modules') {
    bunKey = 'direct-node_modules'
    packageStartIndex = afterBunIndex + 1
  } else {
    if (segments[afterBunIndex + 1] !== 'node_modules') return null
    packageStartIndex = afterBunIndex + 2
  }

  const firstNameSegment = segments[packageStartIndex]
  if (!firstNameSegment) return null
  const nameSegmentCount = firstNameSegment.startsWith('@') ? 2 : 1
  const packageNameSegments = segments.slice(packageStartIndex, packageStartIndex + nameSegmentCount)
  if (packageNameSegments.length !== nameSegmentCount || packageNameSegments.some((segment) => !segment)) return null

  const name = packageNameSegments.join('/')
  const packageRootRelativePath = segments.slice(0, packageStartIndex + nameSegmentCount).join('/')
  const packageRoot = root ? `${root}/${packageRootRelativePath}` : packageRootRelativePath
  return { name, bunKey, packageRoot }
}

function classifyFile(entryName: string): FileCategory {
  const basename = path.posix.basename(entryName)
  const lowerName = basename.toLowerCase()
  const lowerPath = entryName.toLowerCase()

  if (lowerPath.endsWith('.map')) return 'maps'
  if (lowerPath.endsWith('.d.ts') || lowerPath.endsWith('.d.mts') || lowerPath.endsWith('.d.cts')) return 'types'
  if (isDocumentationFile(lowerName, lowerPath)) return 'docs'
  if (isMetadataFile(lowerName, lowerPath)) return 'metadata'
  if (isBinaryFile(lowerPath)) return 'binary'
  if (isAssetFile(lowerPath)) return 'assets'
  if (isSourceFile(lowerPath)) return 'source'
  return 'other'
}

function isDocumentationFile(lowerName: string, lowerPath: string): boolean {
  const withoutExtension = lowerName.replace(/\.(md|mdx|markdown|txt)$/u, '')
  return lowerPath.endsWith('.md') ||
    lowerPath.endsWith('.mdx') ||
    lowerPath.endsWith('.markdown') ||
    lowerName === 'readme' ||
    withoutExtension === 'readme' ||
    withoutExtension === 'license' ||
    withoutExtension === 'licence' ||
    withoutExtension === 'notice' ||
    withoutExtension === 'copying' ||
    withoutExtension === 'copyright' ||
    withoutExtension.startsWith('license-') ||
    withoutExtension.startsWith('licence-') ||
    withoutExtension.startsWith('notice-') ||
    withoutExtension.startsWith('copying-') ||
    withoutExtension.startsWith('copyright-')
}

function isMetadataFile(lowerName: string, lowerPath: string): boolean {
  return lowerName === 'package.json' ||
    lowerName === 'bun.lock' ||
    lowerName === 'bunfig.toml' ||
    lowerName === 'tsconfig.json' ||
    lowerName === 'resource_pack_manifest.json' ||
    lowerName === 'resource_pack_symlinks.json' ||
    lowerName.startsWith('simulator_') ||
    lowerPath.endsWith('/package.json') ||
    lowerPath.endsWith('.lock') ||
    lowerPath.endsWith('.toml')
}

function isSourceFile(lowerPath: string): boolean {
  return /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|css|scss|sass|less|html|vue|svelte|py|sh)$/u.test(lowerPath)
}

function isAssetFile(lowerPath: string): boolean {
  return /\.(png|jpg|jpeg|gif|webp|avif|svg|ico|woff|woff2|ttf|otf|eot)$/u.test(lowerPath)
}

function isBinaryFile(lowerPath: string): boolean {
  return /\.(node|dylib|so|dll|wasm|bin|exe)$/u.test(lowerPath)
}

function readPackageVersion(zip: AdmZip, entryName: string): string | null {
  try {
    const packageJson = JSON.parse(zip.readAsText(entryName)) as { version?: unknown }
    return typeof packageJson.version === 'string' ? packageJson.version : null
  } catch {
    return null
  }
}

function createEntryAccumulator(): EntryAccumulator {
  return {
    fileCount: 0,
    uncompressedBytes: 0,
    categories: new Map<FileCategory, CategoryAccumulator>(),
    largestFiles: [],
  }
}

function addFileToEntryAccumulator(accumulator: EntryAccumulator, file: FileSummary): void {
  accumulator.fileCount += 1
  accumulator.uncompressedBytes += file.bytes
  addCategory(accumulator.categories, file.category, file.bytes)
  pushLargestFile(accumulator.largestFiles, file)
}

function addCategory(categories: Map<FileCategory, CategoryAccumulator>, category: FileCategory, bytes: number): void {
  const current = categories.get(category) ?? { fileCount: 0, uncompressedBytes: 0 }
  current.fileCount += 1
  current.uncompressedBytes += bytes
  categories.set(category, current)
}

function pushLargestFile(files: FileSummary[], file: FileSummary): void {
  files.push(file)
  files.sort((left, right) => right.bytes - left.bytes || left.path.localeCompare(right.path))
  if (files.length > LARGEST_FILES_PER_GROUP) files.length = LARGEST_FILES_PER_GROUP
}

function toTopLevelSummary(name: string, accumulator: EntryAccumulator): TopLevelSummary {
  return {
    name,
    fileCount: accumulator.fileCount,
    uncompressedBytes: accumulator.uncompressedBytes,
    categorySummary: toCategorySummary(accumulator.categories),
    largestFiles: accumulator.largestFiles,
  }
}

function toBunPackageSummary(accumulator: BunPackageAccumulator): BunPackageSummary {
  return {
    name: accumulator.name,
    version: accumulator.version,
    bunKey: accumulator.bunKey,
    packageRoot: accumulator.packageRoot,
    fileCount: accumulator.fileCount,
    uncompressedBytes: accumulator.uncompressedBytes,
    categorySummary: toCategorySummary(accumulator.categories),
    largestFiles: accumulator.largestFiles,
  }
}

function toCategorySummary(categories: Map<FileCategory, CategoryAccumulator>): CategorySummary[] {
  return [...categories.entries()]
    .map(([category, value]) => ({ category, ...value }))
    .sort((left, right) => right.uncompressedBytes - left.uncompressedBytes || left.category.localeCompare(right.category))
}

function compareByBytesThenName(left: { name: string; uncompressedBytes: number }, right: { name: string; uncompressedBytes: number }): number {
  return right.uncompressedBytes - left.uncompressedBytes || left.name.localeCompare(right.name)
}

function compareByBytesThenPackageName(left: { name: string; packageRoot: string; uncompressedBytes: number }, right: { name: string; packageRoot: string; uncompressedBytes: number }): number {
  return right.uncompressedBytes - left.uncompressedBytes ||
    left.name.localeCompare(right.name) ||
    left.packageRoot.localeCompare(right.packageRoot)
}

function detectArchiveRoot(entryNames: string[]): string | null {
  const firstSegments = new Set(entryNames.map((entryName) => entryName.split('/')[0]).filter(Boolean))
  return firstSegments.size === 1 ? [...firstSegments][0] ?? null : null
}

function getTopLevelName(entryName: string, root: string | null): string {
  const relativePath = getArchiveRelativePath(entryName, root)
  return relativePath.split('/')[0] || entryName.split('/')[0] || entryName
}

function getArchiveRelativePath(entryName: string, root: string | null): string {
  if (root && entryName === root) return ''
  if (root && entryName.startsWith(`${root}/`)) return entryName.slice(root.length + 1)
  return entryName
}

function formatTextReport(analysis: OpenSciencePackageAnalysis, top: number): string {
  const lines = [
    'OpenScience Host App Package Analysis',
    '',
    `Archives: ${analysis.totals.archiveCount.toLocaleString()}`,
    `Total archive size: ${formatBytes(analysis.totals.archiveSizeBytes)}`,
    `Total uncompressed size: ${formatBytes(analysis.totals.uncompressedBytes)}`,
    `Total files: ${analysis.totals.fileCount.toLocaleString()}`,
    '',
    `Largest top-level directories/packages across archives:`,
  ]

  appendTopLevelEntries(lines, analysis.largestTopLevelEntries, top)
  lines.push('', 'Largest node_modules/.bun packages across archives:')
  appendBunPackages(lines, analysis.largestBunPackages, top)
  lines.push('', 'Source layout archive:')
  appendArchiveReport(lines, analysis.source, top)

  if (analysis.resourcePacks.length > 0) {
    lines.push('', 'Resource/runtime pack archives:')
    for (const archive of analysis.resourcePacks) {
      appendArchiveReport(lines, archive, top)
    }
  }

  return `${lines.join('\n')}\n`
}

function appendArchiveReport(lines: string[], archive: ArchiveAnalysis, top: number): void {
  lines.push(
    `- ${archive.role}: ${archive.archivePath}`,
    `  Root: ${archive.root ?? '(mixed)'}`,
    `  Archive size: ${formatBytes(archive.archiveSizeBytes)}`,
    `  Uncompressed: ${formatBytes(archive.uncompressedBytes)}, ${archive.fileCount.toLocaleString()} files`,
    `  Top ${Math.min(top, archive.topLevelEntries.length)} top-level directories/packages:`,
  )
  appendTopLevelEntries(lines, archive.topLevelEntries, top, '    ')
  lines.push(`  Top ${Math.min(top, archive.bunPackages.length)} node_modules/.bun packages:`)
  appendBunPackages(lines, archive.bunPackages, top, '    ')
  lines.push(`  Top ${Math.min(top, archive.largestFiles.length)} files:`)
  appendLargestFiles(lines, archive.largestFiles, top, '    ')
  appendFocusCategories(lines, archive.categorySummary)
}

function appendTopLevelEntries(
  lines: string[],
  entries: readonly TopLevelSummary[],
  top: number,
  prefix = '- ',
): void {
  if (entries.length === 0) {
    lines.push(`${prefix}(none)`)
    return
  }
  for (const [index, entry] of entries.slice(0, top).entries()) {
    const categories = formatCategoryPreview(entry.categorySummary)
    lines.push(`${prefix}${index + 1}. ${entry.name} - ${formatBytes(entry.uncompressedBytes)}, ${entry.fileCount.toLocaleString()} files${categories}`)
  }
}

function appendBunPackages(
  lines: string[],
  packages: readonly BunPackageSummary[],
  top: number,
  prefix = '- ',
): void {
  if (packages.length === 0) {
    lines.push(`${prefix}(none)`)
    return
  }
  for (const [index, packageSummary] of packages.slice(0, top).entries()) {
    const version = packageSummary.version ? `@${packageSummary.version}` : ''
    const categories = formatCategoryPreview(packageSummary.categorySummary)
    lines.push(`${prefix}${index + 1}. ${packageSummary.name}${version} - ${formatBytes(packageSummary.uncompressedBytes)}, ${packageSummary.fileCount.toLocaleString()} files (${packageSummary.bunKey})${categories}`)
  }
}

function appendLargestFiles(
  lines: string[],
  files: readonly FileSummary[],
  top: number,
  prefix = '- ',
): void {
  if (files.length === 0) {
    lines.push(`${prefix}(none)`)
    return
  }
  for (const [index, file] of files.slice(0, top).entries()) {
    lines.push(`${prefix}${index + 1}. ${file.path} - ${formatBytes(file.bytes)} (${file.category})`)
  }
}

function appendFocusCategories(lines: string[], categorySummary: readonly CategorySummary[]): void {
  lines.push('  Source/docs/maps/types categories:')
  const byCategory = new Map(categorySummary.map((summary) => [summary.category, summary]))
  for (const category of FOCUS_CATEGORIES) {
    const summary = byCategory.get(category)
    lines.push(`    - ${category}: ${formatBytes(summary?.uncompressedBytes ?? 0)}, ${(summary?.fileCount ?? 0).toLocaleString()} files`)
  }
}

function formatCategoryPreview(categorySummary: readonly CategorySummary[]): string {
  const preview = categorySummary
    .slice(0, 3)
    .map((summary) => `${summary.category} ${formatBytes(summary.uncompressedBytes)}`)
    .join(', ')
  return preview ? ` (${preview})` : ''
}

function formatBytes(bytes: number): string {
  const mib = bytes / 1024 / 1024
  if (mib >= 1) return `${mib.toFixed(1)} MiB`
  const kib = bytes / 1024
  if (kib >= 1) return `${kib.toFixed(1)} KiB`
  return `${bytes} B`
}

function normalizePath(value: string): string {
  return value.replace(/\\/gu, '/')
}

if (import.meta.main) {
  main()
}
