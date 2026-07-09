#!/usr/bin/env bun
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

const electronDir = path.resolve(import.meta.dir, '..')
const defaultOpenScienceWorkspaceDist = path.resolve(electronDir, '..', '..', '..', 'openscience', 'frontend', 'workspace', 'dist')
const DEFAULT_TOP = 20

interface CliOptions {
  distPath: string
  top: number
  json: boolean
  thresholds: Thresholds
}

interface Thresholds {
  maxTotalBytes?: number
  maxAssetsBytes?: number
  maxFileBytes?: number
  maxUnreferencedBytes?: number
  maxUnreferencedFiles?: number
}

interface OpenScienceWorkspaceAssetAnalysis {
  schemaVersion: 'openscience-workspace-asset-analysis-v0'
  distPath: string
  totals: {
    fileCount: number
    bytes: number
    assetFileCount: number
    assetBytes: number
    referencedAssetFileCount: number
    referencedAssetBytes: number
    unreferencedAssetFileCount: number
    unreferencedAssetBytes: number
  }
  categorySummary: CategorySummary[]
  extensionSummary: ExtensionSummary[]
  largestFiles: FileSummary[]
  largestAssets: AssetSummary[]
  unreferencedAssets: AssetSummary[]
  heavyAssetSignals: HeavyAssetSignal[]
  thresholdFailures: ThresholdFailure[]
}

interface FileSummary {
  relativePath: string
  bytes: number
  category: FileCategory
}

interface AssetSummary extends FileSummary {
  referencedBy: string[]
}

interface CategorySummary {
  category: FileCategory
  fileCount: number
  bytes: number
}

interface ExtensionSummary {
  extension: string
  fileCount: number
  bytes: number
}

interface HeavyAssetSignal {
  id: 'rdkit' | 'igv' | 'pdf-worker' | 'ghostty' | 'nerd-font' | 'shiki-language-chunk'
  fileCount: number
  bytes: number
  largestFiles: FileSummary[]
}

interface ThresholdFailure {
  id: 'total-size' | 'asset-size' | 'max-file-size' | 'unreferenced-size' | 'unreferenced-files'
  actualBytes?: number
  limitBytes?: number
  actualFiles?: number
  limitFiles?: number
  message: string
}

interface FileRecord {
  absolutePath: string
  relativePath: string
  bytes: number
  category: FileCategory
  extension: string
}

type FileCategory = 'html' | 'javascript' | 'css' | 'font' | 'wasm' | 'image' | 'audio' | 'metadata' | 'source-map' | 'text' | 'binary' | 'other'

function main(): void {
  const options = parseArgs(process.argv.slice(2))
  const analysis = analyzeOpenScienceWorkspaceAssets(options.distPath, options.thresholds)
  const limited = limitAnalysis(analysis, options.top)

  if (options.json) {
    console.log(JSON.stringify(limited, null, 2))
  } else {
    console.log(formatTextReport(limited, options.top))
  }

  if (analysis.thresholdFailures.length > 0) {
    process.exitCode = 1
  }
}

export function analyzeOpenScienceWorkspaceAssets(
  distPath: string,
  thresholds: Thresholds = {},
): OpenScienceWorkspaceAssetAnalysis {
  const resolvedDistPath = path.resolve(distPath)
  assertDistPath(resolvedDistPath)

  const files = collectFiles(resolvedDistPath)
  const assetFiles = files.filter((file) => file.relativePath.startsWith('assets/'))
  const textFiles = files.filter((file) => isTextSearchFile(file))
  const textByPath = new Map(textFiles.map((file) => [file.relativePath, safeReadText(file.absolutePath)]))
  const assets = assetFiles.map((file): AssetSummary => ({
    ...toFileSummary(file),
    referencedBy: findAssetReferences(file, textByPath),
  }))
  const referencedAssets = assets.filter((asset) => asset.referencedBy.length > 0)
  const unreferencedAssets = assets.filter((asset) => asset.referencedBy.length === 0)
  const totalBytes = sumBytes(files)
  const assetBytes = sumBytes(assetFiles)
  const analysisWithoutFailures = {
    schemaVersion: 'openscience-workspace-asset-analysis-v0' as const,
    distPath: resolvedDistPath,
    totals: {
      fileCount: files.length,
      bytes: totalBytes,
      assetFileCount: assetFiles.length,
      assetBytes,
      referencedAssetFileCount: referencedAssets.length,
      referencedAssetBytes: referencedAssets.reduce((total, asset) => total + asset.bytes, 0),
      unreferencedAssetFileCount: unreferencedAssets.length,
      unreferencedAssetBytes: unreferencedAssets.reduce((total, asset) => total + asset.bytes, 0),
    },
    categorySummary: summarizeCategories(files),
    extensionSummary: summarizeExtensions(files),
    largestFiles: files.map(toFileSummary).sort(compareByBytesThenPath),
    largestAssets: assets.sort(compareByBytesThenPath),
    unreferencedAssets: unreferencedAssets.sort(compareByBytesThenPath),
    heavyAssetSignals: createHeavyAssetSignals(assetFiles),
  }

  return {
    ...analysisWithoutFailures,
    thresholdFailures: evaluateThresholds(analysisWithoutFailures, thresholds),
  }
}

