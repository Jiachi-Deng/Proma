import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'

interface CliOptions {
  openDesignRoot: string
  json: boolean
}

interface NextRuntimeInspection {
  schemaVersion: 'open-design-next-runtime-inspection-v0'
  openDesignRoot: string
  webRoot: string
  nextDir: string
  nextDirExists: boolean
  standaloneExists: boolean
  requiredServerFiles: {
    exists: boolean
    configOrigin: string | null
    output: string | null
    imagesUnoptimized: boolean | null
  }
  imagesManifest: {
    exists: boolean
    imagesUnoptimized: boolean | null
  }
  trace: {
    nftFileCount: number
    packages: Record<TracePackageKey, TracePackageInspection>
  }
  source: {
    scannedFileCount: number
    nextImageReferenceCount: number
    nextImageReferenceFiles: string[]
    nextImageRouteReferenceCount: number
    nextImageRouteReferenceFiles: string[]
  }
  decisions: {
    swcPruneReady: boolean
    swcReasons: string[]
    sharpPruneReady: boolean
    sharpReasons: string[]
  }
}

interface TracePackageInspection {
  present: boolean
  nftFileCount: number
  nftFiles: string[]
}

type TracePackageKey =
  | '@next/swc'
  | 'sharp'
  | '@img/sharp'
  | '@img/sharp-libvips'

const electronDir = path.resolve(import.meta.dir, '..')
const defaultOpenDesignRoot = path.resolve(electronDir, '..', '..', '..', 'open-design')
const TRACE_PACKAGES: Record<TracePackageKey, string[]> = {
  '@next/swc': ['@next/swc', '@next+swc'],
  sharp: ['/node_modules/sharp', 'node_modules/.pnpm/sharp@', '/sharp@'],
  '@img/sharp': ['@img/sharp', '@img+sharp'],
  '@img/sharp-libvips': ['@img/sharp-libvips', '@img+sharp-libvips', 'libvips'],
}

function main(): void {
  const options = parseArgs(process.argv.slice(2))
  const inspection = inspectOpenDesignNextRuntime(options.openDesignRoot)
  console.log(options.json ? JSON.stringify(inspection, null, 2) : formatTextReport(inspection))
}

export function inspectOpenDesignNextRuntime(openDesignRoot: string): NextRuntimeInspection {
  const resolvedOpenDesignRoot = path.resolve(openDesignRoot)
  const webRoot = path.join(resolvedOpenDesignRoot, 'apps', 'web')
  const nextDir = path.join(webRoot, '.next')
  const requiredServerFiles = inspectRequiredServerFiles(path.join(nextDir, 'required-server-files.json'))
  const imagesManifest = inspectImagesManifest(path.join(nextDir, 'images-manifest.json'))
  const trace = inspectTracePackages(nextDir)
  const source = inspectSourceReferences(webRoot)
  const decisions = createDecisions({
    standaloneExists: existsSync(path.join(nextDir, 'standalone')),
    requiredServerFiles,
    imagesManifest,
    trace,
    source,
  })

  return {
    schemaVersion: 'open-design-next-runtime-inspection-v0',
    openDesignRoot: resolvedOpenDesignRoot,
    webRoot,
    nextDir,
    nextDirExists: existsSync(nextDir),
    standaloneExists: existsSync(path.join(nextDir, 'standalone')),
    requiredServerFiles,
    imagesManifest,
    trace,
    source,
    decisions,
  }
}

function parseArgs(args: string[]): CliOptions {
  let openDesignRoot = defaultOpenDesignRoot
  let json = false
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--open-design-root') {
      const value = args[index + 1]
      if (!value || value.startsWith('--')) throw new Error('missing value for --open-design-root')
      openDesignRoot = value
      index += 1
      continue
    }
    if (arg === '--help' || arg === '-h') {
      printHelpAndExit()
    }
    throw new Error(`unknown argument: ${arg}`)
  }
  return { openDesignRoot, json }
}

