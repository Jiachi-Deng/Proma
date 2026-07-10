import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import AdmZip from 'adm-zip'
import type { HostAppRuntimePackArtifact, HostAppRuntimePackCatalogEntry } from '@proma/shared'
import { renameWithRetry, rmSyncWithRetry } from '../fs-retry'

export interface InstallRuntimePackOptions {
  hostStateDir: string
  pack: HostAppRuntimePackCatalogEntry
  artifact: HostAppRuntimePackArtifact
  platformArch: string
  signal?: AbortSignal
  onDownloadProgress?: (downloaded: number, total?: number) => void
}

export interface RuntimePackInstalledRecord {
  schemaVersion: 'host-app-runtime-pack-installed-v0'
  id: string
  version: string
  platformArch: string
  sha256: string
  installedAt: string
  runtimeRoot: string
}

export interface InstallRuntimePackResult {
  runtimeRoot: string
  sha256: string
  record: RuntimePackInstalledRecord
}

export async function installRuntimePack(options: InstallRuntimePackOptions): Promise<InstallRuntimePackResult> {
  assertSafeSegment(options.pack.id, 'runtime pack id')
  assertPlatformArch(options.platformArch)
  if (options.artifact.archiveType !== 'zip') {
    throw new Error(`runtime pack archiveType is unsupported: ${String(options.artifact.archiveType)}`)
  }
  const resourcesRoot = path.join(options.hostStateDir, 'resources')
  assertSafeSegment(options.pack.resourceDirectoryName, 'runtime pack resource directory')
  assertSafeFileName(options.pack.manifestFileName, 'runtime pack manifest file')
  const runtimeRoot = path.join(resourcesRoot, 'runtimes', options.pack.resourceDirectoryName, options.platformArch)
  const workRoot = path.join(options.hostStateDir, 'runtime-pack-staging')
  const operationId = `${safeFileName(options.pack.id)}-${Date.now()}-${process.pid}`
  const operationRoot = path.join(workRoot, operationId)
  const archivePath = path.join(operationRoot, 'runtime.zip')
  const stagePath = path.join(operationRoot, 'stage')
  const lkgPath = runtimePackLastKnownGoodPath(options.hostStateDir, options.pack.id, options.platformArch)
  const lkgRecordPath = runtimePackLastKnownGoodRecordPath(options.hostStateDir, options.pack.id, options.platformArch)
  let oldMoved = false

  mkdirSync(operationRoot, { recursive: true })
  try {
    await downloadWithFallback(options, archivePath)
    assertNotAborted(options.signal)
    const actualSize = statSync(archivePath).size
    if (actualSize !== options.artifact.sizeBytes) {
      throw new Error(`runtime pack size mismatch: expected ${options.artifact.sizeBytes}, actual ${actualSize}`)
    }
    const sha256 = sha256File(archivePath)
    if (normalizeSha256(options.artifact.sha256) !== sha256) {
      throw new Error(`runtime pack SHA-256 mismatch: expected ${options.artifact.sha256}, actual ${sha256}`)
    }

    mkdirSync(stagePath, { recursive: true })
    extractRuntimePackArchive(archivePath, stagePath, options.pack, options.platformArch)
    if (readDirectoryEntryCount(stagePath) === 0) throw new Error('runtime pack archive is empty')
    assertRuntimePackManifest(stagePath, options.pack, options.platformArch)

    mkdirSync(path.dirname(runtimeRoot), { recursive: true })
    if (existsSync(lkgPath)) rmSyncWithRetry(lkgPath, { recursive: true, force: true })
    if (existsSync(runtimeRoot)) {
      mkdirSync(path.dirname(lkgPath), { recursive: true })
      const currentRecord = readRuntimePackInstalledRecord(
        options.hostStateDir,
        options.pack.id,
        options.platformArch,
      )
      if (currentRecord) writeJsonAtomic(lkgRecordPath, currentRecord)
      renameWithRetry(runtimeRoot, lkgPath)
      oldMoved = true
    }
    renameWithRetry(stagePath, runtimeRoot)
    oldMoved = false

    const record: RuntimePackInstalledRecord = {
      schemaVersion: 'host-app-runtime-pack-installed-v0',
      id: options.pack.id,
      version: options.pack.version,
      platformArch: options.platformArch,
      sha256,
      installedAt: new Date().toISOString(),
      runtimeRoot,
    }
    writeInstalledRecord(options.hostStateDir, record)
    return { runtimeRoot, sha256, record }
  } catch (error) {
    if (oldMoved && existsSync(lkgPath)) {
      if (existsSync(runtimeRoot)) rmSyncWithRetry(runtimeRoot, { recursive: true, force: true })
      renameWithRetry(lkgPath, runtimeRoot)
    }
    throw error
  } finally {
    rmSync(operationRoot, { recursive: true, force: true })
  }
}