function parseArgs(args: string[]): CliOptions {
  let distPath = process.env.PROMA_OPENSCIENCE_WORKSPACE_DIST?.trim() || defaultOpenScienceWorkspaceDist
  let top = DEFAULT_TOP
  let json = false
  const thresholds: Thresholds = {}

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--dist') {
      distPath = readArgValue(args, index, arg)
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
    if (arg === '--max-total-mib') {
      thresholds.maxTotalBytes = parseMib(readArgValue(args, index, arg), arg)
      index += 1
      continue
    }
    if (arg === '--max-assets-mib') {
      thresholds.maxAssetsBytes = parseMib(readArgValue(args, index, arg), arg)
      index += 1
      continue
    }
    if (arg === '--max-file-mib') {
      thresholds.maxFileBytes = parseMib(readArgValue(args, index, arg), arg)
      index += 1
      continue
    }
    if (arg === '--max-unreferenced-mib') {
      thresholds.maxUnreferencedBytes = parseMib(readArgValue(args, index, arg), arg)
      index += 1
      continue
    }
    if (arg === '--max-unreferenced-files') {
      const value = Number(readArgValue(args, index, arg))
      if (!Number.isInteger(value) || value < 0) throw new Error('--max-unreferenced-files must be a non-negative integer')
      thresholds.maxUnreferencedFiles = value
      index += 1
      continue
    }
    if (arg === '--help' || arg === '-h') printHelpAndExit()
    throw new Error(`unknown argument: ${arg}`)
  }

  return { distPath, top, json, thresholds }
}

function readArgValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`missing value for ${flag}`)
  return value
}

