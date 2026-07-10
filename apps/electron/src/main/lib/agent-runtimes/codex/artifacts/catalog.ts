import { fileURLToPath } from 'node:url'
import { CODEX_APP_SERVER_PROTOCOL } from '../protocol-metadata'

export const RUNTIME_ARTIFACT_CATALOG_SCHEMA_VERSION = 'runtime-artifact-catalog-v1' as const
export const MAX_CODEX_RUNTIME_ARCHIVE_BYTES = 512 * 1024 * 1024

export const CODEX_RUNTIME_ARTIFACT_COMPATIBILITY = Object.freeze({
  runtimeId: 'codex',
  runtimeVersion: CODEX_APP_SERVER_PROTOCOL.codexVersion,
  protocolVersion: CODEX_APP_SERVER_PROTOCOL.protocolVersion,
  adapterVersion: CODEX_APP_SERVER_PROTOCOL.adapterVersion,
  platform: 'darwin-arm64',
  archiveType: 'zip',
  entrypoint: 'bin/codex',
  runtimeManifestPath: 'RUNTIME_MANIFEST.json',
  provenancePath: 'PROVENANCE.json',
  licensePath: 'LICENSE',
} as const)

export type CodexRuntimeId = typeof CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeId
export type CodexRuntimeVersion = typeof CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeVersion
export type CodexProtocolVersion = typeof CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.protocolVersion
export type CodexAdapterVersion = typeof CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.adapterVersion
export type CodexRuntimePlatform = typeof CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.platform

export interface RuntimeArtifactDetachedSignature {
  algorithm: 'ed25519'
  keyId: string
  url: string
}

export interface RuntimeArtifactProvenance {
  path: 'PROVENANCE.json'
  sourceRepository: string
  sourceRevision: string
}

export interface RuntimeArtifactLicense {
  path: 'LICENSE'
  spdxId: string
}

export interface RuntimeArtifactCatalogEntry {
  runtimeId: CodexRuntimeId
  runtimeVersion: CodexRuntimeVersion
  protocolVersion: CodexProtocolVersion
  adapterVersion: CodexAdapterVersion
  platform: CodexRuntimePlatform
  archiveUrl: string
  fallbackUrl?: string
  archiveType: 'zip'
  sha256: string
  sizeBytes: number
  entrypoint: 'bin/codex'
  detachedSignature: RuntimeArtifactDetachedSignature
  provenance: RuntimeArtifactProvenance
  license: RuntimeArtifactLicense
}

export interface RuntimeArtifactCatalog {
  schemaVersion: typeof RUNTIME_ARTIFACT_CATALOG_SCHEMA_VERSION
  artifacts: RuntimeArtifactCatalogEntry[]
}

const CATALOG_KEYS = ['schemaVersion', 'artifacts'] as const
const ENTRY_KEYS = [
  'runtimeId',
  'runtimeVersion',
  'protocolVersion',
  'adapterVersion',
  'platform',
  'archiveUrl',
  'fallbackUrl',
  'archiveType',
  'sha256',
  'sizeBytes',
  'entrypoint',
  'detachedSignature',
  'provenance',
  'license',
] as const
const SIGNATURE_KEYS = ['algorithm', 'keyId', 'url'] as const
const PROVENANCE_KEYS = ['path', 'sourceRepository', 'sourceRevision'] as const
const LICENSE_KEYS = ['path', 'spdxId'] as const

export function parseRuntimeArtifactCatalogJson(content: string): RuntimeArtifactCatalog {
  if (typeof content !== 'string' || content.trim().length === 0) {
    throw new Error('Runtime artifact catalog JSON must be a non-empty string')
  }

  let value: unknown
  try {
    value = JSON.parse(content) as unknown
  } catch (error) {
    throw new Error('Runtime artifact catalog JSON is malformed', { cause: error })
  }
  return parseRuntimeArtifactCatalog(value)
}

export function parseRuntimeArtifactCatalog(value: unknown): RuntimeArtifactCatalog {
  const catalog = requireRecord(value, 'catalog')
  assertExactKeys(catalog, CATALOG_KEYS, 'catalog')
  requireLiteral(
    catalog.schemaVersion,
    RUNTIME_ARTIFACT_CATALOG_SCHEMA_VERSION,
    'catalog.schemaVersion',
  )
  if (!Array.isArray(catalog.artifacts) || catalog.artifacts.length !== 1) {
    throw new Error('catalog.artifacts must contain exactly one compatible artifact')
  }

  return {
    schemaVersion: RUNTIME_ARTIFACT_CATALOG_SCHEMA_VERSION,
    artifacts: [parseRuntimeArtifactCatalogEntry(catalog.artifacts[0], 'catalog.artifacts[0]')],
  }
}

