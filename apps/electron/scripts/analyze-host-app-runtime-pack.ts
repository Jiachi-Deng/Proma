import { existsSync, statSync } from 'node:fs'
import path from 'node:path'
import AdmZip from 'adm-zip'

interface CliOptions {
  zipPath: string
  top: number
  json: boolean
}

interface RuntimePackAnalysis {
  schemaVersion: 'host-app-runtime-pack-analysis-v0'
  archivePath: string
  archiveSizeBytes: number
  resourceRoot: string | null
  entryCount: number
  fileCount: number
  uncompressedBytes: number
  categorySummary: CategorySummary[]
  packages: PackageSummary[]
  unmanagedEntries: UnmanagedEntrySummary
  candidateNotes: CandidateNote[]
}

interface CategorySummary {
  category: FileCategory
  fileCount: number
  uncompressedBytes: number
}

interface PackageSummary {
  name: string
  version: string | null
  pnpmKey: string
  packageRoot: string
  fileCount: number
  uncompressedBytes: number
  categorySummary: CategorySummary[]
  largestFiles: FileSummary[]
}

interface FileSummary {
  path: string
  bytes: number
  category: FileCategory
}

interface CandidateNote {
  packageName: string
  note: string
  risk: 'low' | 'medium' | 'high'
}

interface UnmanagedEntrySummary {
  fileCount: number
  uncompressedBytes: number
  largestFiles: FileSummary[]
}

interface PackageAccumulator {
  name: string
  version: string | null
  pnpmKey: string
  packageRoot: string
  fileCount: number
  uncompressedBytes: number
  categories: Map<FileCategory, CategoryAccumulator>
  largestFiles: FileSummary[]
}

interface CategoryAccumulator {
  fileCount: number
  uncompressedBytes: number
}

interface ParsedPnpmPackagePath {
  name: string
  pnpmKey: string
  packageRoot: string
}

type FileCategory =
  | 'javascript'
  | 'json'
  | 'native-binary'
  | 'wasm'
  | 'source-map'
  | 'type-declaration'
  | 'markdown-doc'
  | 'legal-doc'
  | 'package-metadata'
  | 'css'
  | 'image'
  | 'font'
  | 'source'
  | 'other'

const DEFAULT_TOP = 20
const LARGEST_FILES_PER_PACKAGE = 5

const CANDIDATE_NOTES: Record<string, Omit<CandidateNote, 'packageName'>> = {
  next: {
    risk: 'high',
    note: 'Next server/runtime core. Do not prune package-level files without a dedicated runtime smoke.',
  },
  '@next/swc-darwin-arm64': {
    risk: 'high',
    note: 'Native SWC binary used by Next on macOS arm64. Shared runtime or platform-specific split is safer than pruning.',
  },
  'node-pty': {
    risk: 'high',
    note: 'Native terminal/pty dependency. Required if the module launches local agent CLI or shell workflows.',
  },
  sharp: {
    risk: 'medium',
    note: 'Image processing dependency. Candidate for feature-level split only if image export/processing is optional.',
  },
  '@img/sharp-libvips-darwin-arm64': {
    risk: 'medium',
    note: 'Sharp native libvips payload. Platform-specific runtime pack split can reduce cross-platform downloads.',
  },
  'posthog-js': {
    risk: 'medium',
    note: 'Browser analytics client. Candidate for config-gated or optional analytics feature split.',
  },
  jspdf: {
    risk: 'medium',
    note: 'PDF export dependency. Candidate for lazy/optional document-export pack if export is not first-run critical.',
  },
  'pdf-lib': {
    risk: 'medium',
    note: 'PDF manipulation dependency. Candidate for optional document feature split after import/export smoke coverage.',
  },
  'lucide-react': {
    risk: 'low',
    note: 'Icon library. Usually affects UI bundle size more than server runtime; pruning node_modules may not reduce already-built assets.',
  },
}

function main(): void {
  const options = parseArgs(process.argv.slice(2))
  const analysis = analyzeRuntimePack(options.zipPath)
  if (options.json) {
    const topAnalysis = {
      ...analysis,
      packages: analysis.packages.slice(0, options.top),
    }
    console.log(JSON.stringify(topAnalysis, null, 2))
    return
  }
  console.log(formatTextReport(analysis, options.top))
}

