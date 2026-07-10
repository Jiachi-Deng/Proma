import { createHash, createPublicKey, verify } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  HostAppId,
  HostAppInstallationManifest,
  HostAppInstallSource,
  HostAppPackageDependency,
  HostAppPackageDependencyDelivery,
  HostAppResourceDependency,
  HostAppResourceMount,
  HostAppResourceMountKind,
  HostAppManifest,
  HostAppModuleCatalog,
  HostAppModuleCatalogEntry,
  HostAppReleaseChannel,
  HostAppRuntimePackArtifact,
  HostAppRuntimePackCatalogEntry,
} from '@proma/shared'

const HOST_APP_IDS = new Set<HostAppId>(['proma', 'open-design', 'openscience'])
const INSTALL_SOURCES = new Set<HostAppInstallSource>(['bundled-source', 'downloadable', 'external'])
const RELEASE_CHANNELS = new Set<HostAppReleaseChannel>(['stable', 'beta', 'canary'])
const PACKAGE_DEPENDENCY_DELIVERIES = new Set<HostAppPackageDependencyDelivery>(['bundled', 'resource-pack'])
const RESOURCE_MOUNT_KINDS = new Set<HostAppResourceMountKind>(['symlink-directory'])

export interface HostAppModuleCatalogLoadOptions {
  expectedSha256?: string
  signaturePath?: string
  publicKeyPath?: string
  publicKeyPem?: string
}

export interface HostAppModuleCatalogRefreshOptions extends HostAppModuleCatalogLoadOptions {
  catalogUrl: string
  cachePath?: string
  signatureUrl?: string
  signatureCachePath?: string
  timeoutMs?: number
}

export function loadHostAppModuleCatalog(
  catalogPath?: string,
  options: HostAppModuleCatalogLoadOptions = {},
): HostAppModuleCatalog | null {
  if (!catalogPath) return null

  try {
    const content = fs.readFileSync(catalogPath, 'utf-8')
    assertCatalogSha256(content, options.expectedSha256)
    assertCatalogSignature(content, {
      publicKeyPath: options.publicKeyPath,
      publicKeyPem: options.publicKeyPem,
      signaturePath: options.signaturePath,
    })
    return parseHostAppModuleCatalog(JSON.parse(content))
  } catch (error) {
    console.warn('[Host Apps] 模块 catalog 加载失败', error)
    return null
  }
}

export async function refreshHostAppModuleCatalog(
  options: HostAppModuleCatalogRefreshOptions,
): Promise<HostAppModuleCatalog | null> {
  try {
    const content = await fetchCatalogContent(options.catalogUrl, options.timeoutMs)
    assertCatalogSha256(content, options.expectedSha256)
    const signatureContent = await fetchCatalogSignatureContent(options)
    assertCatalogSignature(content, {
      publicKeyPath: options.publicKeyPath,
      publicKeyPem: options.publicKeyPem,
      signatureContent,
    })
    const catalog = parseHostAppModuleCatalog(JSON.parse(content))
    if (options.cachePath) writeCatalogCache(options.cachePath, content)
    if (signatureContent && options.signatureCachePath) {
      writeCatalogCache(options.signatureCachePath, signatureContent)
    }
    return catalog
  } catch (error) {
    console.warn('[Host Apps] 模块 catalog 远程刷新失败', error)
    return options.cachePath
      ? loadHostAppModuleCatalog(options.cachePath, {
          expectedSha256: options.expectedSha256,
          signaturePath: options.signatureCachePath,
          publicKeyPath: options.publicKeyPath,
          publicKeyPem: options.publicKeyPem,
        })
      : null
  }
}

async function fetchCatalogSignatureContent(
  options: HostAppModuleCatalogRefreshOptions,
): Promise<string | null> {
  if (!options.publicKeyPath && !options.publicKeyPem) return null
  if (!options.signatureUrl) throw new Error('模块 catalog signatureUrl 缺失')
  return fetchCatalogContent(options.signatureUrl, options.timeoutMs)
}

export function applyHostAppModuleCatalog(
  manifests: readonly HostAppManifest[],
  catalog?: HostAppModuleCatalog | null,
): HostAppManifest[] {
  if (!catalog) return [...manifests]

  const packagesById = new Map(catalog.packages.map((entry) => [entry.id, entry.installation]))

  return manifests.map((manifest) => {
    const installation = packagesById.get(manifest.id)
    if (!installation) return manifest

    return {
      ...manifest,
      installation: {
        ...manifest.installation,
        ...installation,
      },
    }
  })
}

async function fetchCatalogContent(catalogUrl: string, timeoutMs = 10000): Promise<string> {
  const parsed = new URL(catalogUrl)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`模块 catalog URL 协议不支持: ${parsed.protocol}`)
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const response = await fetch(catalogUrl, { signal: controller.signal })
    if (!response.ok) throw new Error(`模块 catalog 下载失败: HTTP ${response.status}`)
    return await response.text()
  } finally {
    clearTimeout(timeout)
  }
}

