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

const CODEX_VERSION = '0.139.0'
const CODEX_PROTOCOL_VERSION = '0.139.0-stable'
const CODEX_ADAPTER_VERSION = '1'
const CODEX_PLATFORM = 'darwin'
const CODEX_ARCH = 'arm64'
const CODEX_TARGET = 'aarch64-apple-darwin'
const CODEX_VARIANT = 'codex'
const CODEX_LAYOUT_VERSION = 1
const CODEX_LICENSE_SPDX = 'Apache-2.0'
const VERSION_PROBE_TIMEOUT_MS = 15_000
const ZIP_EPOCH = new Date('1980-01-01T00:00:00.000Z')
const RESERVED_PACK_FILES = new Set(['LICENSE', 'PROVENANCE.json', 'RUNTIME_MANIFEST.json'])

interface CliOptions {
  vendorRoot: string
  licensePath: string
  sourceArtifact: string
  sourceArtifactSha256: string
  sourceUrl: string
  outDir: string
  archiveName?: string
}

interface CodexPackageLayout {
  layoutVersion: number
  version: string
  target: string
  variant: string
  entrypoint: string
  resourcesDir: string
  pathDir: string
}

interface RuntimeFile {
  sourcePath: string
  relativePath: string
  sizeBytes: number
  mode: number
  sha256: string
}

interface RuntimeManifest {
  schemaVersion: 'simulator-codex-runtime-pack-v1'
  runtime: {
    kind: 'codex-app-server'
    version: typeof CODEX_VERSION
    protocolVersion: typeof CODEX_PROTOCOL_VERSION
    adapterVersion: typeof CODEX_ADAPTER_VERSION
    platform: typeof CODEX_PLATFORM
    arch: typeof CODEX_ARCH
    target: typeof CODEX_TARGET
  }
  entrypoint: string
  packageLayout: CodexPackageLayout
  license: {
    spdx: typeof CODEX_LICENSE_SPDX
    path: 'LICENSE'
    sha256: string
  }
  payloadFiles: Array<{
    path: string
    sizeBytes: number
    mode: string
    sha256: string
  }>
}

interface RuntimeProvenance {
  schemaVersion: 'simulator-runtime-provenance-v1'
  upstream: {
    owner: 'openai'
    project: 'codex'
    package: '@openai/codex'
    version: typeof CODEX_VERSION
    sourceUrl: string
    sourceArtifactSha256: string
  }
  packager: {
    name: 'Proma Codex runtime packager'
    formatVersion: 1
  }
  entrypointSha256: string
}

export interface CodexRuntimePackResult {
  schemaVersion: 'simulator-codex-runtime-pack-result-v1'
  version: typeof CODEX_VERSION
  protocolVersion: typeof CODEX_PROTOCOL_VERSION
  adapterVersion: typeof CODEX_ADAPTER_VERSION
  platform: typeof CODEX_PLATFORM
  arch: typeof CODEX_ARCH
  runtimeRoot: string
  archivePath: string
  archiveSha256: string
  sizeBytes: number
  entrypoint: string
  entrypointSha256: string
  manifestSha256: string
  provenanceSha256: string
  payloadFileCount: number
  payloadBytes: number
}

function main(): void {
  const result = createCodexRuntimePack(parseArgs(process.argv.slice(2)))
  console.log(JSON.stringify(result, null, 2))
}