export function analyzeRuntimePack(zipPath: string): RuntimePackAnalysis {
  const archivePath = path.resolve(zipPath)
  if (!existsSync(archivePath)) throw new Error(`runtime pack zip does not exist: ${archivePath}`)
  if (!statSync(archivePath).isFile()) throw new Error(`runtime pack path is not a file: ${archivePath}`)

  const zip = new AdmZip(archivePath)
  const entries = zip.getEntries().filter((entry) => !entry.isDirectory)
  const packages = new Map<string, PackageAccumulator>()
  const allCategories = new Map<FileCategory, CategoryAccumulator>()
  const unmanagedLargestFiles: FileSummary[] = []
  let unmanagedFileCount = 0
  let unmanagedUncompressedBytes = 0
  let uncompressedBytes = 0

  for (const entry of entries) {
    const entryName = normalizePath(entry.entryName)
    const bytes = entry.header.size
    const category = classifyFile(entryName)
    uncompressedBytes += bytes
    addCategory(allCategories, category, bytes)

    const parsedPackagePath = parsePnpmPackagePath(entryName)
    if (!parsedPackagePath) {
      unmanagedFileCount += 1
      unmanagedUncompressedBytes += bytes
      pushLargestFile(unmanagedLargestFiles, { path: entryName, bytes, category })
      continue
    }

    const packageKey = `${parsedPackagePath.pnpmKey}\0${parsedPackagePath.packageRoot}`
    const packageSummary = packages.get(packageKey) ?? {
      ...parsedPackagePath,
      version: null,
      fileCount: 0,
      uncompressedBytes: 0,
      categories: new Map<FileCategory, CategoryAccumulator>(),
      largestFiles: [],
    }
    packageSummary.fileCount += 1
    packageSummary.uncompressedBytes += bytes
    addCategory(packageSummary.categories, category, bytes)
    pushLargestFile(packageSummary.largestFiles, { path: entryName, bytes, category })
    if (entryName === `${parsedPackagePath.packageRoot}/package.json`) {
      packageSummary.version = readPackageVersion(zip, entryName)
    }
    packages.set(packageKey, packageSummary)
  }

  const packageSummaries = [...packages.values()]
    .map(toPackageSummary)
    .sort(compareByBytesThenName)

  return {
    schemaVersion: 'host-app-runtime-pack-analysis-v0',
    archivePath,
    archiveSizeBytes: statSync(archivePath).size,
    resourceRoot: detectResourceRoot(entries.map((entry) => normalizePath(entry.entryName))),
    entryCount: zip.getEntries().length,
    fileCount: entries.length,
    uncompressedBytes,
    categorySummary: toCategorySummary(allCategories),
    packages: packageSummaries,
    unmanagedEntries: {
      fileCount: unmanagedFileCount,
      uncompressedBytes: unmanagedUncompressedBytes,
      largestFiles: unmanagedLargestFiles,
    },
    candidateNotes: packageSummaries
      .map((summary) => {
        const note = CANDIDATE_NOTES[summary.name]
        return note ? { packageName: summary.name, ...note } : null
      })
      .filter((note): note is CandidateNote => Boolean(note)),
  }
}

function parseArgs(args: string[]): CliOptions {
  let zipPath = ''
  let top = DEFAULT_TOP
  let json = false

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--zip') {
      zipPath = readArgValue(args, index, arg)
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

  if (!zipPath) throw new Error('--zip is required')
  return { zipPath, top, json }
}

function readArgValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`missing value for ${flag}`)
  return value
}

function printHelpAndExit(): never {
  console.log([
    'Analyzes a host app runtime resource pack zip.',
    '',
    'Usage:',
    '  bun run scripts/analyze-host-app-runtime-pack.ts --zip <runtime-pack.zip> [--top 20] [--json]',
  ].join('\n'))
  process.exit(0)
}

function parsePnpmPackagePath(entryName: string): ParsedPnpmPackagePath | null {
  const segments = entryName.split('/')
  const nodeModulesIndex = segments.findIndex((segment, index) => (
    segment === 'node_modules' && segments[index + 1] === '.pnpm'
  ))
  if (nodeModulesIndex < 0) return null

  const pnpmKey = segments[nodeModulesIndex + 2]
  if (!pnpmKey || segments[nodeModulesIndex + 3] !== 'node_modules') return null

  const packageStartIndex = nodeModulesIndex + 4
  const firstNameSegment = segments[packageStartIndex]
  if (!firstNameSegment) return null

  const nameSegmentCount = firstNameSegment.startsWith('@') ? 2 : 1
  const packageNameSegments = segments.slice(packageStartIndex, packageStartIndex + nameSegmentCount)
  if (packageNameSegments.length !== nameSegmentCount || packageNameSegments.some((segment) => !segment)) return null

  const name = packageNameSegments.join('/')
  const packageRoot = segments.slice(0, packageStartIndex + nameSegmentCount).join('/')
  return { name, pnpmKey, packageRoot }
}

