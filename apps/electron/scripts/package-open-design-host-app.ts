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
}

interface PackageResult {
  archivePath: string
  catalogPath: string
  sha256: string
  sizeBytes: number
  fileCount: number
  expectedRootMarkers: string[]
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
    ...result,
  }, null, 2))
}

function parseArgs(args: string[]): CliOptions {
  let openDesignRoot = process.env.PROMA_OPEN_DESIGN_ROOT?.trim() || defaultOpenDesignRoot
  let outDir = process.env.PROMA_OPEN_DESIGN_PACKAGE_OUT_DIR?.trim() || defaultOutDir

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
    if (arg === '--help' || arg === '-h') {
      printHelp()
      process.exit(0)
    }
    throw new Error(`Unknown argument: ${arg}`)
  }

  return {
    openDesignRoot: path.resolve(openDesignRoot),
    outDir: path.resolve(outDir),
  }
}

function printHelp(): void {
  console.log([
    'Usage: bun run scripts/package-open-design-host-app.ts [--open-design-root <path>] [--out-dir <path>]',
    '',
    'Creates a source-layout OpenDesign Host App package zip and catalog JSON.',
    'The output is useful for installer/catalog validation, but is not standalone until dependency bundling is solved.',
  ].join('\n'))
}

function createOpenDesignPackage(options: CliOptions): PackageResult {
  assertOpenDesignRoot(options.openDesignRoot)
  assertRequiredArtifacts(options.openDesignRoot)
  mkdirSync(options.outDir, { recursive: true })

  const archivePath = path.join(options.outDir, 'open-design-source-layout.zip')
  const catalogPath = path.join(options.outDir, 'host-app-catalog.open-design.json')
  const zip = new AdmZip()
  let fileCount = 0

  for (const file of OPEN_DESIGN_PACKAGE_FILES) {
    if (addFileIfExists(zip, options.openDesignRoot, file)) fileCount += 1
  }
  for (const directory of OPEN_DESIGN_PACKAGE_DIRS) {
    fileCount += addDirectory(zip, options.openDesignRoot, directory)
  }

  zip.addFile('open-design/SIMULATOR_MODULE_PACKAGE.json', Buffer.from(JSON.stringify({
    schemaVersion: 'simulator-host-app-package-v0',
    id: 'open-design',
    mode: 'source-layout',
    dependencyMode: 'external-node-modules-required',
    createdAt: new Date().toISOString(),
    requiredArtifacts: OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS,
  }, null, 2), 'utf-8'))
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

  return {
    archivePath,
    catalogPath,
    sha256,
    sizeBytes,
    fileCount,
    expectedRootMarkers: EXPECTED_ROOT_MARKERS,
  }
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

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const content = `${JSON.stringify(value, null, 2)}\n`
  writeFileSync(filePath, content, 'utf-8')
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