export function parseRuntimeArtifactCatalogEntry(
  value: unknown,
  field = 'artifact',
): RuntimeArtifactCatalogEntry {
  const entry = requireRecord(value, field)
  assertExactKeys(entry, ENTRY_KEYS, field)

  requireLiteral(entry.runtimeId, CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeId, `${field}.runtimeId`)
  requireLiteral(
    entry.runtimeVersion,
    CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeVersion,
    `${field}.runtimeVersion`,
  )
  requireLiteral(
    entry.protocolVersion,
    CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.protocolVersion,
    `${field}.protocolVersion`,
  )
  requireLiteral(
    entry.adapterVersion,
    CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.adapterVersion,
    `${field}.adapterVersion`,
  )
  requireLiteral(entry.platform, CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.platform, `${field}.platform`)
  requireLiteral(entry.archiveType, CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.archiveType, `${field}.archiveType`)
  requireLiteral(entry.entrypoint, CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.entrypoint, `${field}.entrypoint`)

  const archiveUrl = requireUrl(entry.archiveUrl, `${field}.archiveUrl`, true)
  const fallbackUrl = optionalUrl(entry.fallbackUrl, `${field}.fallbackUrl`, true)
  if (fallbackUrl === archiveUrl) {
    throw new Error(`${field}.fallbackUrl must differ from archiveUrl`)
  }

  return {
    runtimeId: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeId,
    runtimeVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeVersion,
    protocolVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.protocolVersion,
    adapterVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.adapterVersion,
    platform: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.platform,
    archiveUrl,
    ...(fallbackUrl ? { fallbackUrl } : {}),
    archiveType: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.archiveType,
    sha256: requireSha256(entry.sha256, `${field}.sha256`),
    sizeBytes: requireSize(entry.sizeBytes, `${field}.sizeBytes`),
    entrypoint: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.entrypoint,
    detachedSignature: parseDetachedSignature(entry.detachedSignature, `${field}.detachedSignature`),
    provenance: parseProvenance(entry.provenance, `${field}.provenance`),
    license: parseLicense(entry.license, `${field}.license`),
  }
}

export function selectCompatibleCodexRuntimeArtifact(
  catalog: RuntimeArtifactCatalog,
): RuntimeArtifactCatalogEntry {
  const parsed = parseRuntimeArtifactCatalog(catalog)
  return parsed.artifacts[0]!
}

function parseDetachedSignature(value: unknown, field: string): RuntimeArtifactDetachedSignature {
  const signature = requireRecord(value, field)
  assertExactKeys(signature, SIGNATURE_KEYS, field)
  requireLiteral(signature.algorithm, 'ed25519', `${field}.algorithm`)
  const keyId = requireNonEmptyString(signature.keyId, `${field}.keyId`, 200)
  if (!/^[A-Za-z0-9._:@/+\-=]+$/.test(keyId)) {
    throw new Error(`${field}.keyId contains unsupported characters`)
  }
  return {
    algorithm: 'ed25519',
    keyId,
    url: requireUrl(signature.url, `${field}.url`, true),
  }
}

function parseProvenance(value: unknown, field: string): RuntimeArtifactProvenance {
  const provenance = requireRecord(value, field)
  assertExactKeys(provenance, PROVENANCE_KEYS, field)
  requireLiteral(
    provenance.path,
    CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.provenancePath,
    `${field}.path`,
  )
  return {
    path: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.provenancePath,
    sourceRepository: requireUrl(provenance.sourceRepository, `${field}.sourceRepository`, false),
    sourceRevision: requireNonEmptyString(provenance.sourceRevision, `${field}.sourceRevision`, 200),
  }
}

function parseLicense(value: unknown, field: string): RuntimeArtifactLicense {
  const license = requireRecord(value, field)
  assertExactKeys(license, LICENSE_KEYS, field)
  requireLiteral(license.path, CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.licensePath, `${field}.path`)
  const spdxId = requireNonEmptyString(license.spdxId, `${field}.spdxId`, 100)
  if (!/^[A-Za-z0-9.+-]+$/.test(spdxId)) {
    throw new Error(`${field}.spdxId is malformed`)
  }
  return {
    path: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.licensePath,
    spdxId,
  }
}

function requireUrl(value: unknown, field: string, allowFile: boolean): string {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) {
    throw new Error(`${field} must be a non-empty URL without surrounding whitespace`)
  }

  let parsed: URL
  try {
    parsed = new URL(value)
  } catch (error) {
    throw new Error(`${field} must be an absolute URL`, { cause: error })
  }

  const allowedProtocols = allowFile ? new Set(['http:', 'https:', 'file:']) : new Set(['http:', 'https:'])
  if (!allowedProtocols.has(parsed.protocol)) {
    throw new Error(`${field} uses unsupported protocol ${parsed.protocol}`)
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${field} must not contain credentials`)
  }
  if (parsed.hash) {
    throw new Error(`${field} must not contain a fragment`)
  }
  if (parsed.protocol === 'file:') {
    if (parsed.search) throw new Error(`${field} file URL must not contain a query`)
    try {
      fileURLToPath(parsed)
    } catch (error) {
      throw new Error(`${field} file URL is invalid`, { cause: error })
    }
  }
  return parsed.toString()
}

function optionalUrl(value: unknown, field: string, allowFile: boolean): string | undefined {
  if (value == null) return undefined
  return requireUrl(value, field, allowFile)
}

function requireSha256(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new Error(`${field} must be a lowercase 64-character SHA-256 digest`)
  }
  return value
}

function requireSize(value: unknown, field: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > MAX_CODEX_RUNTIME_ARCHIVE_BYTES
  ) {
    throw new Error(`${field} must be a positive safe integer no greater than ${MAX_CODEX_RUNTIME_ARCHIVE_BYTES}`)
  }
  return value
}

function requireLiteral<T extends string>(value: unknown, expected: T, field: string): asserts value is T {
  if (value !== expected) {
    throw new Error(`${field} must be ${expected}`)
  }
}

function requireNonEmptyString(value: unknown, field: string, maxLength: number): string {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value !== value.trim() ||
    value.length > maxLength ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new Error(`${field} must be a non-empty string of at most ${maxLength} characters`)
  }
  return value
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${field} must be an object`)
  }
  return value as Record<string, unknown>
}

function assertExactKeys(
  value: Record<string, unknown>,
  allowedKeys: readonly string[],
  field: string,
): void {
  const allowed = new Set(allowedKeys)
  const unknownKeys = Object.keys(value).filter((key) => !allowed.has(key))
  if (unknownKeys.length > 0) {
    throw new Error(`${field} contains unknown field(s): ${unknownKeys.sort().join(', ')}`)
  }
}