function writeCatalogCache(cachePath: string, content: string): void {
  fs.mkdirSync(path.dirname(cachePath), { recursive: true })
  const tempPath = `${cachePath}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tempPath, content, 'utf-8')
  fs.renameSync(tempPath, cachePath)
}

export function parseHostAppModuleCatalog(value: unknown): HostAppModuleCatalog {
  if (!isRecord(value) || value.schemaVersion !== 'host-app-module-catalog-v0') {
    throw new Error('模块 catalog schemaVersion 无效')
  }
  if (!Array.isArray(value.packages)) {
    throw new Error('模块 catalog packages 必须是数组')
  }

  return {
    schemaVersion: 'host-app-module-catalog-v0',
    packages: value.packages.map(parseCatalogEntry),
    runtimePacks: optionalRuntimePacks(value.runtimePacks),
  }
}

function optionalRuntimePacks(value: unknown): HostAppRuntimePackCatalogEntry[] | undefined {
  if (value == null) return undefined
  if (!Array.isArray(value)) throw new Error('模块 catalog runtimePacks 必须是数组')
  const packs = value.map((item, index) => parseRuntimePack(item, `runtimePacks[${index}]`))
  if (new Set(packs.map((item) => item.id)).size !== packs.length) {
    throw new Error('模块 catalog runtimePacks id 不得重复')
  }
  return packs
}

function parseRuntimePack(value: unknown, field: string): HostAppRuntimePackCatalogEntry {
  if (!isRecord(value)) throw new Error(`模块 catalog ${field} 必须是对象`)
  assertOnlyKeys(value, ['id', 'version', 'resourceDirectoryName', 'manifestFileName', 'artifacts'], field)
  const id = requiredSafeIdentifier(value.id, `${field}.id`)
  const version = requiredNonEmptyString(value.version, `${field}.version`)
  const resourceDirectoryName = requiredSafeIdentifier(value.resourceDirectoryName, `${field}.resourceDirectoryName`)
  const manifestFileName = requiredSafeFileName(value.manifestFileName, `${field}.manifestFileName`)
  if (!isRecord(value.artifacts) || Object.keys(value.artifacts).length === 0) {
    throw new Error(`模块 catalog ${field}.artifacts 必须是非空对象`)
  }
  const artifacts: Record<string, HostAppRuntimePackArtifact> = {}
  for (const [platformArch, artifact] of Object.entries(value.artifacts)) {
    if (!/^[a-z0-9]+-[a-z0-9_]+$/.test(platformArch)) {
      throw new Error(`模块 catalog ${field}.artifacts platformArch 无效: ${platformArch}`)
    }
    artifacts[platformArch] = parseRuntimePackArtifact(artifact, `${field}.artifacts.${platformArch}`)
  }
  return { id, version, resourceDirectoryName, manifestFileName, artifacts }
}

function parseRuntimePackArtifact(value: unknown, field: string): HostAppRuntimePackArtifact {
  if (!isRecord(value)) throw new Error(`模块 catalog ${field} 必须是对象`)
  assertOnlyKeys(value, ['downloadUrl', 'fallbackUrl', 'archiveType', 'sha256', 'sizeBytes'], field)
  const downloadUrl = requiredNonEmptyString(value.downloadUrl, `${field}.downloadUrl`)
  const archiveType = optionalArchiveType(value.archiveType)
  if (!archiveType) throw new Error(`模块 catalog ${field}.archiveType 必须是 zip`)
  const sha256 = requiredNonEmptyString(value.sha256, `${field}.sha256`)
  if (!/^(?:sha256:)?[a-fA-F0-9]{64}$/.test(sha256)) {
    throw new Error(`模块 catalog ${field}.sha256 必须是 SHA-256`)
  }
  const sizeBytes = optionalPositiveNumber(value.sizeBytes, `${field}.sizeBytes`)
  if (sizeBytes == null || !Number.isInteger(sizeBytes)) {
    throw new Error(`模块 catalog ${field}.sizeBytes 必须是正整数`)
  }
  return {
    downloadUrl,
    fallbackUrl: optionalString(value.fallbackUrl, `${field}.fallbackUrl`),
    archiveType,
    sha256,
    sizeBytes,
  }
}

function requiredSafeIdentifier(value: unknown, field: string): string {
  const result = requiredNonEmptyString(value, field)
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(result)) {
    throw new Error(`模块 catalog ${field} 必须是安全标识符`)
  }
  return result
}

function requiredSafeFileName(value: unknown, field: string): string {
  const result = requiredNonEmptyString(value, field)
  if (result === '.' || result === '..' || result.includes('/') || result.includes('\\')) {
    throw new Error(`模块 catalog ${field} 必须是安全文件名`)
  }
  return result
}

function assertOnlyKeys(value: Record<string, unknown>, keys: readonly string[], field: string): void {
  const allowed = new Set(keys)
  const unknown = Object.keys(value).find((key) => !allowed.has(key))
  if (unknown) throw new Error(`模块 catalog ${field}.${unknown} 是未知字段`)
}

function parseCatalogEntry(value: unknown): HostAppModuleCatalogEntry {
  if (!isRecord(value)) throw new Error('模块 catalog entry 必须是对象')
  if (typeof value.id !== 'string' || !HOST_APP_IDS.has(value.id as HostAppId)) {
    throw new Error(`模块 catalog entry id 无效: ${String(value.id)}`)
  }

  return {
    id: value.id as HostAppId,
    installation: parseCatalogInstallation(value.installation),
  }
}

function parseCatalogInstallation(value: unknown): HostAppInstallationManifest {
  if (!isRecord(value)) throw new Error('模块 catalog installation 必须是对象')
  if (typeof value.source !== 'string' || !INSTALL_SOURCES.has(value.source as HostAppInstallSource)) {
    throw new Error(`模块 catalog installation.source 无效: ${String(value.source)}`)
  }

  return {
    source: value.source as HostAppInstallSource,
    version: optionalString(value.version, 'version'),
    channel: optionalReleaseChannel(value.channel, 'channel'),
    installHint: optionalString(value.installHint, 'installHint'),
    downloadUrl: optionalString(value.downloadUrl, 'downloadUrl'),
    fallbackUrl: optionalString(value.fallbackUrl, 'fallbackUrl'),
    archiveType: optionalArchiveType(value.archiveType),
    sha256: optionalString(value.sha256, 'sha256'),
    sizeBytes: optionalPositiveNumber(value.sizeBytes, 'sizeBytes'),
    expectedRootMarkers: optionalStringArray(value.expectedRootMarkers, 'expectedRootMarkers'),
    packageManifestPath: optionalString(value.packageManifestPath, 'packageManifestPath'),
    runtimeManifestPath: optionalString(value.runtimeManifestPath, 'runtimeManifestPath'),
    dependencyMaterializationReportPath: optionalString(
      value.dependencyMaterializationReportPath,
      'dependencyMaterializationReportPath',
    ),
    runtimeDependencies: optionalPackageDependencies(value.runtimeDependencies, 'runtimeDependencies'),
    resourceDependencies: optionalResourceDependencies(value.resourceDependencies, 'resourceDependencies'),
  }
}

function optionalReleaseChannel(value: unknown, field: string): HostAppReleaseChannel | undefined {
  if (value == null) return undefined
  if (typeof value !== 'string' || !RELEASE_CHANNELS.has(value as HostAppReleaseChannel)) {
    throw new Error(`模块 catalog ${field} 必须是 stable、beta 或 canary`)
  }
  return value as HostAppReleaseChannel
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value == null) return undefined
  if (typeof value !== 'string') throw new Error(`模块 catalog ${field} 必须是字符串`)
  return value
}

function optionalArchiveType(value: unknown): 'zip' | undefined {
  if (value == null) return undefined
  if (value !== 'zip') throw new Error('模块 catalog archiveType 当前只支持 zip')
  return 'zip'
}

function optionalPositiveNumber(value: unknown, field: string): number | undefined {
  if (value == null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`模块 catalog ${field} 必须是正数`)
  }
  return value
}

function optionalStringArray(value: unknown, field: string): string[] | undefined {
  if (value == null) return undefined
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`模块 catalog ${field} 必须是字符串数组`)
  }
  return value
}

function optionalPackageDependencies(value: unknown, field: string): HostAppPackageDependency[] | undefined {
  if (value == null) return undefined
  if (!Array.isArray(value)) throw new Error(`模块 catalog ${field} 必须是数组`)
  return value.map((item, index) => parsePackageDependency(item, `${field}[${index}]`))
}

function optionalResourceDependencies(value: unknown, field: string): HostAppResourceDependency[] | undefined {
  if (value == null) return undefined
  if (!Array.isArray(value)) throw new Error(`模块 catalog ${field} 必须是数组`)
  return value.map((item, index) => parseResourceDependency(item, `${field}[${index}]`))
}

function parsePackageDependency(value: unknown, field: string): HostAppPackageDependency {
  if (!isRecord(value)) throw new Error(`模块 catalog ${field} 必须是对象`)
  if (typeof value.id !== 'string' || value.id.trim().length === 0) {
    throw new Error(`模块 catalog ${field}.id 必须是非空字符串`)
  }

  return {
    id: value.id,
    name: optionalString(value.name, `${field}.name`),
    version: optionalString(value.version, `${field}.version`),
    required: optionalBoolean(value.required, `${field}.required`),
    delivery: optionalPackageDependencyDelivery(value.delivery, `${field}.delivery`),
  }
}

function parseResourceDependency(value: unknown, field: string): HostAppResourceDependency {
  const dependency = parsePackageDependency(value, field)
  if (!isRecord(value)) throw new Error(`模块 catalog ${field} 必须是对象`)

  return {
    ...dependency,
    downloadUrl: optionalString(value.downloadUrl, `${field}.downloadUrl`),
    fallbackUrl: optionalString(value.fallbackUrl, `${field}.fallbackUrl`),
    archiveType: optionalArchiveType(value.archiveType),
    sha256: optionalString(value.sha256, `${field}.sha256`),
    sizeBytes: optionalPositiveNumber(value.sizeBytes, `${field}.sizeBytes`),
    resourceDirectoryName: optionalString(value.resourceDirectoryName, `${field}.resourceDirectoryName`),
    manifestFileName: optionalString(value.manifestFileName, `${field}.manifestFileName`),
    mounts: optionalResourceMounts(value.mounts, `${field}.mounts`),
  }
}

function optionalResourceMounts(value: unknown, field: string): HostAppResourceMount[] | undefined {
  if (value == null) return undefined
  if (!Array.isArray(value)) throw new Error(`模块 catalog ${field} 必须是数组`)
  return value.map((item, index) => parseResourceMount(item, `${field}[${index}]`))
}

function parseResourceMount(value: unknown, field: string): HostAppResourceMount {
  if (!isRecord(value)) throw new Error(`模块 catalog ${field} 必须是对象`)

  return {
    source: requiredNonEmptyString(value.source, `${field}.source`),
    target: requiredNonEmptyString(value.target, `${field}.target`),
    kind: optionalResourceMountKind(value.kind, `${field}.kind`) ?? 'symlink-directory',
  }
}

function requiredNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`模块 catalog ${field} 必须是非空字符串`)
  }
  return value
}

function optionalResourceMountKind(value: unknown, field: string): HostAppResourceMountKind | undefined {
  if (value == null) return undefined
  if (typeof value !== 'string' || !RESOURCE_MOUNT_KINDS.has(value as HostAppResourceMountKind)) {
    throw new Error(`模块 catalog ${field} 必须是 symlink-directory`)
  }
  return value as HostAppResourceMountKind
}

function optionalPackageDependencyDelivery(
  value: unknown,
  field: string,
): HostAppPackageDependencyDelivery | undefined {
  if (value == null) return undefined
  if (typeof value !== 'string' || !PACKAGE_DEPENDENCY_DELIVERIES.has(value as HostAppPackageDependencyDelivery)) {
    throw new Error(`模块 catalog ${field} 必须是 bundled 或 resource-pack`)
  }
  return value as HostAppPackageDependencyDelivery
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value == null) return undefined
  if (typeof value !== 'boolean') throw new Error(`模块 catalog ${field} 必须是布尔值`)
  return value
}

function assertCatalogSha256(content: string, expectedSha256?: string): void {
  const expected = normalizeSha256(expectedSha256)
  if (!expected) return

  const actual = createHash('sha256').update(content).digest('hex')
  if (actual !== expected) {
    throw new Error(`模块 catalog sha256 校验失败: expected ${expected}, actual ${actual}`)
  }
}

function assertCatalogSignature(
  content: string,
  options: {
    publicKeyPath?: string
    publicKeyPem?: string
    signaturePath?: string
    signatureContent?: string | null
  },
): void {
  if (!options.publicKeyPath && !options.publicKeyPem) return

  const signatureContent = options.signatureContent ?? readSignatureFile(options.signaturePath)
  const publicKey = createPublicKey(options.publicKeyPem ?? fs.readFileSync(options.publicKeyPath!, 'utf-8'))
  const signature = Buffer.from(signatureContent.trim(), 'base64')
  if (signature.length === 0) throw new Error('模块 catalog signature 为空')

  const ok = verify(null, Buffer.from(content, 'utf-8'), publicKey, signature)
  if (!ok) throw new Error('模块 catalog 签名校验失败')
}

function readSignatureFile(signaturePath?: string): string {
  if (!signaturePath) throw new Error('模块 catalog signaturePath 缺失')
  return fs.readFileSync(signaturePath, 'utf-8')
}

function normalizeSha256(value?: string): string | null {
  if (!value) return null
  const normalized = value.startsWith('sha256:') ? value.slice('sha256:'.length) : value
  if (!/^[a-f0-9]{64}$/i.test(normalized)) {
    throw new Error('模块 catalog sha256 格式无效')
  }
  return normalized.toLowerCase()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
