import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import AdmZip from 'adm-zip'
import type { HostAppResourceDependency } from '@proma/shared'
import { renameWithRetry, rmSyncWithRetry } from '../fs-retry'
import type { ResourcePackDefinition, ResourcePackManifest } from './resource-packs'

export interface InstallResourcePackArchiveOptions {
  archivePath: string
  resourcesDir: string
  definition: ResourcePackDefinition
  expectedSha256?: string
}

export interface InstallResourcePackArchiveResult {
  resourceRoot: string
  manifestPath: string
  sha256: string
  manifest: ResourcePackManifest
}

export interface InstallResourcePackDependencyOptions {
  dependency: HostAppResourceDependency
  resourcesDir: string
  hostStateDir?: string
  downloadDir?: string
  signal?: AbortSignal
  onDownloadProgress?: (downloaded: number, total?: number) => void
}

export interface HostAppResourcePackInstalledRecord {
  schemaVersion: 'host-app-resource-pack-installed-v0'
  id: string
  name?: string
  version: string
  requestedVersion?: string
  sha256: string
  installedAt: string
  resourceRoot: string
  manifestPath: string
  downloadUrl?: string
  fallbackUrl?: string
  resourceDirectoryName?: string
  manifestFileName?: string
}

interface ResourcePackSymlinkRecord {
  path: string
  target: string
}

const RESOURCE_PACK_SYMLINKS_MANIFEST = 'RESOURCE_PACK_SYMLINKS.json'

export type InstallResourcePackDependencyResult =
  | {
      status: 'skipped'
      reason: 'bundled'
      dependency: HostAppResourceDependency
    }
  | ({
      status: 'installed'
      dependency: HostAppResourceDependency
    } & InstallResourcePackArchiveResult)

export async function installResourcePackDependency(
  options: InstallResourcePackDependencyOptions,
): Promise<InstallResourcePackDependencyResult> {
  const dependency = options.dependency
  if (dependency.delivery === 'bundled') {
    return {
      status: 'skipped',
      reason: 'bundled',
      dependency,
    }
  }
  if (dependency.archiveType && dependency.archiveType !== 'zip') {
    throw new Error(`resource pack archiveType is unsupported: ${dependency.archiveType}`)
  }
  if (!dependency.downloadUrl && !dependency.fallbackUrl) {
    throw new Error(`resource pack dependency missing downloadUrl: ${dependency.id}`)
  }

  const archive = await resolveResourcePackArchive(options)
  try {
    if (dependency.sizeBytes != null) {
      const actualSizeBytes = statSync(archive.archivePath).size
      if (actualSizeBytes !== dependency.sizeBytes) {
        throw new Error(`resource pack size mismatch: expected ${dependency.sizeBytes}, actual ${actualSizeBytes}`)
      }
    }

    const result = installResourcePackArchive({
      archivePath: archive.archivePath,
      resourcesDir: options.resourcesDir,
      definition: {
        id: dependency.id,
        dependencyIds: [dependency.id],
        name: dependency.name ?? dependency.id,
        resourceDirectoryName: dependency.resourceDirectoryName ?? dependency.id,
        manifestFileName: dependency.manifestFileName,
      },
      expectedSha256: dependency.sha256,
    })
    if (options.hostStateDir) {
      writeResourcePackInstalledRecord(options.hostStateDir, {
        schemaVersion: 'host-app-resource-pack-installed-v0',
        id: dependency.id,
        name: dependency.name,
        version: result.manifest.version,
        requestedVersion: dependency.version,
        sha256: result.sha256,
        installedAt: new Date().toISOString(),
        resourceRoot: result.resourceRoot,
        manifestPath: result.manifestPath,
        downloadUrl: dependency.downloadUrl,
        fallbackUrl: dependency.fallbackUrl,
        resourceDirectoryName: dependency.resourceDirectoryName,
        manifestFileName: dependency.manifestFileName,
      })
    }

    return {
      ...result,
      status: 'installed',
      dependency,
    }
  } finally {
    archive.cleanup?.()
  }
}