function printHelpAndExit(): never {
  console.log([
    'Inspects OpenDesign Next runtime traces before pruning Next/SWC/sharp dependencies.',
    '',
    'Usage:',
    '  bun run scripts/inspect-open-design-next-runtime.ts [--open-design-root <path>] [--json]',
  ].join('\n'))
  process.exit(0)
}

function inspectRequiredServerFiles(filePath: string): NextRuntimeInspection['requiredServerFiles'] {
  if (!existsSync(filePath)) {
    return {
      exists: false,
      configOrigin: null,
      output: null,
      imagesUnoptimized: null,
    }
  }
  const value = readJson(filePath) as {
    config?: {
      configOrigin?: unknown
      output?: unknown
      images?: { unoptimized?: unknown }
    }
  }
  return {
    exists: true,
    configOrigin: typeof value.config?.configOrigin === 'string' ? value.config.configOrigin : null,
    output: typeof value.config?.output === 'string' ? value.config.output : null,
    imagesUnoptimized: typeof value.config?.images?.unoptimized === 'boolean'
      ? value.config.images.unoptimized
      : null,
  }
}

function inspectImagesManifest(filePath: string): NextRuntimeInspection['imagesManifest'] {
  if (!existsSync(filePath)) {
    return {
      exists: false,
      imagesUnoptimized: null,
    }
  }
  const value = readJson(filePath) as {
    images?: { unoptimized?: unknown }
  }
  return {
    exists: true,
    imagesUnoptimized: typeof value.images?.unoptimized === 'boolean' ? value.images.unoptimized : null,
  }
}

function inspectTracePackages(nextDir: string): NextRuntimeInspection['trace'] {
  const traceFiles = existsSync(nextDir) ? collectFiles(nextDir, (filePath) => filePath.endsWith('.nft.json')) : []
  const packages = Object.fromEntries(Object.entries(TRACE_PACKAGES).map(([packageName, needles]) => {
    const matches = traceFiles
      .filter((filePath) => traceFileContainsAny(filePath, needles))
      .map((filePath) => normalizePath(path.relative(nextDir, filePath)))
      .sort()
    return [packageName, {
      present: matches.length > 0,
      nftFileCount: matches.length,
      nftFiles: matches,
    }]
  })) as Record<TracePackageKey, TracePackageInspection>

  return {
    nftFileCount: traceFiles.length,
    packages,
  }
}

function inspectSourceReferences(webRoot: string): NextRuntimeInspection['source'] {
  const sourceRoots = ['src', 'app', 'pages']
    .map((relativePath) => path.join(webRoot, relativePath))
    .filter((sourceRoot) => existsSync(sourceRoot))
  const files = sourceRoots.flatMap((sourceRoot) => collectFiles(sourceRoot, isSourceFile))
  const nextImageReferenceFiles = files
    .filter((filePath) => /from\s+['"]next\/image['"]|import\s*\(\s*['"]next\/image['"]\s*\)|require\s*\(\s*['"]next\/image['"]\s*\)/u.test(readFileSync(filePath, 'utf-8')))
    .map((filePath) => normalizePath(path.relative(webRoot, filePath)))
    .sort()
  const nextImageRouteReferenceFiles = files
    .filter((filePath) => readFileSync(filePath, 'utf-8').includes('/_next/image'))
    .map((filePath) => normalizePath(path.relative(webRoot, filePath)))
    .sort()

  return {
    scannedFileCount: files.length,
    nextImageReferenceCount: nextImageReferenceFiles.length,
    nextImageReferenceFiles,
    nextImageRouteReferenceCount: nextImageRouteReferenceFiles.length,
    nextImageRouteReferenceFiles,
  }
}

