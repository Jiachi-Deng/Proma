import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, rename, rm } from 'node:fs/promises'
import { isIP } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  parseRuntimeArtifactCatalogJson,
  type RuntimeArtifactCatalog,
} from './catalog'
import { CODEX_RUNTIME_RELEASE_KEY_IDS } from './release-trust'

export interface CodexRuntimeReleaseCatalogPolicy {
  refreshIntervalMs: number
  requestTimeoutMs: number
  maxJsonBytes: number
  maxRedirects: number
}

export interface RefreshCodexRuntimeReleaseCatalogOptions
  extends Partial<CodexRuntimeReleaseCatalogPolicy> {
  catalogUrl: string
  cachePath: string
  force?: boolean
  allowInsecureLocalhost?: boolean
  allowFile?: boolean
}

export type CodexRuntimeReleaseCatalogSource = 'cache' | 'remote'

export interface CodexRuntimeReleaseCatalogResult {
  catalog: RuntimeArtifactCatalog
  source: CodexRuntimeReleaseCatalogSource
  stale: boolean
}

export const DEFAULT_CODEX_RUNTIME_RELEASE_CATALOG_POLICY: Readonly<CodexRuntimeReleaseCatalogPolicy> =
  Object.freeze({
    refreshIntervalMs: 24 * 60 * 60 * 1000,
    requestTimeoutMs: 10_000,
    maxJsonBytes: 256 * 1024,
    maxRedirects: 5,
  })

interface ResolvedReleaseCatalogOptions extends CodexRuntimeReleaseCatalogPolicy {
  catalogUrl: URL
  cachePath: string
  force: boolean
  allowInsecureLocalhost: boolean
  allowFile: boolean
}

interface ValidatedCache {
  catalog: RuntimeArtifactCatalog
  mtimeMs: number
}

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308])
interface ActiveCatalogRefresh {
  requestIdentity: string
  promise: Promise<CodexRuntimeReleaseCatalogResult>
}

const refreshesByCachePath = new Map<string, ActiveCatalogRefresh>()

export async function refreshCodexRuntimeReleaseCatalog(
  options: RefreshCodexRuntimeReleaseCatalogOptions,
): Promise<CodexRuntimeReleaseCatalogResult> {
  const resolved = resolveOptions(options)
  const cached = await readValidatedCache(resolved.cachePath, resolved.maxJsonBytes)

  if (cached && !resolved.force && isFresh(cached.mtimeMs, resolved.refreshIntervalMs)) {
    return { catalog: cached.catalog, source: 'cache', stale: false }
  }

  const requestIdentity = createRefreshRequestIdentity(resolved)
  const existingRefresh = refreshesByCachePath.get(resolved.cachePath)
  if (existingRefresh) {
    if (existingRefresh.requestIdentity !== requestIdentity) {
      throw new Error('Codex runtime release catalog cache is already refreshing with different settings')
    }
    return existingRefresh.promise
  }

  const refresh = refreshAndCache(resolved, cached)
  refreshesByCachePath.set(resolved.cachePath, { requestIdentity, promise: refresh })
  try {
    return await refresh
  } finally {
    if (refreshesByCachePath.get(resolved.cachePath)?.promise === refresh) {
      refreshesByCachePath.delete(resolved.cachePath)
    }
  }
}

async function refreshAndCache(
  options: ResolvedReleaseCatalogOptions,
  cached: ValidatedCache | null,
): Promise<CodexRuntimeReleaseCatalogResult> {
  try {
    const content = await readCatalogSource(options)
    const catalog = parseRuntimeArtifactCatalogJson(content)
    assertCatalogUsesCompiledTrustAnchor(catalog)
    await writeCatalogCache(options.cachePath, content)
    return { catalog, source: 'remote', stale: false }
  } catch (error) {
    if (cached) return { catalog: cached.catalog, source: 'cache', stale: true }
    throw error
  }
}