export function repairRuntimePackFromLastKnownGood(
  hostStateDir: string,
  runtimePackId: string,
  platformArch: string,
): string | null {
  assertSafeSegment(runtimePackId, 'runtime pack id')
  assertPlatformArch(platformArch)
  const runtimeRoot = path.join(hostStateDir, 'resources', 'runtimes', runtimePackId, platformArch)
  const lkgPath = runtimePackLastKnownGoodPath(hostStateDir, runtimePackId, platformArch)
  const lkgRecordPath = runtimePackLastKnownGoodRecordPath(hostStateDir, runtimePackId, platformArch)
  if (!existsSync(lkgPath)) return null
  const brokenPath = `${runtimeRoot}.broken-${Date.now()}-${process.pid}`
  let brokenMoved = false
  try {
    if (existsSync(runtimeRoot)) {
      renameWithRetry(runtimeRoot, brokenPath)
      brokenMoved = true
    }
    renameWithRetry(lkgPath, runtimeRoot)
    if (existsSync(lkgRecordPath)) {
      const record = JSON.parse(readFileSync(lkgRecordPath, 'utf-8')) as RuntimePackInstalledRecord
      writeInstalledRecord(hostStateDir, { ...record, runtimeRoot, installedAt: new Date().toISOString() })
      rmSync(lkgRecordPath, { force: true })
    }
    if (brokenMoved) rmSyncWithRetry(brokenPath, { recursive: true, force: true })
    return runtimeRoot
  } catch (error) {
    if (!existsSync(runtimeRoot) && brokenMoved && existsSync(brokenPath)) renameWithRetry(brokenPath, runtimeRoot)
    throw error
  }
}

export function readRuntimePackInstalledRecord(
  hostStateDir: string,
  runtimePackId: string,
  platformArch: string,
): RuntimePackInstalledRecord | null {
  const recordPath = runtimePackInstalledRecordPath(hostStateDir, runtimePackId, platformArch)
  if (!existsSync(recordPath)) return null
  try {
    const value = JSON.parse(readFileSync(recordPath, 'utf-8')) as Partial<RuntimePackInstalledRecord>
    if (value.schemaVersion !== 'host-app-runtime-pack-installed-v0' ||
      value.id !== runtimePackId || value.platformArch !== platformArch ||
      typeof value.version !== 'string' || typeof value.sha256 !== 'string' ||
      typeof value.installedAt !== 'string' || typeof value.runtimeRoot !== 'string') return null
    return value as RuntimePackInstalledRecord
  } catch {
    return null
  }
}

async function downloadWithFallback(options: InstallRuntimePackOptions, archivePath: string): Promise<void> {
  let primaryError: unknown
  try {
    await copyUrlToFile(options.artifact.downloadUrl, archivePath, options)
    return
  } catch (error) {
    primaryError = error
    rmSync(archivePath, { force: true })
  }
  if (!options.artifact.fallbackUrl) throw primaryError
  await copyUrlToFile(options.artifact.fallbackUrl, archivePath, options)
}

async function copyUrlToFile(url: string, target: string, options: InstallRuntimePackOptions): Promise<void> {
  assertNotAborted(options.signal)
  const parsed = new URL(url)
  if (parsed.protocol === 'file:') {
    const source = fileURLToPath(parsed)
    writeFileSync(target, readFileSync(source))
    options.onDownloadProgress?.(statSync(target).size, statSync(target).size)
    return
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`runtime pack download URL protocol is unsupported: ${parsed.protocol}`)
  }
  const response = await fetch(parsed, { signal: options.signal })
  if (!response.ok || !response.body) throw new Error(`runtime pack download failed: HTTP ${response.status}`)
  const total = parseContentLength(response.headers.get('content-length'))
  const writer = createWriteStream(target)
  const reader = response.body.getReader()
  let downloaded = 0
  let complete = false
  try {
    while (true) {
      assertNotAborted(options.signal)
      const { done, value } = await reader.read()
      if (done) break
      downloaded += value.byteLength
      if (!writer.write(Buffer.from(value))) await once(writer, 'drain')
      options.onDownloadProgress?.(downloaded, total)
    }
    writer.end()
    await once(writer, 'finish')
    complete = true
  } finally {
    if (!complete) {
      await reader.cancel().catch(() => undefined)
      writer.destroy()
      await once(writer, 'close').catch(() => undefined)
    }
  }
}