function createDecisions(options: {
  standaloneExists: boolean
  requiredServerFiles: NextRuntimeInspection['requiredServerFiles']
  imagesManifest: NextRuntimeInspection['imagesManifest']
  trace: NextRuntimeInspection['trace']
  source: NextRuntimeInspection['source']
}): NextRuntimeInspection['decisions'] {
  const swcReasons: string[] = []
  if (!options.standaloneExists) swcReasons.push('No .next/standalone directory is present.')
  if (options.trace.packages['@next/swc'].present) swcReasons.push('Trace files still reference @next/swc packages.')
  if (options.requiredServerFiles.configOrigin === 'next.config.ts') {
    swcReasons.push('Server-mode runtime may still need SWC to transpile next.config.ts.')
  }

  const sharpReasons: string[] = []
  if (options.requiredServerFiles.imagesUnoptimized !== true || options.imagesManifest.imagesUnoptimized !== true) {
    sharpReasons.push('Next image optimizer is not explicitly disabled in required-server-files and images-manifest.')
  }
  if (options.source.nextImageReferenceCount > 0) sharpReasons.push('Source imports next/image.')
  if (options.source.nextImageRouteReferenceCount > 0) sharpReasons.push('Source references /_next/image.')
  if (options.trace.packages.sharp.present || options.trace.packages['@img/sharp'].present || options.trace.packages['@img/sharp-libvips'].present) {
    sharpReasons.push('Trace files still reference sharp or @img/sharp packages.')
  }

  return {
    swcPruneReady: swcReasons.length === 0,
    swcReasons,
    sharpPruneReady: sharpReasons.length === 0,
    sharpReasons,
  }
}

function traceFileContainsAny(filePath: string, needles: readonly string[]): boolean {
  const value = readJson(filePath) as { files?: unknown }
  const files = Array.isArray(value.files) ? value.files.filter((entry): entry is string => typeof entry === 'string') : []
  return files.some((entry) => needles.some((needle) => entry.includes(needle)))
}

function collectFiles(root: string, predicate: (filePath: string) => boolean): string[] {
  if (!existsSync(root)) return []
  const stats = statSync(root)
  if (stats.isFile()) return predicate(root) ? [root] : []
  if (!stats.isDirectory()) return []

  const files: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.next') continue
    const entryPath = path.join(root, entry.name)
    if (entry.isDirectory()) {
      files.push(...collectFiles(entryPath, predicate))
      continue
    }
    if (entry.isFile() && predicate(entryPath)) files.push(entryPath)
  }
  return files.sort()
}

function isSourceFile(filePath: string): boolean {
  return /\.(tsx?|jsx?|mts|cts)$/u.test(filePath)
}

function readJson(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, 'utf-8'))
}

function formatTextReport(inspection: NextRuntimeInspection): string {
  const lines = [
    'OpenDesign Next Runtime Inspection',
    '',
    `Root: ${inspection.openDesignRoot}`,
    `Next dir: ${inspection.nextDirExists ? 'present' : 'missing'}`,
    `Standalone: ${inspection.standaloneExists ? 'present' : 'missing'}`,
    `Required server files: ${inspection.requiredServerFiles.exists ? 'present' : 'missing'}`,
    `Config origin: ${inspection.requiredServerFiles.configOrigin ?? '(unknown)'}`,
    `Images unoptimized: required-server-files=${String(inspection.requiredServerFiles.imagesUnoptimized)}, images-manifest=${String(inspection.imagesManifest.imagesUnoptimized)}`,
    '',
    'Trace packages:',
  ]
  for (const [packageName, summary] of Object.entries(inspection.trace.packages)) {
    lines.push(`- ${packageName}: ${summary.present ? `present in ${summary.nftFileCount} trace(s)` : 'not present'}`)
  }
  lines.push(
    '',
    `Source next/image imports: ${inspection.source.nextImageReferenceCount}`,
    `Source /_next/image references: ${inspection.source.nextImageRouteReferenceCount}`,
    '',
    `SWC prune ready: ${inspection.decisions.swcPruneReady ? 'yes' : 'no'}`,
  )
  for (const reason of inspection.decisions.swcReasons) lines.push(`- ${reason}`)
  lines.push('', `Sharp prune ready: ${inspection.decisions.sharpPruneReady ? 'yes' : 'no'}`)
  for (const reason of inspection.decisions.sharpReasons) lines.push(`- ${reason}`)
  return `${lines.join('\n')}\n`
}

function normalizePath(value: string): string {
  return value.replace(/\\/gu, '/')
}

if (import.meta.main) {
  main()
}