export function createCodexRuntimePack(options: CliOptions): CodexRuntimePackResult {
  const vendorRoot = resolveExistingDirectory(options.vendorRoot, 'vendor-root')
  const licensePath = resolveExistingFile(options.licensePath, 'license')
  const sourceArtifact = resolveExistingFile(options.sourceArtifact, 'source-artifact')
  const sourceArtifactSha256 = normalizeSha256(options.sourceArtifactSha256, 'source-artifact-sha256')
  const sourceUrl = normalizeHttpsUrl(options.sourceUrl)
  const outDir = path.resolve(normalizeRequired(options.outDir, 'out-dir'))
  const archiveName = normalizeArchiveName(options.archiveName ?? `codex-${CODEX_VERSION}-darwin-arm64.zip`)

  if (sha256File(sourceArtifact) !== sourceArtifactSha256) {
    throw new Error('source artifact sha256 mismatch')
  }
  if (isPathInside(sourceArtifact, vendorRoot)) {
    throw new Error('source artifact must not be inside the vendor root')
  }

  const packageLayoutPath = path.join(vendorRoot, 'codex-package.json')
  const packageLayout = readPackageLayout(packageLayoutPath)
  assertExpectedPackageLayout(packageLayout)
  const entrypointPath = resolveLayoutPath(vendorRoot, packageLayout.entrypoint, 'entrypoint')
  if ((statSync(entrypointPath).mode & 0o111) === 0) {
    throw new Error('Codex package entrypoint is not executable')
  }
  resolveLayoutPath(vendorRoot, packageLayout.resourcesDir, 'resourcesDir', true)
  resolveLayoutPath(vendorRoot, packageLayout.pathDir, 'pathDir', true)
  assertRuntimeVersion(entrypointPath)

  const runtimeRoot = path.join(outDir, 'codex-runtime')
  if (isPathInside(runtimeRoot, vendorRoot) || isPathInside(vendorRoot, runtimeRoot)) {
    throw new Error('runtime output and vendor source roots must not overlap')
  }

  const vendorFiles = collectFiles(vendorRoot)
  const reservedFile = vendorFiles.find((file) => RESERVED_PACK_FILES.has(file.relativePath))
  if (reservedFile) throw new Error(`Codex vendor payload uses reserved pack path: ${reservedFile.relativePath}`)
  const licenseFile: RuntimeFile = {
    sourcePath: licensePath,
    relativePath: 'LICENSE',
    sizeBytes: statSync(licensePath).size,
    mode: 0o644,
    sha256: sha256File(licensePath),
  }
  const payloadFiles = [...vendorFiles, licenseFile]
    .sort((left, right) => comparePaths(left.relativePath, right.relativePath))

  rmSync(runtimeRoot, { recursive: true, force: true })
  mkdirSync(runtimeRoot, { recursive: true })
  for (const file of payloadFiles) {
    const destination = path.join(runtimeRoot, file.relativePath)
    mkdirSync(path.dirname(destination), { recursive: true })
    copyFileSync(file.sourcePath, destination)
    chmodSync(destination, file.mode)
  }

  const manifest: RuntimeManifest = {
    schemaVersion: 'simulator-codex-runtime-pack-v1',
    runtime: {
      kind: 'codex-app-server',
      version: CODEX_VERSION,
      protocolVersion: CODEX_PROTOCOL_VERSION,
      adapterVersion: CODEX_ADAPTER_VERSION,
      platform: CODEX_PLATFORM,
      arch: CODEX_ARCH,
      target: CODEX_TARGET,
    },
    entrypoint: packageLayout.entrypoint,
    packageLayout,
    license: {
      spdx: CODEX_LICENSE_SPDX,
      path: 'LICENSE',
      sha256: licenseFile.sha256,
    },
    payloadFiles: payloadFiles.map((file) => ({
      path: file.relativePath,
      sizeBytes: file.sizeBytes,
      mode: `0${file.mode.toString(8).padStart(3, '0')}`,
      sha256: file.sha256,
    })),
  }
  const provenance: RuntimeProvenance = {
    schemaVersion: 'simulator-runtime-provenance-v1',
    upstream: {
      owner: 'openai',
      project: 'codex',
      package: '@openai/codex',
      version: CODEX_VERSION,
      sourceUrl,
      sourceArtifactSha256,
    },
    packager: {
      name: 'Proma Codex runtime packager',
      formatVersion: 1,
    },
    entrypointSha256: sha256File(path.join(runtimeRoot, packageLayout.entrypoint)),
  }
  const manifestPath = path.join(runtimeRoot, 'RUNTIME_MANIFEST.json')
  const provenancePath = path.join(runtimeRoot, 'PROVENANCE.json')
  writeJson(manifestPath, manifest)
  writeJson(provenancePath, provenance)

  const archivePath = path.join(outDir, archiveName)
  mkdirSync(outDir, { recursive: true })
  writeDeterministicZip(runtimeRoot, archivePath)

  return {
    schemaVersion: 'simulator-codex-runtime-pack-result-v1',
    version: CODEX_VERSION,
    protocolVersion: CODEX_PROTOCOL_VERSION,
    adapterVersion: CODEX_ADAPTER_VERSION,
    platform: CODEX_PLATFORM,
    arch: CODEX_ARCH,
    runtimeRoot,
    archivePath,
    archiveSha256: sha256File(archivePath),
    sizeBytes: statSync(archivePath).size,
    entrypoint: packageLayout.entrypoint,
    entrypointSha256: provenance.entrypointSha256,
    manifestSha256: sha256File(manifestPath),
    provenanceSha256: sha256File(provenancePath),
    payloadFileCount: payloadFiles.length,
    payloadBytes: payloadFiles.reduce((total, file) => total + file.sizeBytes, 0),
  }
}

