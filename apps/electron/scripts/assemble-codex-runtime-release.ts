#!/usr/bin/env bun

import { createHash } from 'node:crypto'
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import AdmZip from 'adm-zip'
import {
  CODEX_RUNTIME_ARTIFACT_COMPATIBILITY,
  CODEX_RUNTIME_RELEASE_KEY_ID,
  parseRuntimeArtifactCatalog,
  type RuntimeArtifactCatalog,
} from '../src/main/lib/agent-runtimes/codex/artifacts'

const CATALOG_FILE_NAME = 'runtime-artifact-catalog-v1.json'
const ARCHIVE_FILE_NAME = 'codex-0.139.0-darwin-arm64.zip'
const SIGNATURE_FILE_NAME = `${ARCHIVE_FILE_NAME}.sig`

interface CodexRuntimePackResult {
  schemaVersion: 'simulator-codex-runtime-pack-result-v1'
  version: '0.139.0'
  protocolVersion: '0.139.0-stable'
  adapterVersion: '1'
  platform: 'darwin'
  arch: 'arm64'
  archivePath: string
  archiveSha256: string
  sizeBytes: number
  entrypoint: 'bin/codex'
}

export interface AssembleCodexRuntimeReleaseOptions {
  packResultPath: string
  outDir: string
  baseUrl: string
  sourceRepository: string
  sourceRevision: string
}

export interface CodexRuntimeReleaseAssembly {
  schemaVersion: 'codex-runtime-release-assembly-v1'
  catalogPath: string
  archivePath: string
  signaturePath: string
  archiveSha256: string
  archiveSizeBytes: number
  catalog: RuntimeArtifactCatalog
}

export function assembleCodexRuntimeRelease(
  options: AssembleCodexRuntimeReleaseOptions,
): CodexRuntimeReleaseAssembly {
  const packResultPath = requireRegularFile(options.packResultPath, 'pack-result')
  const packResult = parsePackResult(readFileSync(packResultPath, 'utf-8'))
  const sourceArchivePath = requireRegularFile(packResult.archivePath, 'pack result archive')
  const archiveSha256 = sha256File(sourceArchivePath)
  const archiveSizeBytes = statSync(sourceArchivePath).size

  if (archiveSha256 !== packResult.archiveSha256) {
    throw new Error('Pack result archive SHA-256 does not match the archive bytes')
  }
  if (archiveSizeBytes !== packResult.sizeBytes) {
    throw new Error('Pack result archive size does not match the archive bytes')
  }
  assertPackArchiveMetadata(sourceArchivePath)

  const outDir = prepareEmptyOutputDirectory(options.outDir)
  const baseUrl = normalizeHttpsDirectoryUrl(options.baseUrl, 'base-url')
  const sourceRepository = normalizeHttpsUrl(options.sourceRepository, 'source-repository')
  const sourceRevision = requireSourceRevision(options.sourceRevision)
  const archivePath = path.join(outDir, ARCHIVE_FILE_NAME)
  const catalogPath = path.join(outDir, CATALOG_FILE_NAME)
  const signaturePath = path.join(outDir, SIGNATURE_FILE_NAME)

  copyFileSync(sourceArchivePath, archivePath, constants.COPYFILE_EXCL)
  const catalog = parseRuntimeArtifactCatalog({
    schemaVersion: 'runtime-artifact-catalog-v1',
    artifacts: [{
      runtimeId: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeId,
      runtimeVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeVersion,
      protocolVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.protocolVersion,
      adapterVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.adapterVersion,
      platform: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.platform,
      archiveUrl: new URL(ARCHIVE_FILE_NAME, baseUrl).toString(),
      archiveType: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.archiveType,
      sha256: archiveSha256,
      sizeBytes: archiveSizeBytes,
      entrypoint: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.entrypoint,
      detachedSignature: {
        algorithm: 'ed25519',
        keyId: CODEX_RUNTIME_RELEASE_KEY_ID,
        url: new URL(SIGNATURE_FILE_NAME, baseUrl).toString(),
      },
      provenance: {
        path: 'PROVENANCE.json',
        sourceRepository,
        sourceRevision,
      },
      license: {
        path: 'LICENSE',
        spdxId: 'Apache-2.0',
      },
    }],
  })
  writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`, {
    encoding: 'utf-8',
    flag: 'wx',
    mode: 0o644,
  })

  return {
    schemaVersion: 'codex-runtime-release-assembly-v1',
    catalogPath,
    archivePath,
    signaturePath,
    archiveSha256,
    archiveSizeBytes,
    catalog,
  }
}

function parsePackResult(content: string): CodexRuntimePackResult {
  let value: unknown
  try {
    value = JSON.parse(content) as unknown
  } catch (error) {
    throw new Error('Codex runtime pack result JSON is malformed', { cause: error })
  }
  if (!isRecord(value)) throw new Error('Codex runtime pack result must be an object')

  const expected = {
    schemaVersion: 'simulator-codex-runtime-pack-result-v1',
    version: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeVersion,
    protocolVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.protocolVersion,
    adapterVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.adapterVersion,
    platform: 'darwin',
    arch: 'arm64',
    entrypoint: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.entrypoint,
  } as const
  for (const [field, expectedValue] of Object.entries(expected)) {
    if (value[field] !== expectedValue) {
      throw new Error(`Codex runtime pack result ${field} must be ${expectedValue}`)
    }
  }
  if (typeof value.archivePath !== 'string' || value.archivePath.trim().length === 0) {
    throw new Error('Codex runtime pack result archivePath must be a non-empty path')
  }
  if (typeof value.archiveSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.archiveSha256)) {
    throw new Error('Codex runtime pack result archiveSha256 must be a lowercase SHA-256 digest')
  }
  if (!Number.isSafeInteger(value.sizeBytes) || (value.sizeBytes as number) <= 0) {
    throw new Error('Codex runtime pack result sizeBytes must be a positive safe integer')
  }
  return value as unknown as CodexRuntimePackResult
}

function assertPackArchiveMetadata(archivePath: string): void {
  const zip = new AdmZip(archivePath)
  const manifest = readZipJson(zip, 'RUNTIME_MANIFEST.json')
  const provenance = readZipJson(zip, 'PROVENANCE.json')
  const license = zip.getEntry('LICENSE')
  if (!license || license.isDirectory) throw new Error('Codex runtime archive LICENSE is missing')

  if (manifest.schemaVersion !== 'simulator-codex-runtime-pack-v1') {
    throw new Error('Codex runtime archive manifest schemaVersion is invalid')
  }
  if (!isRecord(manifest.runtime)) throw new Error('Codex runtime archive manifest runtime is invalid')
  const runtime = manifest.runtime
  const expectedRuntime = {
    kind: 'codex-app-server',
    version: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeVersion,
    protocolVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.protocolVersion,
    adapterVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.adapterVersion,
    platform: 'darwin',
    arch: 'arm64',
    target: 'aarch64-apple-darwin',
  } as const
  for (const [field, expectedValue] of Object.entries(expectedRuntime)) {
    if (runtime[field] !== expectedValue) {
      throw new Error(`Codex runtime archive manifest runtime.${field} must be ${expectedValue}`)
    }
  }
  if (manifest.entrypoint !== CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.entrypoint) {
    throw new Error('Codex runtime archive manifest entrypoint is invalid')
  }
  if (provenance.schemaVersion !== 'simulator-runtime-provenance-v1') {
    throw new Error('Codex runtime archive provenance schemaVersion is invalid')
  }
  if (!isRecord(provenance.upstream)
    || provenance.upstream.package !== '@openai/codex'
    || provenance.upstream.version !== CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeVersion) {
    throw new Error('Codex runtime archive upstream provenance is invalid')
  }
}

function readZipJson(zip: AdmZip, entryName: string): Record<string, unknown> {
  const entries = zip.getEntries().filter((entry) => entry.entryName === entryName)
  if (entries.length !== 1 || entries[0]!.isDirectory) {
    throw new Error(`Codex runtime archive ${entryName} must appear exactly once`)
  }
  try {
    const value = JSON.parse(entries[0]!.getData().toString('utf-8')) as unknown
    if (!isRecord(value)) throw new Error('not an object')
    return value
  } catch (error) {
    throw new Error(`Codex runtime archive ${entryName} is malformed`, { cause: error })
  }
}

function prepareEmptyOutputDirectory(value: string): string {
  const outDir = path.resolve(requireValue(value, 'out-dir'))
  if (existsSync(outDir)) {
    const metadata = lstatSync(outDir)
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error('--out-dir must reference a real directory')
    }
    if (readdirSync(outDir).length > 0) {
      throw new Error('--out-dir must be empty to prevent release asset overwrite')
    }
  } else {
    mkdirSync(outDir, { recursive: true, mode: 0o755 })
  }
  return outDir
}

function requireRegularFile(value: string, label: string): string {
  const filePath = path.resolve(requireValue(value, label))
  const metadata = lstatSync(filePath)
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`${label} must reference a regular file`)
  }
  return filePath
}

function normalizeHttpsDirectoryUrl(value: string, label: string): string {
  const url = new URL(normalizeHttpsUrl(value, label))
  if (url.search) throw new Error(`--${label} must not contain a query`)
  if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`
  return url.toString()
}