function extractRuntimePackArchive(
  archivePath: string,
  stagePath: string,
  pack: HostAppRuntimePackCatalogEntry,
  platformArch: string,
): void {
  const zip = new AdmZip(archivePath)
  const expectedPrefix = `runtimes/${pack.resourceDirectoryName}/${platformArch}/`
  for (const entry of zip.getEntries()) {
    const entryName = normalizeZipEntryName(entry.entryName)
    if (!entryName) continue
    if (!entryName.startsWith(expectedPrefix)) {
      throw new Error(`runtime pack archive entry must be under ${expectedPrefix}: ${entry.entryName}`)
    }
    const relativeName = entryName.slice(expectedPrefix.length)
    if (!relativeName) continue
    const unixMode = (entry.header.attr >>> 16) & 0xffff
    if ((unixMode & 0xf000) === 0xa000) throw new Error(`runtime pack archive symlink is not allowed: ${entry.entryName}`)
    const destination = path.resolve(stagePath, relativeName)
    if (!isPathInside(destination, stagePath)) {
      throw new Error(`runtime pack archive entry escapes install root: ${entry.entryName}`)
    }
    if (entry.isDirectory) {
      mkdirSync(destination, { recursive: true })
      continue
    }
    mkdirSync(path.dirname(destination), { recursive: true })
    writeFileSync(destination, entry.getData())
    if (unixMode & 0o111) chmodSync(destination, unixMode & 0o777)
  }
}

function assertRuntimePackManifest(
  stagePath: string,
  pack: HostAppRuntimePackCatalogEntry,
  platformArch: string,
): void {
  const manifestPath = path.join(stagePath, pack.manifestFileName)
  if (!existsSync(manifestPath) || !statSync(manifestPath).isFile()) {
    throw new Error(`runtime pack manifest is missing: ${pack.manifestFileName}`)
  }
  const value = JSON.parse(readFileSync(manifestPath, 'utf-8')) as Record<string, unknown>
  if (value.schemaVersion !== 'host-app-runtime-pack-v0' || value.id !== pack.id ||
    value.version !== pack.version || value.platformArch !== platformArch ||
    value.runtimeDirectoryName !== pack.resourceDirectoryName) {
    throw new Error(`runtime pack manifest does not match catalog: ${pack.id}`)
  }
}

function normalizeZipEntryName(value: string): string {
  const normalized = value.replaceAll('\\', '/')
  if (normalized.startsWith('/') || /^[a-zA-Z]:\//.test(normalized)) {
    throw new Error(`runtime pack archive entry is absolute: ${value}`)
  }
  const parts = normalized.split('/').filter(Boolean)
  if (parts.some((part) => part === '..')) {
    throw new Error(`runtime pack archive entry escapes install root: ${value}`)
  }
  return parts.join('/')
}

function writeInstalledRecord(hostStateDir: string, record: RuntimePackInstalledRecord): void {
  const recordPath = runtimePackInstalledRecordPath(hostStateDir, record.id, record.platformArch)
  writeJsonAtomic(recordPath, record)
}

function writeJsonAtomic(filePath: string, value: unknown): void {
  const recordPath = filePath
  mkdirSync(path.dirname(recordPath), { recursive: true })
  const tempPath = `${recordPath}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8')
  renameSync(tempPath, recordPath)
}

function runtimePackInstalledRecordPath(hostStateDir: string, id: string, platformArch: string): string {
  return path.join(hostStateDir, 'runtime-pack-install-state', safeFileName(id), `${safeFileName(platformArch)}.json`)
}

function runtimePackLastKnownGoodPath(hostStateDir: string, id: string, platformArch: string): string {
  return path.join(hostStateDir, 'runtime-pack-last-known-good', id, platformArch)
}

function runtimePackLastKnownGoodRecordPath(hostStateDir: string, id: string, platformArch: string): string {
  return path.join(hostStateDir, 'runtime-pack-last-known-good', id, `${platformArch}.json`)
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function normalizeSha256(value: string): string {
  return value.replace(/^sha256:/i, '').toLowerCase()
}

function assertSafeSegment(value: string, field: string): void {
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(value)) throw new Error(`${field} is invalid: ${value}`)
}

function assertSafeFileName(value: string, field: string): void {
  if (!value || value === '.' || value === '..' || value.includes('/') || value.includes('\\')) {
    throw new Error(`${field} is invalid: ${value}`)
  }
}

function assertPlatformArch(value: string): void {
  if (!/^[a-z0-9]+-[a-z0-9_]+$/.test(value)) throw new Error(`platformArch is invalid: ${value}`)
}

function safeFileName(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '-')
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('runtime pack install cancelled')
}

function parseContentLength(value: string | null): number | undefined {
  if (!value) return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

function isPathInside(candidate: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function readDirectoryEntryCount(directory: string): number {
  return existsSync(directory) ? readdirSync(directory).length : 0
}