export function readResourcePackInstalledRecord(
  hostStateDir: string,
  resourcePackId: string,
): HostAppResourcePackInstalledRecord | null {
  const recordPath = resolveResourcePackInstalledRecordPath(hostStateDir, resourcePackId)
  if (!existsSync(recordPath)) return null

  try {
    const value = JSON.parse(readFileSync(recordPath, 'utf-8')) as unknown
    if (!isResourcePackInstalledRecord(value, resourcePackId)) return null
    return value
  } catch {
    return null
  }
}

export function installResourcePackArchive(
  options: InstallResourcePackArchiveOptions,
): InstallResourcePackArchiveResult {
  const archivePath = path.resolve(options.archivePath)
  const resourcesDir = path.resolve(options.resourcesDir)
  const sha256 = sha256File(archivePath)
  assertExpectedSha256(sha256, options.expectedSha256)

  const resourceDirectoryName = options.definition.resourceDirectoryName
  const targetRoot = path.join(resourcesDir, 'resource-packs', resourceDirectoryName)
  const targetParent = path.dirname(targetRoot)
  const installId = `${Date.now()}-${process.pid}`
  const stageRoot = path.join(resourcesDir, `.resource-pack-installing-${resourceDirectoryName}-${installId}`)
  const backupRoot = path.join(resourcesDir, `.resource-pack-previous-${resourceDirectoryName}-${installId}`)
  let backupCreated = false

  try {
    mkdirSync(stageRoot, { recursive: true })
    extractResourcePackArchive(archivePath, stageRoot, resourceDirectoryName)
    const payloadRoot = path.join(stageRoot, resourceDirectoryName)
    const manifestPath = path.join(payloadRoot, options.definition.manifestFileName ?? 'RESOURCE_PACK_MANIFEST.json')
    const manifest = readAndValidateResourcePackManifest(manifestPath, options.definition)
    restoreResourcePackSymlinks(payloadRoot)

    mkdirSync(targetParent, { recursive: true })
    if (existsSync(targetRoot)) {
      renameWithRetry(targetRoot, backupRoot)
      backupCreated = true
    }
    renameWithRetry(payloadRoot, targetRoot)
    if (backupCreated) {
      rmSyncWithRetry(backupRoot, { recursive: true, force: true })
      backupCreated = false
    }

    return {
      resourceRoot: targetRoot,
      manifestPath: path.join(targetRoot, path.basename(manifestPath)),
      sha256,
      manifest,
    }
  } catch (error) {
    if (backupCreated && existsSync(backupRoot)) {
      if (existsSync(targetRoot)) rmSyncWithRetry(targetRoot, { recursive: true, force: true })
      renameWithRetry(backupRoot, targetRoot)
      backupCreated = false
    }
    throw error
  } finally {
    rmSync(stageRoot, { recursive: true, force: true })
    if (backupCreated && existsSync(backupRoot)) {
      rmSyncWithRetry(backupRoot, { recursive: true, force: true })
    }
  }
}