function classifyFile(entryName: string): FileCategory {
  const basename = path.posix.basename(entryName)
  const lowerName = basename.toLowerCase()
  const lowerPath = entryName.toLowerCase()

  if (isLegalDocumentName(lowerName)) return 'legal-doc'
  if (lowerName === 'package.json' || lowerName === 'package-lock.json') return 'package-metadata'
  if (lowerPath.endsWith('.map')) return 'source-map'
  if (lowerPath.endsWith('.d.ts') || lowerPath.endsWith('.d.mts') || lowerPath.endsWith('.d.cts')) {
    return 'type-declaration'
  }
  if (lowerPath.endsWith('.md') || lowerPath.endsWith('.markdown')) return 'markdown-doc'
  if (lowerPath.endsWith('.js') || lowerPath.endsWith('.mjs') || lowerPath.endsWith('.cjs') || lowerPath.endsWith('.jsx')) {
    return 'javascript'
  }
  if (lowerPath.endsWith('.json')) return 'json'
  if (lowerPath.endsWith('.node') || lowerPath.endsWith('.dylib') || lowerPath.endsWith('.so') || lowerPath.endsWith('.dll')) {
    return 'native-binary'
  }
  if (lowerPath.endsWith('.wasm')) return 'wasm'
  if (lowerPath.endsWith('.css')) return 'css'
  if (/\.(png|jpg|jpeg|gif|webp|avif|svg|ico)$/u.test(lowerPath)) return 'image'
  if (/\.(woff|woff2|ttf|otf|eot)$/u.test(lowerPath)) return 'font'
  if (/\.(ts|tsx|mts|cts)$/u.test(lowerPath)) return 'source'
  return 'other'
}

function isLegalDocumentName(lowerName: string): boolean {
  const normalized = lowerName.replace(/\.(md|markdown|txt)$/u, '')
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

function readPackageVersion(zip: AdmZip, entryName: string): string | null {
  try {
    const packageJson = JSON.parse(zip.readAsText(entryName)) as { version?: unknown }
    return typeof packageJson.version === 'string' ? packageJson.version : null
  } catch {
    return null
  }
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
  if (files.length > LARGEST_FILES_PER_PACKAGE) files.length = LARGEST_FILES_PER_PACKAGE
}

function toPackageSummary(packageSummary: PackageAccumulator): PackageSummary {
  return {
    name: packageSummary.name,
    version: packageSummary.version,
    pnpmKey: packageSummary.pnpmKey,
    packageRoot: packageSummary.packageRoot,
    fileCount: packageSummary.fileCount,
    uncompressedBytes: packageSummary.uncompressedBytes,
    categorySummary: toCategorySummary(packageSummary.categories),
    largestFiles: packageSummary.largestFiles,
  }
}

function toCategorySummary(categories: Map<FileCategory, CategoryAccumulator>): CategorySummary[] {
  return [...categories.entries()]
    .map(([category, value]) => ({ category, ...value }))
    .sort((left, right) => right.uncompressedBytes - left.uncompressedBytes || left.category.localeCompare(right.category))
}

function compareByBytesThenName(left: PackageSummary, right: PackageSummary): number {
  return right.uncompressedBytes - left.uncompressedBytes || left.name.localeCompare(right.name)
}

function detectResourceRoot(entryNames: string[]): string | null {
  const firstSegments = new Set(entryNames.map((entryName) => entryName.split('/')[0]).filter(Boolean))
  return firstSegments.size === 1 ? [...firstSegments][0] ?? null : null
}

function formatTextReport(analysis: RuntimePackAnalysis, top: number): string {
  const lines = [
    'Host App Runtime Pack Analysis',
    '',
    `Archive: ${analysis.archivePath}`,
    `Archive size: ${formatBytes(analysis.archiveSizeBytes)}`,
    `Uncompressed files: ${analysis.fileCount.toLocaleString()} files, ${formatBytes(analysis.uncompressedBytes)}`,
    `Resource root: ${analysis.resourceRoot ?? '(mixed)'}`,
    '',
    `Top ${Math.min(top, analysis.packages.length)} packages by uncompressed size:`,
  ]

  for (const [index, packageSummary] of analysis.packages.slice(0, top).entries()) {
    const categories = packageSummary.categorySummary
      .slice(0, 3)
      .map((category) => `${category.category} ${formatBytes(category.uncompressedBytes)}`)
      .join(', ')
    lines.push([
      `${index + 1}. ${packageSummary.name}`,
      packageSummary.version ? `@${packageSummary.version}` : '',
      ` - ${formatBytes(packageSummary.uncompressedBytes)}`,
      `, ${packageSummary.fileCount.toLocaleString()} files`,
      categories ? ` (${categories})` : '',
    ].join(''))
  }

  lines.push('', 'File categories:')
  for (const category of analysis.categorySummary) {
    lines.push(`- ${category.category}: ${formatBytes(category.uncompressedBytes)}, ${category.fileCount.toLocaleString()} files`)
  }

  if (analysis.candidateNotes.length > 0) {
    lines.push('', 'Known package notes:')
    for (const note of analysis.candidateNotes) {
      lines.push(`- ${note.packageName} [${note.risk}]: ${note.note}`)
    }
  }

  if (analysis.unmanagedEntries.fileCount > 0) {
    lines.push(
      '',
      `Unmanaged entries: ${analysis.unmanagedEntries.fileCount.toLocaleString()} files, ${formatBytes(analysis.unmanagedEntries.uncompressedBytes)}`,
    )
  }

  return `${lines.join('\n')}\n`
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
