import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type {
  HostAppId,
  HostAppInstallationManifest,
  HostAppInstallSource,
  HostAppManifest,
  HostAppModuleCatalog,
  HostAppModuleCatalogEntry,
} from '@proma/shared'

const HOST_APP_IDS = new Set<HostAppId>(['proma', 'open-design', 'openscience'])
const INSTALL_SOURCES = new Set<HostAppInstallSource>(['bundled-source', 'downloadable', 'external'])

export interface HostAppModuleCatalogLoadOptions {
  expectedSha256?: string
}

export interface HostAppModuleCatalogRefreshOptions extends HostAppModuleCatalogLoadOptions {
  catalogUrl: string
  cachePath?: string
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
    const catalog = parseHostAppModuleCatalog(JSON.parse(content))
    if (options.cachePath) writeCatalogCache(options.cachePath, content)
    return catalog
  } catch (error) {
    console.warn('[Host Apps] 模块 catalog 远程刷新失败', error)
    return options.cachePath
      ? loadHostAppModuleCatalog(options.cachePath, { expectedSha256: options.expectedSha256 })
      : null
  }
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
  }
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
    installHint: optionalString(value.installHint, 'installHint'),
    downloadUrl: optionalString(value.downloadUrl, 'downloadUrl'),
    fallbackUrl: optionalString(value.fallbackUrl, 'fallbackUrl'),
    archiveType: optionalArchiveType(value.archiveType),
    sha256: optionalString(value.sha256, 'sha256'),
    sizeBytes: optionalPositiveNumber(value.sizeBytes, 'sizeBytes'),
    expectedRootMarkers: optionalStringArray(value.expectedRootMarkers, 'expectedRootMarkers'),
  }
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

function assertCatalogSha256(content: string, expectedSha256?: string): void {
  const expected = normalizeSha256(expectedSha256)
  if (!expected) return

  const actual = createHash('sha256').update(content).digest('hex')
  if (actual !== expected) {
    throw new Error(`模块 catalog sha256 校验失败: expected ${expected}, actual ${actual}`)
  }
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