function createRefreshRequestIdentity(options: ResolvedReleaseCatalogOptions): string {
  return JSON.stringify({
    catalogUrl: options.catalogUrl.toString(),
    requestTimeoutMs: options.requestTimeoutMs,
    maxJsonBytes: options.maxJsonBytes,
    maxRedirects: options.maxRedirects,
  })
}

function assertCatalogUsesCompiledTrustAnchor(catalog: RuntimeArtifactCatalog): void {
  const keyId = catalog.artifacts[0]?.detachedSignature.keyId
  if (!keyId || !CODEX_RUNTIME_RELEASE_KEY_IDS.includes(keyId)) {
    throw new Error(`Codex runtime release catalog references an untrusted signature keyId: ${String(keyId)}`)
  }
}

function resolveOptions(
  options: RefreshCodexRuntimeReleaseCatalogOptions,
): ResolvedReleaseCatalogOptions {
  if (!options || typeof options !== 'object') {
    throw new Error('Codex runtime release catalog options are required')
  }
  const allowInsecureLocalhost = requireBooleanOption(
    options.allowInsecureLocalhost,
    'allowInsecureLocalhost',
  )
  const allowFile = requireBooleanOption(options.allowFile, 'allowFile')
  const force = requireBooleanOption(options.force, 'force')
  const catalogUrl = parseCatalogUrl(options.catalogUrl, { allowInsecureLocalhost, allowFile })

  if (typeof options.cachePath !== 'string' || options.cachePath.trim().length === 0) {
    throw new Error('Codex runtime release catalog cachePath must be a non-empty path')
  }

  return {
    catalogUrl,
    cachePath: path.resolve(options.cachePath),
    force,
    allowInsecureLocalhost,
    allowFile,
    refreshIntervalMs: requireIntegerOption(
      options.refreshIntervalMs,
      DEFAULT_CODEX_RUNTIME_RELEASE_CATALOG_POLICY.refreshIntervalMs,
      'refreshIntervalMs',
      true,
    ),
    requestTimeoutMs: requireIntegerOption(
      options.requestTimeoutMs,
      DEFAULT_CODEX_RUNTIME_RELEASE_CATALOG_POLICY.requestTimeoutMs,
      'requestTimeoutMs',
      false,
    ),
    maxJsonBytes: requireIntegerOption(
      options.maxJsonBytes,
      DEFAULT_CODEX_RUNTIME_RELEASE_CATALOG_POLICY.maxJsonBytes,
      'maxJsonBytes',
      false,
    ),
    maxRedirects: requireIntegerOption(
      options.maxRedirects,
      DEFAULT_CODEX_RUNTIME_RELEASE_CATALOG_POLICY.maxRedirects,
      'maxRedirects',
      true,
    ),
  }
}

function requireBooleanOption(value: boolean | undefined, field: string): boolean {
  if (value === undefined) return false
  if (typeof value !== 'boolean') {
    throw new Error(`Codex runtime release catalog ${field} must be a boolean`)
  }
  return value
}

function requireIntegerOption(
  value: number | undefined,
  fallback: number,
  field: string,
  allowZero: boolean,
): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || (allowZero ? resolved < 0 : resolved <= 0)) {
    throw new Error(
      `Codex runtime release catalog ${field} must be ${allowZero ? 'a non-negative' : 'a positive'} safe integer`,
    )
  }
  return resolved
}