function parseMib(value: string, flag: string): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${flag} must be a non-negative number`)
  return Math.round(parsed * 1024 * 1024)
}

function printHelpAndExit(): never {
  console.log([
    'Analyzes OpenScience workspace web build assets.',
    '',
    'Usage:',
    '  bun run scripts/analyze-openscience-workspace-assets.ts [--dist <frontend/workspace/dist>] [--top 20] [--json]',
    '',
    'Guard options:',
    '  --max-total-mib <number>',
    '  --max-assets-mib <number>',
    '  --max-file-mib <number>',
    '  --max-unreferenced-mib <number>',
    '  --max-unreferenced-files <integer>',
  ].join('\n'))
  process.exit(0)
}

function assertDistPath(distPath: string): void {
  if (!existsSync(distPath)) throw new Error(`OpenScience workspace dist not found: ${distPath}`)
  if (!lstatSync(distPath).isDirectory()) throw new Error(`OpenScience workspace dist is not a directory: ${distPath}`)
  if (!existsSync(path.join(distPath, 'index.html'))) throw new Error(`OpenScience workspace dist missing index.html: ${distPath}`)
}

function collectFiles(root: string, relativeDirectory = ''): FileRecord[] {
  const absoluteDirectory = path.join(root, relativeDirectory)
  const files: FileRecord[] = []
  for (const entry of readdirSync(absoluteDirectory, { withFileTypes: true })) {
    const relativePath = normalizePath(path.join(relativeDirectory, entry.name))
    const absolutePath = path.join(root, relativePath)
    if (entry.isDirectory()) {
      files.push(...collectFiles(root, relativePath))
      continue
    }
    if (!entry.isFile()) continue

    const bytes = statSync(absolutePath).size
    const extension = getExtension(relativePath)
    files.push({
      absolutePath,
      relativePath,
      bytes,
      category: classifyFile(relativePath),
      extension,
    })
  }
  return files
}

function toFileSummary(file: FileRecord): FileSummary {
  return {
    relativePath: file.relativePath,
    bytes: file.bytes,
    category: file.category,
  }
}

function findAssetReferences(asset: FileRecord, textByPath: Map<string, string>): string[] {
  const basename = path.posix.basename(asset.relativePath)
  const references: string[] = []
  for (const [relativePath, text] of textByPath) {
    if (relativePath === asset.relativePath) continue
    if (text.includes(basename) || text.includes(asset.relativePath)) references.push(relativePath)
  }
  return references.sort()
}

function isTextSearchFile(file: FileRecord): boolean {
  return ['html', 'javascript', 'css', 'metadata', 'source-map', 'text', 'other'].includes(file.category) &&
    file.bytes <= 12 * 1024 * 1024
}

function safeReadText(filePath: string): string {
  try {
    return readFileSync(filePath, 'utf-8')
  } catch {
    return ''
  }
}

function summarizeCategories(files: readonly FileRecord[]): CategorySummary[] {
  const summaries = new Map<FileCategory, CategorySummary>()
  for (const file of files) {
    const current = summaries.get(file.category) ?? { category: file.category, fileCount: 0, bytes: 0 }
    current.fileCount += 1
    current.bytes += file.bytes
    summaries.set(file.category, current)
  }
  return [...summaries.values()].sort(compareSummary)
}

function summarizeExtensions(files: readonly FileRecord[]): ExtensionSummary[] {
  const summaries = new Map<string, ExtensionSummary>()
  for (const file of files) {
    const current = summaries.get(file.extension) ?? { extension: file.extension, fileCount: 0, bytes: 0 }
    current.fileCount += 1
    current.bytes += file.bytes
    summaries.set(file.extension, current)
  }
  return [...summaries.values()].sort(compareSummary)
}

function createHeavyAssetSignals(assetFiles: readonly FileRecord[]): HeavyAssetSignal[] {
  const signals: HeavyAssetSignal[] = []
  for (const [id, matcher] of [
    ['rdkit', (file: FileRecord) => /rdkit/iu.test(file.relativePath)],
    ['igv', (file: FileRecord) => /(^|\/)igv[.\-_]/iu.test(file.relativePath)],
    ['pdf-worker', (file: FileRecord) => /pdf\.worker/iu.test(file.relativePath)],
    ['ghostty', (file: FileRecord) => /ghostty/iu.test(file.relativePath)],
    ['nerd-font', (file: FileRecord) => /nerd-?font|nerdfont/iu.test(file.relativePath)],
    ['shiki-language-chunk', (file: FileRecord) => isLikelyShikiLanguageChunk(file)],
  ] as const) {
    const matches = assetFiles.filter(matcher)
    if (matches.length === 0) continue
    signals.push({
      id,
      fileCount: matches.length,
      bytes: sumBytes(matches),
      largestFiles: matches.map(toFileSummary).sort(compareByBytesThenPath).slice(0, 5),
    })
  }
  return signals.sort((left, right) => right.bytes - left.bytes || left.id.localeCompare(right.id))
}

function isLikelyShikiLanguageChunk(file: FileRecord): boolean {
  if (file.category !== 'javascript') return false
  const basename = path.posix.basename(file.relativePath)
  return /^(cpp|wasm|emacs-lisp|python|javascript|typescript|tsx|jsx|rust|go|java|latex|markdown|bash|shell)[-_]/iu.test(basename)
}

function evaluateThresholds(
  analysis: Omit<OpenScienceWorkspaceAssetAnalysis, 'thresholdFailures'>,
  thresholds: Thresholds,
): ThresholdFailure[] {
  const failures: ThresholdFailure[] = []
  if (thresholds.maxTotalBytes !== undefined && analysis.totals.bytes > thresholds.maxTotalBytes) {
    failures.push({
      id: 'total-size',
      actualBytes: analysis.totals.bytes,
      limitBytes: thresholds.maxTotalBytes,
      message: `Total workspace dist size ${formatBytes(analysis.totals.bytes)} exceeds ${formatBytes(thresholds.maxTotalBytes)}.`,
    })
  }
  if (thresholds.maxAssetsBytes !== undefined && analysis.totals.assetBytes > thresholds.maxAssetsBytes) {
    failures.push({
      id: 'asset-size',
      actualBytes: analysis.totals.assetBytes,
      limitBytes: thresholds.maxAssetsBytes,
      message: `Workspace assets size ${formatBytes(analysis.totals.assetBytes)} exceeds ${formatBytes(thresholds.maxAssetsBytes)}.`,
    })
  }
  const largestFile = analysis.largestFiles[0]
  if (thresholds.maxFileBytes !== undefined && largestFile && largestFile.bytes > thresholds.maxFileBytes) {
    failures.push({
      id: 'max-file-size',
      actualBytes: largestFile.bytes,
      limitBytes: thresholds.maxFileBytes,
      message: `Largest workspace file ${largestFile.relativePath} ${formatBytes(largestFile.bytes)} exceeds ${formatBytes(thresholds.maxFileBytes)}.`,
    })
  }
  if (thresholds.maxUnreferencedBytes !== undefined && analysis.totals.unreferencedAssetBytes > thresholds.maxUnreferencedBytes) {
    failures.push({
      id: 'unreferenced-size',
      actualBytes: analysis.totals.unreferencedAssetBytes,
      limitBytes: thresholds.maxUnreferencedBytes,
      message: `Unreferenced assets size ${formatBytes(analysis.totals.unreferencedAssetBytes)} exceeds ${formatBytes(thresholds.maxUnreferencedBytes)}.`,
    })
  }
  if (thresholds.maxUnreferencedFiles !== undefined && analysis.totals.unreferencedAssetFileCount > thresholds.maxUnreferencedFiles) {
    failures.push({
      id: 'unreferenced-files',
      actualFiles: analysis.totals.unreferencedAssetFileCount,
      limitFiles: thresholds.maxUnreferencedFiles,
      message: `Unreferenced asset count ${analysis.totals.unreferencedAssetFileCount} exceeds ${thresholds.maxUnreferencedFiles}.`,
    })
  }
  return failures
}

function limitAnalysis(analysis: OpenScienceWorkspaceAssetAnalysis, top: number): OpenScienceWorkspaceAssetAnalysis {
  return {
    ...analysis,
    categorySummary: analysis.categorySummary.slice(0, top),
    extensionSummary: analysis.extensionSummary.slice(0, top),
    largestFiles: analysis.largestFiles.slice(0, top),
    largestAssets: analysis.largestAssets.slice(0, top),
    unreferencedAssets: analysis.unreferencedAssets.slice(0, top),
    heavyAssetSignals: analysis.heavyAssetSignals.map((signal) => ({
      ...signal,
      largestFiles: signal.largestFiles.slice(0, Math.min(top, 5)),
    })),
  }
}

function formatTextReport(analysis: OpenScienceWorkspaceAssetAnalysis, top: number): string {
  const lines = [
    'OpenScience Workspace Asset Analysis',
    '',
    `Dist: ${analysis.distPath}`,
    `Total size: ${formatBytes(analysis.totals.bytes)}, ${analysis.totals.fileCount.toLocaleString()} files`,
    `Assets: ${formatBytes(analysis.totals.assetBytes)}, ${analysis.totals.assetFileCount.toLocaleString()} files`,
    `Referenced assets: ${formatBytes(analysis.totals.referencedAssetBytes)}, ${analysis.totals.referencedAssetFileCount.toLocaleString()} files`,
    `Unreferenced assets: ${formatBytes(analysis.totals.unreferencedAssetBytes)}, ${analysis.totals.unreferencedAssetFileCount.toLocaleString()} files`,
    '',
    `Largest files:`,
  ]

  appendFiles(lines, analysis.largestFiles, top)
  lines.push('', 'Largest assets:')
  appendAssets(lines, analysis.largestAssets, top)
  lines.push('', 'Category summary:')
  appendCategorySummary(lines, analysis.categorySummary)
  lines.push('', 'Extension summary:')
  appendExtensionSummary(lines, analysis.extensionSummary)
  lines.push('', 'Heavy asset signals:')
  appendHeavyAssetSignals(lines, analysis.heavyAssetSignals)

  if (analysis.thresholdFailures.length > 0) {
    lines.push('', 'Threshold failures:')
    for (const failure of analysis.thresholdFailures) lines.push(`- ${failure.id}: ${failure.message}`)
  }

  return `${lines.join('\n')}\n`
}

function appendFiles(lines: string[], files: readonly FileSummary[], top: number): void {
  if (files.length === 0) {
    lines.push('- (none)')
    return
  }
  for (const [index, file] of files.slice(0, top).entries()) {
    lines.push(`- ${index + 1}. ${file.relativePath} - ${formatBytes(file.bytes)} (${file.category})`)
  }
}

function appendAssets(lines: string[], assets: readonly AssetSummary[], top: number): void {
  if (assets.length === 0) {
    lines.push('- (none)')
    return
  }
  for (const [index, asset] of assets.slice(0, top).entries()) {
    const referencePreview = asset.referencedBy.length > 0
      ? `, referenced by ${asset.referencedBy.slice(0, 2).join(', ')}`
      : ', unreferenced'
    lines.push(`- ${index + 1}. ${asset.relativePath} - ${formatBytes(asset.bytes)} (${asset.category}${referencePreview})`)
  }
}

function appendCategorySummary(lines: string[], summaries: readonly CategorySummary[]): void {
  for (const summary of summaries) {
    lines.push(`- ${summary.category}: ${formatBytes(summary.bytes)}, ${summary.fileCount.toLocaleString()} files`)
  }
}

function appendExtensionSummary(lines: string[], summaries: readonly ExtensionSummary[]): void {
  for (const summary of summaries) {
    lines.push(`- ${summary.extension}: ${formatBytes(summary.bytes)}, ${summary.fileCount.toLocaleString()} files`)
  }
}

function appendHeavyAssetSignals(lines: string[], signals: readonly HeavyAssetSignal[]): void {
  if (signals.length === 0) {
    lines.push('- (none)')
    return
  }
  for (const signal of signals) {
    const files = signal.largestFiles.map((file) => `${file.relativePath} ${formatBytes(file.bytes)}`).join('; ')
    lines.push(`- ${signal.id}: ${formatBytes(signal.bytes)}, ${signal.fileCount.toLocaleString()} files${files ? ` (${files})` : ''}`)
  }
}

function classifyFile(relativePath: string): FileCategory {
  const lowerPath = relativePath.toLowerCase()
  if (lowerPath.endsWith('.html')) return 'html'
  if (lowerPath.endsWith('.js') || lowerPath.endsWith('.mjs') || lowerPath.endsWith('.cjs')) return 'javascript'
  if (lowerPath.endsWith('.css')) return 'css'
  if (/\.(woff2?|ttf|otf|eot)$/u.test(lowerPath)) return 'font'
  if (lowerPath.endsWith('.wasm')) return 'wasm'
  if (/\.(png|jpe?g|gif|webp|avif|svg|ico)$/u.test(lowerPath)) return 'image'
  if (/\.(aac|mp3|wav|ogg|flac)$/u.test(lowerPath)) return 'audio'
  if (/\.(json|lock|toml)$/u.test(lowerPath)) return 'metadata'
  if (lowerPath.endsWith('.map')) return 'source-map'
  if (/\.(txt|md|markdown|yaml|yml)$/u.test(lowerPath)) return 'text'
  if (/\.(bin|node|dylib|so|dll|exe)$/u.test(lowerPath)) return 'binary'
  return 'other'
}

function getExtension(relativePath: string): string {
  const extension = path.posix.extname(relativePath).toLowerCase()
  return extension || '<none>'
}

function sumBytes(files: readonly { bytes: number }[]): number {
  return files.reduce((total, file) => total + file.bytes, 0)
}

function compareByBytesThenPath(left: { bytes: number; relativePath: string }, right: { bytes: number; relativePath: string }): number {
  return right.bytes - left.bytes || left.relativePath.localeCompare(right.relativePath)
}

function compareSummary(left: { bytes: number; fileCount: number }, right: { bytes: number; fileCount: number }): number {
  return right.bytes - left.bytes || right.fileCount - left.fileCount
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
