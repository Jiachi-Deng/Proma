#!/usr/bin/env bun
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import AdmZip from 'adm-zip'

interface CliOptions {
  id: string
  sourceRoot: string
  outDir: string
  binary: string
  name?: string
  version?: string
  platformArch?: string
  runtimeDirectoryName?: string
  archiveName?: string
  versionArgs?: string[]
}

interface RuntimePackResult {
  schemaVersion: 'host-app-runtime-pack-result-v0'
  id: string
  name?: string
  version: string
  platformArch: string
  runtimeDirectoryName: string
  runtimeRoot: string
  manifestPath: string
  archivePath: string
  sha256: string
  sizeBytes: number
  fileCount: number
  uncompressedBytes: number
  binaryRelativePath: string
  binaryPath: string
  pathPrefix: string
}

interface RuntimePackFile {
  sourcePath: string
  relativePath: string
  bytes: number
  mode: number
}

const RUNTIME_PACK_MANIFEST_FILE = 'RUNTIME_PACK_MANIFEST.json'
export const RUNTIME_VERSION_PROBE_TIMEOUT_MS = 15_000

function main(): void {
  const result = createRuntimePack(parseArgs(process.argv.slice(2)))
  console.log(JSON.stringify(result, null, 2))
}

export function createRuntimePack(options: CliOptions): RuntimePackResult {
  const id = normalizeIdentifier(options.id, 'id')
  const sourceRoot = path.resolve(normalizeRequiredOption(options.sourceRoot, 'source-root'))
  const outDir = path.resolve(normalizeRequiredOption(options.outDir, 'out-dir'))
  const runtimeDirectoryName = normalizeIdentifier(options.runtimeDirectoryName ?? id, 'runtime-directory-name')
  const platformArch = normalizePlatformArch(options.platformArch ?? `${process.platform}-${process.arch}`)
  const binary = normalizeRequiredOption(options.binary, 'binary')
  const name = options.name?.trim() || undefined
  const archiveName = options.archiveName?.trim() || `${runtimeDirectoryName}-${platformArch}.zip`
  const versionArgs = options.versionArgs?.length ? options.versionArgs : ['--version']

  if (!existsSync(sourceRoot) || !statSync(sourceRoot).isDirectory()) {
    throw new Error(`runtime source root does not exist: ${sourceRoot}`)
  }
  assertSafeSourceRoot(sourceRoot)

  const sourceRealPath = realpathSync(sourceRoot)
  const sourceBinary = resolveSourceBinary(sourceRoot, binary)
  const binaryRelativePath = normalizeRelativePath(path.relative(sourceRoot, sourceBinary))
  const version = options.version?.trim() || readRuntimeVersion(sourceBinary, versionArgs)
  if (!version) throw new Error(`runtime binary did not report a version: ${sourceBinary}`)

  const runtimeRoot = path.join(outDir, 'runtimes', runtimeDirectoryName, platformArch)
  const manifestPath = path.join(runtimeRoot, RUNTIME_PACK_MANIFEST_FILE)
  const archivePath = path.join(outDir, archiveName)
  if (isPathInside(runtimeRoot, sourceRealPath)) {
    throw new Error(`runtime output root must not be inside source root: ${runtimeRoot}`)
  }

  const sourceFiles = collectRuntimeFiles(sourceRoot, sourceRealPath)
  rmSync(runtimeRoot, { recursive: true, force: true })
  mkdirSync(runtimeRoot, { recursive: true })

  for (const file of sourceFiles) {
    const destinationPath = path.join(runtimeRoot, file.relativePath)
    mkdirSync(path.dirname(destinationPath), { recursive: true })
    copyFileSync(file.sourcePath, destinationPath)
    chmodSync(destinationPath, file.mode)
  }

  const manifest = omitUndefinedValues({
    schemaVersion: 'host-app-runtime-pack-v0',
    id,
    name,
    version,
    platformArch,
    runtimeDirectoryName,
    binaryRelativePath,
    createdAt: new Date().toISOString(),
    fileCount: sourceFiles.length,
    uncompressedBytes: sourceFiles.reduce((total, file) => total + file.bytes, 0),
  })
  writeJson(manifestPath, manifest)

  const packagedFiles = collectRuntimeFiles(runtimeRoot, realpathSync(runtimeRoot))
  const zip = new AdmZip()
  for (const file of packagedFiles) {
    const entryName = normalizeRelativePath(path.join('runtimes', runtimeDirectoryName, platformArch, file.relativePath))
    zip.addFile(entryName, readFileSync(file.sourcePath))
    const entry = zip.getEntry(entryName)
    if (entry) entry.attr = file.mode << 16
  }
  mkdirSync(path.dirname(archivePath), { recursive: true })
  zip.writeZip(archivePath)

  const binaryPath = path.join(runtimeRoot, binaryRelativePath)
  const pathPrefix = path.dirname(binaryPath)
  return {
    schemaVersion: 'host-app-runtime-pack-result-v0',
    id,
    ...(name ? { name } : {}),
    version,
    platformArch,
    runtimeDirectoryName,
    runtimeRoot,
    manifestPath,
    archivePath,
    sha256: sha256File(archivePath),
    sizeBytes: statSync(archivePath).size,
    fileCount: packagedFiles.length,
    uncompressedBytes: packagedFiles.reduce((total, file) => total + file.bytes, 0),
    binaryRelativePath,
    binaryPath,
    pathPrefix,
  }
}