function parseArgs(args: string[]): CliOptions {
  const allowed = new Set([
    'vendor-root',
    'license',
    'source-artifact',
    'source-artifact-sha256',
    'source-url',
    'out-dir',
    'archive-name',
  ])
  const values = new Map<string, string>()
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (!arg?.startsWith('--')) throw new Error(`unknown argument: ${String(arg)}`)
    const key = arg.slice(2)
    if (!allowed.has(key)) throw new Error(`unknown argument: --${key}`)
    if (values.has(key)) throw new Error(`--${key} must be provided once`)
    const value = args[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`missing value for --${key}`)
    values.set(key, value)
    index += 1
  }
  return {
    vendorRoot: values.get('vendor-root') ?? '',
    licensePath: values.get('license') ?? '',
    sourceArtifact: values.get('source-artifact') ?? '',
    sourceArtifactSha256: values.get('source-artifact-sha256') ?? '',
    sourceUrl: values.get('source-url') ?? '',
    outDir: values.get('out-dir') ?? '',
    archiveName: values.get('archive-name'),
  }
}

function readPackageLayout(filePath: string): CodexPackageLayout {
  if (!existsSync(filePath)) throw new Error(`Codex package layout is missing: ${filePath}`)
  const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as Partial<CodexPackageLayout>
  const fields: Array<keyof CodexPackageLayout> = [
    'layoutVersion',
    'version',
    'target',
    'variant',
    'entrypoint',
    'resourcesDir',
    'pathDir',
  ]
  for (const field of fields) {
    if (parsed[field] === undefined) throw new Error(`Codex package layout is missing ${field}`)
  }
  return parsed as CodexPackageLayout
}

function assertExpectedPackageLayout(layout: CodexPackageLayout): void {
  const expected: Partial<CodexPackageLayout> = {
    layoutVersion: CODEX_LAYOUT_VERSION,
    version: CODEX_VERSION,
    target: CODEX_TARGET,
    variant: CODEX_VARIANT,
  }
  for (const [field, value] of Object.entries(expected)) {
    if (layout[field as keyof CodexPackageLayout] !== value) {
      throw new Error(`unsupported Codex package ${field}: ${String(layout[field as keyof CodexPackageLayout])}`)
    }
  }
}

function resolveLayoutPath(root: string, relativePath: string, field: string, directory = false): string {
  const normalized = normalizeRelativePath(relativePath, field)
  const candidate = path.join(root, normalized)
  if (!existsSync(candidate)) throw new Error(`Codex package ${field} is missing: ${normalized}`)
  const candidateRealPath = realpathSync(candidate)
  if (!isPathInside(candidateRealPath, root)) throw new Error(`Codex package ${field} escapes vendor root`)
  const stat = statSync(candidateRealPath)
  if (directory ? !stat.isDirectory() : !stat.isFile()) {
    throw new Error(`Codex package ${field} has the wrong file type`)
  }
  return candidateRealPath
}