function parseCatalogUrl(
  value: string,
  policy: Pick<ResolvedReleaseCatalogOptions, 'allowInsecureLocalhost' | 'allowFile'>,
): URL {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) {
    throw new Error('Codex runtime release catalog URL must be a non-empty URL without surrounding whitespace')
  }

  let parsed: URL
  try {
    parsed = new URL(value)
  } catch (error) {
    throw new Error('Codex runtime release catalog URL must be absolute', { cause: error })
  }

  if (parsed.username || parsed.password) {
    throw new Error('Codex runtime release catalog URL must not contain credentials')
  }
  if (parsed.hash) {
    throw new Error('Codex runtime release catalog URL must not contain a fragment')
  }

  if (parsed.protocol === 'https:') return parsed
  if (parsed.protocol === 'http:') {
    if (!policy.allowInsecureLocalhost || !isLoopbackHostname(parsed.hostname)) {
      throw new Error('Codex runtime release catalog HTTP URL is only allowed for explicit loopback testing')
    }
    return parsed
  }
  if (parsed.protocol === 'file:') {
    if (!policy.allowFile) {
      throw new Error('Codex runtime release catalog file URL requires allowFile')
    }
    if (parsed.search) {
      throw new Error('Codex runtime release catalog file URL must not contain a query')
    }
    try {
      fileURLToPath(parsed)
    } catch (error) {
      throw new Error('Codex runtime release catalog file URL is invalid', { cause: error })
    }
    return parsed
  }

  throw new Error(`Codex runtime release catalog URL uses unsupported protocol ${parsed.protocol}`)
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1')
  if (normalized === 'localhost' || normalized.endsWith('.localhost')) return true
  const ipVersion = isIP(normalized)
  if (ipVersion === 4) return normalized.split('.')[0] === '127'
  return ipVersion === 6 && normalized === '::1'
}

function isFresh(mtimeMs: number, refreshIntervalMs: number): boolean {
  const ageMs = Date.now() - mtimeMs
  return ageMs >= 0 && ageMs < refreshIntervalMs
}

async function readValidatedCache(cachePath: string, maxJsonBytes: number): Promise<ValidatedCache | null> {
  try {
    await ensurePrivateDirectory(path.dirname(cachePath))
    const cached = await readBoundedFile(cachePath, maxJsonBytes, 'cache', true)
    const catalog = parseRuntimeArtifactCatalogJson(cached.content)
    assertCatalogUsesCompiledTrustAnchor(catalog)
    return {
      catalog,
      mtimeMs: cached.mtimeMs,
    }
  } catch {
    return null
  }
}

async function readCatalogSource(options: ResolvedReleaseCatalogOptions): Promise<string> {
  if (options.catalogUrl.protocol === 'file:') {
    return (await readBoundedFile(
      fileURLToPath(options.catalogUrl),
      options.maxJsonBytes,
      'file source',
    )).content
  }
  return fetchHttpCatalog(options)
}

async function readBoundedFile(
  filePath: string,
  maxJsonBytes: number,
  label: string,
  tightenFilePermissions = false,
): Promise<{ content: string; mtimeMs: number }> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const metadata = await handle.stat()
    if (!metadata.isFile()) {
      throw new Error(`Codex runtime release catalog ${label} must be a regular file`)
    }
    if (tightenFilePermissions) await handle.chmod(0o600)
    assertJsonSize(metadata.size, maxJsonBytes, label)
    const bytes = await handle.readFile()
    assertJsonSize(bytes.byteLength, maxJsonBytes, label)
    return { content: decodeJsonBytes(bytes, label), mtimeMs: metadata.mtimeMs }
  } finally {
    await handle.close()
  }
}

async function fetchHttpCatalog(options: ResolvedReleaseCatalogOptions): Promise<string> {
  const controller = new AbortController()
  let timedOut = false
  const timeout = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, options.requestTimeoutMs)

  try {
    return await fetchHttpCatalogWithRedirects(options.catalogUrl, options, controller.signal)
  } catch (error) {
    if (timedOut) {
      throw new Error('Codex runtime release catalog request timed out', { cause: error })
    }
    if (error instanceof Error && error.message.startsWith('Codex runtime release catalog')) {
      throw error
    }
    throw new Error('Codex runtime release catalog request failed', { cause: error })
  } finally {
    clearTimeout(timeout)
  }
}