function parseArgs(args: string[]): CliOptions {
  const values = new Map<string, string[]>()
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (!arg?.startsWith('--')) throw new Error(`unknown argument: ${String(arg)}`)
    const key = arg.slice(2)
    const value = args[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`missing value for --${key}`)
    values.set(key, [...(values.get(key) ?? []), value])
    index += 1
  }

  return {
    id: readSingleValue(values, 'id') ?? '',
    name: readSingleValue(values, 'name'),
    sourceRoot: readSingleValue(values, 'source-root') ?? '',
    outDir: readSingleValue(values, 'out-dir') ?? '',
    binary: readSingleValue(values, 'binary') ?? '',
    version: readSingleValue(values, 'version'),
    platformArch: readSingleValue(values, 'platform-arch'),
    runtimeDirectoryName: readSingleValue(values, 'runtime-directory-name'),
    archiveName: readSingleValue(values, 'archive-name'),
    versionArgs: values.get('version-arg'),
  }
}

function readSingleValue(values: Map<string, string[]>, key: string): string | undefined {
  const entries = values.get(key)
  if (!entries || entries.length === 0) return undefined
  if (entries.length > 1) throw new Error(`--${key} must be provided once`)
  return entries[0]
}

function normalizeRequiredOption(value: string, name: string): string {
  const normalized = value.trim()
  if (!normalized) throw new Error(`--${name} is required`)
  return normalized
}

function normalizeIdentifier(value: string, name: string): string {
  const normalized = normalizeRequiredOption(value, name)
  if (!/^[a-zA-Z0-9._-]+$/.test(normalized)) throw new Error(`--${name} is invalid: ${normalized}`)
  return normalized
}

function normalizePlatformArch(value: string): string {
  const normalized = normalizeIdentifier(value, 'platform-arch')
  if (!normalized.includes('-')) throw new Error(`--platform-arch must include platform and arch: ${normalized}`)
  return normalized
}

function resolveSourceBinary(sourceRoot: string, binary: string): string {
  const normalizedBinary = normalizeRelativePath(binary)
  if (normalizedBinary.startsWith('../') || path.isAbsolute(normalizedBinary)) {
    throw new Error(`runtime binary must be relative to source root: ${binary}`)
  }
  const candidates = normalizedBinary.includes('/')
    ? [path.join(sourceRoot, normalizedBinary)]
    : [path.join(sourceRoot, normalizedBinary), path.join(sourceRoot, 'bin', normalizedBinary)]
  const found = candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile())
  if (!found) throw new Error(`runtime binary not found under source root: ${binary}`)
  return found
}

function readRuntimeVersion(binaryPath: string, versionArgs: readonly string[]): string {
  return execFileSync(binaryPath, [...versionArgs], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: RUNTIME_VERSION_PROBE_TIMEOUT_MS,
  }).trim()
}

function collectRuntimeFiles(rootDir: string, rootRealPath: string, relativeDir = ''): RuntimePackFile[] {
  const dirPath = path.join(rootDir, relativeDir)
  const entries = readdirSync(dirPath, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
  const files: RuntimePackFile[] = []

  for (const entry of entries) {
    const relativePath = normalizeRelativePath(path.join(relativeDir, entry.name))
    const sourcePath = path.join(rootDir, relativePath)
    const lstat = lstatSync(sourcePath)
    if (lstat.isDirectory()) {
      files.push(...collectRuntimeFiles(rootDir, rootRealPath, relativePath))
      continue
    }

    const realPath = realpathSync(sourcePath)
    if (!isPathInside(realPath, rootRealPath)) {
      throw new Error(`runtime pack symlink escapes source root: ${relativePath}`)
    }
    const realStat = statSync(realPath)
    if (!realStat.isFile()) {
      throw new Error(`runtime pack entry is not a file: ${relativePath}`)
    }
    files.push({
      sourcePath: realPath,
      relativePath,
      bytes: realStat.size,
      mode: realStat.mode & 0o777,
    })
  }

  return files
}

function assertSafeSourceRoot(sourceRoot: string): void {
  const resolved = path.resolve(sourceRoot)
  const unsafeRoots = new Set([
    path.parse(resolved).root,
    path.resolve('/usr'),
    path.resolve('/usr/local'),
    path.resolve('/opt'),
    path.resolve('/opt/homebrew'),
  ])
  if (unsafeRoots.has(resolved)) {
    throw new Error(`refusing broad runtime source root: ${resolved}`)
  }
}

function isPathInside(childPath: string, parentPath: string): boolean {
  const relative = path.relative(path.resolve(parentPath), path.resolve(childPath))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function normalizeRelativePath(value: string): string {
  return value.split(path.sep).join('/')
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8')
}

function omitUndefinedValues(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, entryValue]) => entryValue !== undefined))
}

if (import.meta.main) main()