function collectFiles(root: string, relativeDir = ''): RuntimeFile[] {
  const files: RuntimeFile[] = []
  for (const entry of readdirSync(path.join(root, relativeDir), { withFileTypes: true })
    .sort((left, right) => comparePaths(left.name, right.name))) {
    const relativePath = normalizeRelativePath(path.join(relativeDir, entry.name), 'payload path')
    const sourcePath = path.join(root, relativePath)
    const lstat = lstatSync(sourcePath)
    if (lstat.isSymbolicLink()) throw new Error(`Codex runtime payload must not contain symlinks: ${relativePath}`)
    if (lstat.isDirectory()) {
      files.push(...collectFiles(root, relativePath))
      continue
    }
    if (!lstat.isFile()) throw new Error(`Codex runtime payload entry is not a file: ${relativePath}`)
    files.push({
      sourcePath,
      relativePath,
      sizeBytes: lstat.size,
      mode: lstat.mode & 0o777,
      sha256: sha256File(sourcePath),
    })
  }
  return files
}

function writeDeterministicZip(runtimeRoot: string, archivePath: string): void {
  const zip = new AdmZip(undefined, { noSort: true })
  for (const file of collectFiles(runtimeRoot)) {
    const entry = zip.addFile(file.relativePath, readFileSync(file.sourcePath), '', file.mode << 16)
    entry.attr = file.mode << 16
    entry.header.time = ZIP_EPOCH
  }
  rmSync(archivePath, { force: true })
  zip.writeZip(archivePath)
}

function assertRuntimeVersion(entrypointPath: string): void {
  const output = execFileSync(entrypointPath, ['--version'], {
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: VERSION_PROBE_TIMEOUT_MS,
  }).trim()
  if (output !== `codex-cli ${CODEX_VERSION}`) {
    throw new Error(`unsupported Codex binary version: ${output || '<empty>'}`)
  }
}

function resolveExistingDirectory(value: string, name: string): string {
  const resolved = path.resolve(normalizeRequired(value, name))
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new Error(`--${name} must reference an existing directory`)
  }
  return realpathSync(resolved)
}

function resolveExistingFile(value: string, name: string): string {
  const resolved = path.resolve(normalizeRequired(value, name))
  if (!existsSync(resolved) || !statSync(resolved).isFile()) {
    throw new Error(`--${name} must reference an existing file`)
  }
  return realpathSync(resolved)
}

function normalizeRequired(value: string, name: string): string {
  const normalized = value.trim()
  if (!normalized) throw new Error(`--${name} is required`)
  return normalized
}

function normalizeRelativePath(value: string, field: string): string {
  const normalized = value.replaceAll('\\', '/')
  if (!normalized || path.posix.isAbsolute(normalized)) throw new Error(`${field} must be a relative path`)
  const clean = path.posix.normalize(normalized)
  if (clean === '..' || clean.startsWith('../')) throw new Error(`${field} escapes vendor root`)
  return clean
}

function normalizeArchiveName(value: string): string {
  const normalized = normalizeRequired(value, 'archive-name')
  if (!/^[a-zA-Z0-9._-]+\.zip$/.test(normalized)) {
    throw new Error(`--archive-name must be a simple zip file name: ${normalized}`)
  }
  return normalized
}

function normalizeSha256(value: string, name: string): string {
  const normalized = normalizeRequired(value, name).toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(normalized)) throw new Error(`--${name} must be a 64 character hex digest`)
  return normalized
}

function normalizeHttpsUrl(value: string): string {
  const normalized = normalizeRequired(value, 'source-url')
  const parsed = new URL(normalized)
  if (parsed.protocol !== 'https:') throw new Error('--source-url must use https')
  return parsed.toString()
}

function isPathInside(childPath: string, parentPath: string): boolean {
  const relative = path.relative(path.resolve(parentPath), path.resolve(childPath))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function writeJson(filePath: string, value: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8')
}

if (import.meta.main) main()