async function fetchHttpCatalogWithRedirects(
  initialUrl: URL,
  options: ResolvedReleaseCatalogOptions,
  signal: AbortSignal,
): Promise<string> {
  let currentUrl = initialUrl
  let redirects = 0

  while (true) {
    const response = await fetch(currentUrl, {
      headers: { Accept: 'application/json' },
      redirect: 'manual',
      signal,
    })

    if (REDIRECT_STATUS_CODES.has(response.status)) {
      const location = response.headers.get('location')
      await discardResponse(response)
      if (!location) {
        throw new Error('Codex runtime release catalog redirect is missing Location')
      }
      if (redirects >= options.maxRedirects) {
        throw new Error('Codex runtime release catalog redirect limit exceeded')
      }

      let nextUrl: URL
      try {
        nextUrl = new URL(location, currentUrl)
      } catch (error) {
        throw new Error('Codex runtime release catalog redirect URL is invalid', { cause: error })
      }
      if (currentUrl.protocol === 'https:' && nextUrl.protocol === 'http:') {
        throw new Error('Codex runtime release catalog redirect cannot downgrade HTTPS')
      }
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        throw new Error('Codex runtime release catalog redirect protocol is unsupported')
      }

      currentUrl = parseCatalogUrl(nextUrl.toString(), options)
      redirects += 1
      continue
    }

    if (!response.ok) {
      await discardResponse(response)
      throw new Error(`Codex runtime release catalog request failed with HTTP ${response.status}`)
    }
    return readBoundedResponse(response, options.maxJsonBytes)
  }
}

async function discardResponse(response: Response): Promise<void> {
  if (!response.body) return
  await response.body.cancel().catch(() => undefined)
}

async function readBoundedResponse(response: Response, maxJsonBytes: number): Promise<string> {
  const contentLength = response.headers.get('content-length')
  if (contentLength != null) {
    if (!/^\d+$/.test(contentLength)) {
      await discardResponse(response)
      throw new Error('Codex runtime release catalog Content-Length is invalid')
    }
    const declaredBytes = Number(contentLength)
    if (!Number.isSafeInteger(declaredBytes)) {
      await discardResponse(response)
      throw new Error('Codex runtime release catalog Content-Length is invalid')
    }
    if (declaredBytes > maxJsonBytes) {
      await discardResponse(response)
      throw new Error('Codex runtime release catalog response exceeds the JSON size limit')
    }
  }

  if (!response.body) return ''
  const chunks: Uint8Array[] = []
  const reader = response.body.getReader()
  let receivedBytes = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      receivedBytes += chunk.value.byteLength
      if (receivedBytes > maxJsonBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error('Codex runtime release catalog response exceeds the JSON size limit')
      }
      chunks.push(chunk.value)
    }
  } finally {
    reader.releaseLock()
  }

  return decodeJsonBytes(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), receivedBytes), 'response')
}

function assertJsonSize(size: number, maxJsonBytes: number, label: string): void {
  if (!Number.isSafeInteger(size) || size < 0 || size > maxJsonBytes) {
    throw new Error(`Codex runtime release catalog ${label} exceeds the JSON size limit`)
  }
}

function decodeJsonBytes(bytes: Uint8Array, label: string): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (error) {
    throw new Error(`Codex runtime release catalog ${label} must be valid UTF-8`, { cause: error })
  }
}

async function writeCatalogCache(cachePath: string, content: string): Promise<void> {
  const directory = path.dirname(cachePath)
  await ensurePrivateDirectory(directory)
  const temporaryPath = `${cachePath}.tmp-${process.pid}-${randomUUID()}`

  try {
    const handle = await open(
      temporaryPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    )
    try {
      await handle.writeFile(content, 'utf-8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporaryPath, cachePath)
    await chmod(cachePath, 0o600)
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined)
  }
}

async function ensurePrivateDirectory(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const metadata = await lstat(directory)
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error('Codex runtime release catalog cache directory must be a real directory')
  }
  await chmod(directory, 0o700)
}