async function resolveResourcePackArchive(
  options: InstallResourcePackDependencyOptions,
): Promise<{ archivePath: string; cleanup?: () => void }> {
  const urls = [options.dependency.downloadUrl, options.dependency.fallbackUrl]
    .filter((item): item is string => Boolean(item?.trim()))
  let lastError: unknown

  for (const url of urls) {
    try {
      return await resolveResourcePackArchiveUrl(url, options)
    } catch (error) {
      lastError = error
      if (options.signal?.aborted) throw error
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

async function resolveResourcePackArchiveUrl(
  downloadUrl: string,
  options: InstallResourcePackDependencyOptions,
): Promise<{ archivePath: string; cleanup?: () => void }> {
  assertNotAborted(options.signal)

  try {
    const parsed = new URL(downloadUrl)
    if (parsed.protocol === 'file:') {
      return { archivePath: fileURLToPath(parsed) }
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return await downloadResourcePackArchive(parsed.toString(), options)
    }
    throw new Error(`resource pack downloadUrl protocol is unsupported: ${parsed.protocol}`)
  } catch (error) {
    if (error instanceof TypeError) return { archivePath: path.resolve(downloadUrl) }
    throw error
  }
}

async function downloadResourcePackArchive(
  downloadUrl: string,
  options: InstallResourcePackDependencyOptions,
): Promise<{ archivePath: string; cleanup: () => void }> {
  const downloadDir = path.resolve(
    options.downloadDir ?? path.join(options.resourcesDir, '.resource-pack-downloads'),
  )
  mkdirSync(downloadDir, { recursive: true })
  const archivePath = path.join(
    downloadDir,
    `${safeFileName(options.dependency.id)}-${Date.now()}-${process.pid}.zip`,
  )

  try {
    await downloadHttpToFile(downloadUrl, archivePath, options)
    return {
      archivePath,
      cleanup: () => rmSync(archivePath, { force: true }),
    }
  } catch (error) {
    rmSync(archivePath, { force: true })
    throw error
  }
}

async function downloadHttpToFile(
  downloadUrl: string,
  filePath: string,
  options: InstallResourcePackDependencyOptions,
): Promise<void> {
  assertNotAborted(options.signal)

  const response = await fetch(downloadUrl, { signal: options.signal })
  if (!response.ok) {
    throw new Error(`resource pack download failed: HTTP ${response.status}`)
  }
  if (!response.body) {
    throw new Error('resource pack download failed: empty response body')
  }

  const total = parseContentLength(response.headers.get('content-length'))
  const writer = createWriteStream(filePath)
  const reader = response.body.getReader()
  let downloaded = 0
  let completed = false

  try {
    while (true) {
      assertNotAborted(options.signal)
      const { done, value } = await reader.read()
      if (done) break
      const chunk = Buffer.from(value)
      downloaded += chunk.length
      if (!writer.write(chunk)) await once(writer, 'drain')
      options.onDownloadProgress?.(downloaded, total)
    }
    writer.end()
    await once(writer, 'finish')
    completed = true
  } finally {
    if (!completed) {
      try {
        await reader.cancel()
      } catch {
        // Keep the original download/cancellation error; cleanup failures are best-effort.
      }
      writer.destroy()
      await once(writer, 'close').catch(() => undefined)
    }
  }
}

function parseContentLength(value: string | null): number | undefined {
  if (!value) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

function safeFileName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'resource-pack'
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('resource pack install cancelled')
}

function writeResourcePackInstalledRecord(
  hostStateDir: string,
  record: HostAppResourcePackInstalledRecord,
): void {
  const recordPath = resolveResourcePackInstalledRecordPath(hostStateDir, record.id)
  mkdirSync(path.dirname(recordPath), { recursive: true })
  const tempPath = `${recordPath}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tempPath, `${JSON.stringify(omitUndefinedValues(record), null, 2)}\n`, 'utf-8')
  renameWithRetry(tempPath, recordPath)
}

function resolveResourcePackInstalledRecordPath(hostStateDir: string, resourcePackId: string): string {
  return path.join(hostStateDir, 'resource-pack-install-state', `${safeFileName(resourcePackId)}.json`)
}

function isResourcePackInstalledRecord(
  value: unknown,
  resourcePackId: string,
): value is HostAppResourcePackInstalledRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Partial<HostAppResourcePackInstalledRecord>
  return record.schemaVersion === 'host-app-resource-pack-installed-v0' &&
    record.id === resourcePackId &&
    typeof record.version === 'string' &&
    typeof record.sha256 === 'string' &&
    typeof record.installedAt === 'string' &&
    typeof record.resourceRoot === 'string' &&
    typeof record.manifestPath === 'string'
}

function omitUndefinedValues<T extends object>(value: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined))
}

function extractResourcePackArchive(
  archivePath: string,
  stageRoot: string,
  resourceDirectoryName: string,
): void {
  const zip = new AdmZip(archivePath)
  for (const entry of zip.getEntries()) {
    if (entry.isDirectory) continue
    const entryName = normalizeZipEntryName(entry.entryName)
    if (!entryName.startsWith(`${resourceDirectoryName}/`)) {
      throw new Error(`resource pack archive entry must be under ${resourceDirectoryName}/: ${entry.entryName}`)
    }
    const destinationPath = path.resolve(stageRoot, entryName)
    if (!isPathInside(destinationPath, stageRoot)) {
      throw new Error(`resource pack archive entry escapes install root: ${entry.entryName}`)
    }
    mkdirSync(path.dirname(destinationPath), { recursive: true })
    writeFileSync(destinationPath, entry.getData())
  }
}

function normalizeZipEntryName(entryName: string): string {
  const normalized = entryName.replaceAll('\\', '/').replace(/^\/+/, '')
  const parts = normalized.split('/').filter(Boolean)
  if (parts.some((part) => part === '..')) {
    throw new Error(`resource pack archive entry escapes install root: ${entryName}`)
  }
  return parts.join('/')
}

function readAndValidateResourcePackManifest(
  manifestPath: string,
  definition: ResourcePackDefinition,
): ResourcePackManifest {
  if (!existsSync(manifestPath)) {
    throw new Error(`resource pack manifest is missing: ${manifestPath}`)
  }
  const value = JSON.parse(readFileSync(manifestPath, 'utf-8')) as Partial<ResourcePackManifest>
  if (value.schemaVersion !== 'host-app-resource-pack-v0') {
    throw new Error(`resource pack manifest schemaVersion is invalid: ${manifestPath}`)
  }
  if (value.id !== definition.id) {
    throw new Error(`resource pack manifest id ${String(value.id)} does not match ${definition.id}`)
  }
  if (typeof value.version !== 'string' || value.version.trim().length === 0) {
    throw new Error(`resource pack manifest version is invalid: ${manifestPath}`)
  }

  return {
    schemaVersion: 'host-app-resource-pack-v0',
    id: value.id,
    version: value.version,
  }
}

function restoreResourcePackSymlinks(resourceRoot: string): void {
  const manifestPath = path.join(resourceRoot, RESOURCE_PACK_SYMLINKS_MANIFEST)
  if (!existsSync(manifestPath)) return

  const value = JSON.parse(readFileSync(manifestPath, 'utf-8')) as unknown
  if (!value || typeof value !== 'object') {
    throw new Error('resource pack symlink manifest must be an object')
  }
  const manifest = value as {
    links?: Array<{ path?: unknown; target?: unknown }>
  }
  if (!Array.isArray(manifest.links)) {
    throw new Error('resource pack symlink manifest missing links')
  }

  const resolvedResourceRoot = path.resolve(resourceRoot)
  const links = manifest.links.map((link): ResourcePackSymlinkRecord => {
    if (typeof link.path !== 'string' || typeof link.target !== 'string') {
      throw new Error('resource pack symlink manifest contains invalid link')
    }
    return { path: link.path, target: link.target }
  })

  for (const link of links) {
    const linkPath = path.resolve(resourceRoot, link.path)
    if (!isPathInside(linkPath, resolvedResourceRoot)) {
      throw new Error(`resource pack symlink path escapes root: ${link.path}`)
    }
    const targetPath = path.resolve(path.dirname(linkPath), link.target)
    if (!isPathInside(targetPath, resolvedResourceRoot)) {
      throw new Error(`resource pack symlink target escapes root: ${link.path}`)
    }
    if (existsSync(linkPath)) {
      throw new Error(`resource pack symlink path already exists: ${link.path}`)
    }
    mkdirSync(path.dirname(linkPath), { recursive: true })
    symlinkSync(link.target, linkPath)
  }

  for (const link of links) {
    const linkPath = path.resolve(resourceRoot, link.path)
    const targetPath = path.resolve(path.dirname(linkPath), link.target)
    if (!existsSync(targetPath)) {
      throw new Error(`resource pack symlink target is missing: ${link.path}`)
    }
    if (!existsSync(linkPath)) {
      throw new Error(`resource pack symlink was not created: ${link.path}`)
    }
  }
}

function assertExpectedSha256(actualSha256: string, expectedSha256?: string): void {
  const expected = expectedSha256?.trim().replace(/^sha256:/, '').toLowerCase()
  if (!expected) return
  if (actualSha256 !== expected) {
    throw new Error(`resource pack sha256 mismatch: expected ${expected}, actual ${actualSha256}`)
  }
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function isPathInside(childPath: string, parentPath: string): boolean {
  const relative = path.relative(path.resolve(parentPath), path.resolve(childPath))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}