function normalizeHttpsUrl(value: string, label: string): string {
  const normalized = requireValue(value, label)
  let url: URL
  try {
    url = new URL(normalized)
  } catch (error) {
    throw new Error(`--${label} must be an absolute URL`, { cause: error })
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new Error(`--${label} must be an HTTPS URL without credentials or a fragment`)
  }
  return url.toString()
}

function requireSourceRevision(value: string): string {
  const revision = requireValue(value, 'source-revision')
  if (!/^[a-f0-9]{40}$/.test(revision)) {
    throw new Error('--source-revision must be a full lowercase Git commit SHA')
  }
  return revision
}

function requireValue(value: string, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value !== value.trim()) {
    throw new Error(`--${label} is required without surrounding whitespace`)
  }
  return value
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseArgs(args: string[]): AssembleCodexRuntimeReleaseOptions {
  const allowed = new Set([
    'pack-result',
    'out-dir',
    'base-url',
    'source-repository',
    'source-revision',
  ])
  const values = new Map<string, string>()
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (!argument?.startsWith('--')) throw new Error(`Unknown argument: ${String(argument)}`)
    const key = argument.slice(2)
    if (!allowed.has(key)) throw new Error(`Unknown argument: --${key}`)
    if (values.has(key)) throw new Error(`--${key} must be provided once`)
    const value = args[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`Missing value for --${key}`)
    values.set(key, value)
    index += 1
  }
  return {
    packResultPath: values.get('pack-result') ?? '',
    outDir: values.get('out-dir') ?? '',
    baseUrl: values.get('base-url') ?? '',
    sourceRepository: values.get('source-repository') ?? '',
    sourceRevision: values.get('source-revision') ?? '',
  }
}

if (import.meta.main) {
  console.log(JSON.stringify(assembleCodexRuntimeRelease(parseArgs(process.argv.slice(2))), null, 2))
}
