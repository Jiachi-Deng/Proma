import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { chmodSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { copyFile, mkdir, readFile, rm } from 'node:fs/promises'
import { get as httpGet, type IncomingMessage } from 'node:http'
import { get as httpsGet } from 'node:https'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import AdmZip from 'adm-zip'
import type {
  HostAppId,
  HostAppInstallationManifest,
  HostAppInstallProgressPayload,
  HostAppManifest,
  HostAppResourceDependency,
  HostAppResourceMount,
  HostAppReleaseChannel,
} from '@proma/shared'
import { renameWithRetry, rmSyncWithRetry } from '../fs-retry'
import { readResourcePackInstalledRecord } from './resource-pack-installer'

export interface HostAppInstallPackageOptions {
  manifest: HostAppManifest
  simulatorRoot: string
  hostStateDir: string
  allowedWorkspaceRoots?: readonly string[]
  runtimePathPrefixes?: readonly string[]
  signal?: AbortSignal
  onProgress?: (payload: HostAppInstallProgressPayload) => void
}

export interface HostAppInstallPackageResult {
  installedPath: string
  sha256: string
  previousInstallBackupPath?: string
}

export type HostAppRollbackPackageOptions = Pick<
  HostAppInstallPackageOptions,
  'manifest' | 'simulatorRoot' | 'hostStateDir' | 'allowedWorkspaceRoots'
>

export interface HostAppRollbackPackageResult {
  installedPath: string
  restoredFromBackupPath: string
}

export interface HostAppInstalledPackageRecord {
  schemaVersion: 'host-app-installed-package-v0'
  id: HostAppId
  version?: string
  channel?: HostAppReleaseChannel
  sha256?: string
  installedAt: string
  installedPath: string
  downloadUrl?: string
  packageManifestPath?: string
  runtimeManifestPath?: string
}

const MAX_REDIRECTS = 5
const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024
const MAX_UNPACKED_BYTES = 4 * 1024 * 1024 * 1024
const HTTP_DOWNLOAD_ATTEMPTS = 3
const HTTP_DOWNLOAD_RETRY_DELAY_MS = 250
const RELEASE_CHANNELS = new Set<HostAppReleaseChannel>(['stable', 'beta', 'canary'])
const PACKAGE_SYMLINKS_MANIFEST = 'SIMULATOR_PACKAGE_SYMLINKS.json'
export async function installHostAppPackage(
  options: HostAppInstallPackageOptions,
): Promise<HostAppInstallPackageResult> {
  assertNotAborted(options.signal)
  const downloadUrl = options.manifest.installation?.downloadUrl
  if (!downloadUrl) throw new Error('模块缺少 downloadUrl')

  const archiveType = options.manifest.installation?.archiveType ?? inferArchiveType(downloadUrl)
  if (archiveType !== 'zip') {
    throw new Error(`暂不支持的模块包格式: ${archiveType}`)
  }

  const targetPath = resolveInstallTargetPath(options)

  const installWorkDir = path.join(options.hostStateDir, 'install-cache', options.manifest.id)
  await mkdir(installWorkDir, { recursive: true })
  const tempRoot = await mkInstallTempDir(installWorkDir)
  const archivePath = path.join(tempRoot, `package.${archiveType}`)
  const extractDir = path.join(tempRoot, 'extracted')
  const installId = `${Date.now()}-${process.pid}`
  const targetParent = path.dirname(targetPath)
  const targetName = path.basename(targetPath)
  const stagePath = path.join(targetParent, `.${targetName}.installing-${installId}`)
  const backupPath = path.join(targetParent, `.${targetName}.previous-${installId}`)
  let backupCreated = false
  let previousInstallBackupPath: string | undefined

  try {
    emitProgress(options, {
      stage: 'downloading',
      total: options.manifest.installation?.sizeBytes,
      message: '正在下载模块包',
    })
    await downloadPackage(options, archivePath)
    assertNotAborted(options.signal)
    emitProgress(options, { stage: 'verifying', message: '正在校验模块包' })
    const sha256 = await computeSha256(archivePath)
    const expectedSha256 = options.manifest.installation?.sha256
    if (expectedSha256 && sha256.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new Error(`模块包 sha256 校验失败: expected ${expectedSha256}, actual ${sha256}`)
    }
    if (!expectedSha256) {
      console.warn(`[Host Apps] ${options.manifest.id} manifest 未提供 sha256，跳过模块包校验`)
    }

    assertNotAborted(options.signal)
    emitProgress(options, { stage: 'extracting', message: '正在解压模块包' })
    mkdirSync(extractDir, { recursive: true })
    extractZipSafely(archivePath, extractDir)
    const payloadRoot = resolvePayloadRoot(extractDir)
    assertExpectedRootMarkers(payloadRoot, options.manifest.installation?.expectedRootMarkers)
    assertPackageMetadataFiles(payloadRoot, options.manifest.installation)
    assertNotAborted(options.signal)
    emitProgress(options, { stage: 'installing', message: '正在安装模块' })
    await mkdir(targetParent, { recursive: true })
    renameWithRetry(payloadRoot, stagePath)

    mountResourcePackDependencies(stagePath, options)
    restorePackageSymlinks(stagePath)
    restoreRuntimeExecutablePermissions(stagePath, options.manifest.installation)
    await materializePackageDependencies(stagePath, options)

    if (existsSync(targetPath)) {
      renameWithRetry(targetPath, backupPath)
      backupCreated = true
    }
    renameWithRetry(stagePath, targetPath)
    if (backupCreated) {
      previousInstallBackupPath = retainLastKnownGoodInstallBackup({
        appId: options.manifest.id,
        backupPath,
        hostStateDir: options.hostStateDir,
        installId,
      })
      backupCreated = false
    }
    writeHostAppInstalledPackageRecord(options, targetPath, sha256)
    emitProgress(options, { stage: 'complete', message: '模块安装完成' })
    return { installedPath: targetPath, sha256, previousInstallBackupPath }
  } catch (error) {
    if (existsSync(stagePath)) {
      rmSyncWithRetry(stagePath, { recursive: true, force: true })
    }
    if (backupCreated && existsSync(backupPath)) {
      if (existsSync(targetPath)) rmSyncWithRetry(targetPath, { recursive: true, force: true })
      backupCreated = false
      renameWithRetry(backupPath, targetPath)
    }
    throw error
  } finally {
    if (backupCreated && existsSync(backupPath)) {
      rmSyncWithRetry(backupPath, { recursive: true, force: true })
    }
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
  }
}

export async function rollbackHostAppPackage(
  options: HostAppRollbackPackageOptions,
): Promise<HostAppRollbackPackageResult> {
  const targetPath = resolveInstallTargetPath(options)
  const rollbackSourcePath = resolveLatestLastKnownGoodInstallBackup(options.hostStateDir, options.manifest.id)
  if (!rollbackSourcePath) {
    throw new Error(`模块没有可回滚的 last-known-good 版本: ${options.manifest.name}`)
  }

  const rollbackId = `${Date.now()}-${process.pid}`
  const targetParent = path.dirname(targetPath)
  const targetName = path.basename(targetPath)
  const currentPath = path.join(targetParent, `.${targetName}.rollback-current-${rollbackId}`)
  let currentMoved = false

  try {
    await mkdir(targetParent, { recursive: true })
    if (existsSync(targetPath)) {
      renameWithRetry(targetPath, currentPath)
      currentMoved = true
    }
    renameWithRetry(rollbackSourcePath, targetPath)
    if (currentMoved) {
      rmSyncWithRetry(currentPath, { recursive: true, force: true })
      currentMoved = false
    }
    writeHostAppInstalledPackageRecordFromInstalledRoot(options, targetPath)
    return { installedPath: targetPath, restoredFromBackupPath: rollbackSourcePath }
  } catch (error) {
    if (existsSync(targetPath)) {
      rmSyncWithRetry(targetPath, { recursive: true, force: true })
    }
    if (currentMoved && existsSync(currentPath)) {
      currentMoved = false
      renameWithRetry(currentPath, targetPath)
    }
    throw error
  } finally {
    if (currentMoved && existsSync(currentPath)) {
      rmSyncWithRetry(currentPath, { recursive: true, force: true })
    }
  }
}

export function hasHostAppRollbackBackup(hostStateDir: string, appId: string): boolean {
  return resolveLatestLastKnownGoodInstallBackup(hostStateDir, appId) != null
}

export function readHostAppInstalledPackageRecord(
  hostStateDir: string,
  appId: HostAppId,
): HostAppInstalledPackageRecord | null {
  const recordPath = resolveInstalledPackageRecordPath(hostStateDir, appId)
  if (!existsSync(recordPath)) return null

  try {
    const value = JSON.parse(readFileSync(recordPath, 'utf-8')) as unknown
    if (!isInstalledPackageRecord(value, appId)) return null
    return value
  } catch {
    return null
  }
}

function writeHostAppInstalledPackageRecord(
  options: HostAppInstallPackageOptions,
  installedPath: string,
  sha256: string,
): void {
  const packageMetadata = readInstalledPackageMetadata(installedPath, options.manifest.installation)
  writeInstalledPackageRecord(options.hostStateDir, {
    schemaVersion: 'host-app-installed-package-v0',
    id: options.manifest.id,
    version: packageMetadata.version ?? options.manifest.installation?.version,
    channel: packageMetadata.channel ?? options.manifest.installation?.channel,
    sha256,
    installedAt: new Date().toISOString(),
    installedPath,
    downloadUrl: options.manifest.installation?.downloadUrl,
    packageManifestPath: options.manifest.installation?.packageManifestPath,
    runtimeManifestPath: options.manifest.installation?.runtimeManifestPath,
  })
}

function writeHostAppInstalledPackageRecordFromInstalledRoot(
  options: HostAppRollbackPackageOptions,
  installedPath: string,
): void {
  const packageMetadata = readInstalledPackageMetadata(installedPath, options.manifest.installation)
  writeInstalledPackageRecord(options.hostStateDir, {
    schemaVersion: 'host-app-installed-package-v0',
    id: options.manifest.id,
    version: packageMetadata.version,
    channel: packageMetadata.channel ?? options.manifest.installation?.channel,
    installedAt: new Date().toISOString(),
    installedPath,
    packageManifestPath: options.manifest.installation?.packageManifestPath,
    runtimeManifestPath: options.manifest.installation?.runtimeManifestPath,
  })
}

function writeInstalledPackageRecord(hostStateDir: string, record: HostAppInstalledPackageRecord): void {
  const recordPath = resolveInstalledPackageRecordPath(hostStateDir, record.id)
  mkdirSync(path.dirname(recordPath), { recursive: true })
  const tempPath = `${recordPath}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tempPath, `${JSON.stringify(omitUndefinedValues(record), null, 2)}\n`, 'utf-8')
  renameWithRetry(tempPath, recordPath)
}

function resolveInstalledPackageRecordPath(hostStateDir: string, appId: HostAppId): string {
  return path.join(hostStateDir, 'install-state', `${appId}.json`)
}

function readInstalledPackageMetadata(
  installedPath: string,
  installation?: HostAppInstallationManifest,
): { version?: string; channel?: HostAppReleaseChannel } {
  const packageManifestPath = installation?.packageManifestPath
  if (!packageManifestPath) return {}
  const resolvedPackageManifestPath = path.resolve(installedPath, packageManifestPath)
  if (!isPathInside(resolvedPackageManifestPath, path.resolve(installedPath))) return {}
  if (!existsSync(resolvedPackageManifestPath)) return {}

  try {
    const value = JSON.parse(readFileSync(resolvedPackageManifestPath, 'utf-8')) as {
      version?: unknown
      channel?: unknown
    }
    const version = typeof value.version === 'string' && value.version.trim().length > 0
      ? value.version.trim()
      : undefined
    const channel = typeof value.channel === 'string' && RELEASE_CHANNELS.has(value.channel as HostAppReleaseChannel)
      ? value.channel as HostAppReleaseChannel
      : undefined
    return { version, channel }
  } catch {
    return {}
  }
}

function isInstalledPackageRecord(value: unknown, appId: HostAppId): value is HostAppInstalledPackageRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Partial<HostAppInstalledPackageRecord>
  return record.schemaVersion === 'host-app-installed-package-v0' &&
    record.id === appId &&
    (record.channel == null || RELEASE_CHANNELS.has(record.channel)) &&
    typeof record.installedAt === 'string' &&
    typeof record.installedPath === 'string'
}

function retainLastKnownGoodInstallBackup(options: {
  appId: string
  backupPath: string
  hostStateDir: string
  installId: string
}): string {
  const backupRoot = path.join(options.hostStateDir, 'last-known-good', options.appId)
  const retainedPath = path.join(backupRoot, options.installId)
  mkdirSync(backupRoot, { recursive: true })
  renameWithRetry(options.backupPath, retainedPath)
  pruneLastKnownGoodInstallBackups(backupRoot, retainedPath)
  return retainedPath
}

function resolveLatestLastKnownGoodInstallBackup(hostStateDir: string, appId: string): string | null {
  const backupRoot = resolveLastKnownGoodInstallBackupRoot(hostStateDir, appId)
  if (!existsSync(backupRoot)) return null
  const backupPaths = readdirSync(backupRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join(backupRoot, entry.name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)

  return backupPaths[0] ?? null
}

function resolveLastKnownGoodInstallBackupRoot(hostStateDir: string, appId: string): string {
  return path.join(hostStateDir, 'last-known-good', appId)
}

function pruneLastKnownGoodInstallBackups(backupRoot: string, retainedPath: string): void {
  const keepName = path.basename(retainedPath)
  for (const entry of readdirSync(backupRoot, { withFileTypes: true })) {
    if (entry.name === keepName) continue
    rmSyncWithRetry(path.join(backupRoot, entry.name), { recursive: true, force: true })
  }
}

function resolveInstallTargetPath(options: HostAppInstallPackageOptions): string {
  const targetPath = path.resolve(options.simulatorRoot, options.manifest.workspacePath)
  const allowedRoots = resolveAllowedWorkspaceRoots(options.simulatorRoot, options.allowedWorkspaceRoots)
  if (!allowedRoots.some((root) => isPathInside(targetPath, root))) {
    throw new Error(`模块安装路径必须位于允许的 workspace 根目录内: ${options.manifest.workspacePath}`)
  }
  return targetPath
}

function resolveAllowedWorkspaceRoots(
  simulatorRoot: string,
  allowedWorkspaceRoots?: readonly string[],
): string[] {
  const roots = allowedWorkspaceRoots?.length
    ? allowedWorkspaceRoots
    : [path.resolve(simulatorRoot, 'vendor')]
  return roots.map((root) => path.resolve(simulatorRoot, root))
}

async function mkInstallTempDir(installWorkDir: string): Promise<string> {
  const parentDir = existsSync(installWorkDir) ? installWorkDir : tmpdir()
  const { mkdtemp } = await import('node:fs/promises')
  return mkdtemp(path.join(parentDir, 'install-'))
}

function inferArchiveType(downloadUrl: string): 'zip' {
  const pathname = readUrlPathname(downloadUrl)
  if (!pathname.toLowerCase().endsWith('.zip')) {
    throw new Error(`暂不支持的模块包 URL，当前只支持 .zip: ${downloadUrl}`)
  }
  return 'zip'
}

function readUrlPathname(value: string): string {
  try {
    return new URL(value).pathname
  } catch {
    return value
  }
}

async function downloadPackage(
  options: HostAppInstallPackageOptions,
  filePath: string,
): Promise<void> {
  const manifest = options.manifest
  const urls = [manifest.installation?.downloadUrl, manifest.installation?.fallbackUrl]
    .filter((url): url is string => Boolean(url))
  let lastError: unknown = null

  for (const url of urls) {
    const attempts = getDownloadAttempts(url)

    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        assertNotAborted(options.signal)
        await downloadToFile(
          url,
          filePath,
          manifest.installation?.sizeBytes,
          options.signal,
          (downloaded, total) => {
            emitProgress(options, {
              stage: 'downloading',
              downloaded,
              total,
              message: formatDownloadMessage(attempt, attempts),
            })
          },
        )
        return
      } catch (error) {
        lastError = error
        await rm(filePath, { force: true }).catch(() => undefined)
        if (!shouldRetryDownload(url, error) || attempt === attempts) break
        await sleepWithAbort(HTTP_DOWNLOAD_RETRY_DELAY_MS * attempt, options.signal)
      }
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`模块包下载失败: ${manifest.name}`)
}

function getDownloadAttempts(downloadUrl: string): number {
  try {
    const protocol = new URL(downloadUrl).protocol
    return protocol === 'http:' || protocol === 'https:' ? HTTP_DOWNLOAD_ATTEMPTS : 1
  } catch {
    return 1
  }
}

function formatDownloadMessage(attempt: number, attempts: number): string {
  return attempts > 1 && attempt > 1
    ? `正在重试下载模块包 (${attempt}/${attempts})`
    : '正在下载模块包'
}

function shouldRetryDownload(downloadUrl: string, error: unknown): boolean {
  let protocol = ''
  try {
    protocol = new URL(downloadUrl).protocol
  } catch {
    return false
  }
  if (protocol !== 'http:' && protocol !== 'https:') return false

  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('模块安装已取消')) return false
  if (/HTTP 5\d\d\b/.test(message) || /HTTP \?/.test(message)) return true
  return /\b(ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN)\b/i.test(message) ||
    /socket hang up|network timeout/i.test(message)
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  assertNotAborted(signal)

  return new Promise((resolveSleep, rejectSleep) => {
    const timeout = setTimeout(() => {
      cleanup()
      resolveSleep()
    }, ms)
    const abort = () => {
      clearTimeout(timeout)
      cleanup()
      rejectSleep(new Error('模块安装已取消'))
    }
    const cleanup = () => {
      signal?.removeEventListener('abort', abort)
    }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

async function downloadToFile(
  downloadUrl: string,
  filePath: string,
  expectedSizeBytes?: number,
  signal?: AbortSignal,
  onProgress?: (downloaded: number, total?: number) => void,
): Promise<void> {
  assertNotAborted(signal)
  const parsed = new URL(downloadUrl)
  if (parsed.protocol === 'file:') {
    await copyFile(parsed, filePath)
    assertFileSize(filePath, expectedSizeBytes, MAX_ARCHIVE_BYTES)
    onProgress?.(statSync(filePath).size, expectedSizeBytes ?? statSync(filePath).size)
    return
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`模块包下载 URL 协议不支持: ${parsed.protocol}`)
  }

  await downloadHttpToFile(parsed.toString(), filePath, MAX_REDIRECTS, expectedSizeBytes, signal, onProgress)
  assertFileSize(filePath, expectedSizeBytes, MAX_ARCHIVE_BYTES)
}

function downloadHttpToFile(
  downloadUrl: string,
  filePath: string,
  redirectsLeft: number,
  expectedSizeBytes?: number,
  signal?: AbortSignal,
  onProgress?: (downloaded: number, total?: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    assertNotAborted(signal)
    const parsed = new URL(downloadUrl)
    const get = parsed.protocol === 'http:' ? httpGet : httpsGet
    let settled = false
    let responseStream: IncomingMessage | null = null
    let fileStream: ReturnType<typeof createWriteStream> | null = null

    const cleanup = () => {
      signal?.removeEventListener('abort', abort)
    }
    const resolveOnce = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const rejectOnce = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const abort = () => {
      const error = new Error('模块安装已取消')
      responseStream?.destroy(error)
      fileStream?.destroy(error)
      request.destroy(error)
      rejectOnce(error)
    }

    const request = get(downloadUrl, (response: IncomingMessage) => {
      if (signal?.aborted) {
        response.resume()
        rejectOnce(new Error('模块安装已取消'))
        return
      }
      responseStream = response
      const statusCode = response.statusCode ?? 0
      if (statusCode >= 300 && statusCode < 400 && response.headers.location) {
        response.resume()
        if (redirectsLeft <= 0) {
          rejectOnce(new Error('模块包下载重定向次数过多'))
          return
        }
        const nextUrl = new URL(response.headers.location, parsed).toString()
        downloadHttpToFile(nextUrl, filePath, redirectsLeft - 1, expectedSizeBytes, signal, onProgress).then(resolveOnce, rejectOnce)
        return
      }

      if (statusCode < 200 || statusCode >= 300) {
        response.resume()
        rejectOnce(new Error(`模块包下载失败: HTTP ${statusCode || '?'}`))
        return
      }

      const contentLength = Number(response.headers['content-length'] ?? 0)
      if (contentLength > MAX_ARCHIVE_BYTES) {
        response.resume()
        rejectOnce(new Error('模块包过大'))
        return
      }
      if (expectedSizeBytes && contentLength > 0 && contentLength !== expectedSizeBytes) {
        response.resume()
        rejectOnce(new Error(`模块包大小不一致: expected ${expectedSizeBytes}, actual ${contentLength}`))
        return
      }

      fileStream = createWriteStream(filePath)
      const total = contentLength > 0 ? contentLength : expectedSizeBytes
      let downloaded = 0
      let lastEmit = 0

      response.on('data', (chunk: Buffer) => {
        downloaded += chunk.length
        const now = Date.now()
        if (now - lastEmit >= 250 || (total != null && downloaded >= total)) {
          lastEmit = now
          onProgress?.(downloaded, total)
        }
      })

      pipeline(response, fileStream).then(
        () => {
          onProgress?.(downloaded, total)
          resolveOnce()
        },
        (error) => {
          rejectOnce(error)
        },
      )
    })

    signal?.addEventListener('abort', abort, { once: true })
    request.on('error', (error) => {
      rejectOnce(error)
    })
  })
}

async function computeSha256(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk)
  }
  return hash.digest('hex')
}

function extractZipSafely(archivePath: string, targetDir: string): void {
  const zip = new AdmZip(archivePath)
  const resolvedTarget = path.resolve(targetDir)
  let unpackedBytes = 0

  for (const entry of zip.getEntries()) {
    if (isZipSymlink(entry)) {
      throw new Error(`模块包包含符号链接，已拒绝解压: ${entry.entryName}`)
    }
    const entryPath = path.resolve(targetDir, entry.entryName)
    const relativeEntryPath = path.relative(resolvedTarget, entryPath)
    if (
      relativeEntryPath === '..' ||
      relativeEntryPath.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relativeEntryPath)
    ) {
      throw new Error(`模块包包含非法路径，已拒绝解压: ${entry.entryName}`)
    }
    unpackedBytes += entry.header.size
    if (unpackedBytes > MAX_UNPACKED_BYTES) {
      throw new Error('模块包解压后体积过大')
    }
  }

  zip.extractAllTo(targetDir, true)
}

function resolvePayloadRoot(extractDir: string): string {
  const entries = readdirSync(extractDir, { withFileTypes: true })
    .filter((entry) => entry.name !== '__MACOSX' && entry.name !== '.DS_Store')
  if (entries.length === 1 && entries[0]?.isDirectory()) {
    return path.join(extractDir, entries[0].name)
  }
  return extractDir
}

function assertExpectedRootMarkers(payloadRoot: string, expectedRootMarkers?: readonly string[]): void {
  if (!expectedRootMarkers?.length) return

  const missingMarkers = expectedRootMarkers.filter((marker) => !existsSync(path.join(payloadRoot, marker)))
  if (missingMarkers.length > 0) {
    throw new Error(`模块包根目录缺少必要文件: ${missingMarkers.join(', ')}`)
  }
}

function assertPackageMetadataFiles(payloadRoot: string, installation?: HostAppInstallationManifest): void {
  const metadataPaths = [
    installation?.packageManifestPath,
    installation?.runtimeManifestPath,
    installation?.dependencyMaterializationReportPath,
  ].filter((value): value is string => Boolean(value))

  if (metadataPaths.length === 0) return

  const resolvedPayloadRoot = path.resolve(payloadRoot)
  const missingMetadataFiles: string[] = []
  for (const metadataPath of metadataPaths) {
    const resolvedMetadataPath = path.resolve(payloadRoot, metadataPath)
    if (!isPathInside(resolvedMetadataPath, resolvedPayloadRoot)) {
      throw new Error(`模块包 metadata 路径越界: ${metadataPath}`)
    }
    if (!existsSync(resolvedMetadataPath)) missingMetadataFiles.push(metadataPath)
  }

  if (missingMetadataFiles.length > 0) {
    throw new Error(`模块包缺少 package metadata 文件: ${missingMetadataFiles.join(', ')}`)
  }
}

function mountResourcePackDependencies(
  packageRoot: string,
  options: HostAppInstallPackageOptions,
): void {
  const dependencies = options.manifest.installation?.resourceDependencies ?? []
  if (dependencies.length === 0) return

  const resolvedPackageRoot = path.resolve(packageRoot)
  for (const dependency of dependencies) {
    const mounts = dependency.mounts ?? []
    if (mounts.length === 0) continue
    if ((dependency.delivery ?? 'resource-pack') !== 'resource-pack') {
      throw new Error(`模块 resource dependency mount 只支持 resource-pack delivery: ${dependency.id}`)
    }

    const record = readResourcePackInstalledRecord(options.hostStateDir, dependency.id)
    if (!record) {
      throw new Error(`模块 resource dependency 未安装，无法挂载: ${dependency.id}`)
    }
    const resourceRoot = path.resolve(record.resourceRoot)
    if (!pathExists(resourceRoot) || !statSync(resourceRoot).isDirectory()) {
      throw new Error(`模块 resource dependency 根目录不可用: ${dependency.id}`)
    }

    for (const mount of mounts) {
      mountResourcePackDependency({
        dependency,
        mount,
        packageRoot: resolvedPackageRoot,
        resourceRoot,
      })
    }
  }
}

function mountResourcePackDependency(options: {
  dependency: HostAppResourceDependency
  mount: HostAppResourceMount
  packageRoot: string
  resourceRoot: string
}): void {
  const kind = options.mount.kind ?? 'symlink-directory'
  if (kind !== 'symlink-directory') {
    throw new Error(`模块 resource dependency mount 类型不支持: ${String(options.mount.kind)}`)
  }
  if (options.mount.source.trim().length === 0 || options.mount.target.trim().length === 0) {
    throw new Error(`模块 resource dependency mount 路径不能为空: ${options.dependency.id}`)
  }

  const sourcePath = path.resolve(options.resourceRoot, options.mount.source)
  if (!isPathInside(sourcePath, options.resourceRoot)) {
    throw new Error(`模块 resource dependency mount source 越界: ${options.dependency.id}:${options.mount.source}`)
  }
  if (!pathExists(sourcePath) || !statSync(sourcePath).isDirectory()) {
    throw new Error(`模块 resource dependency mount source 不存在: ${options.dependency.id}:${options.mount.source}`)
  }

  const targetPath = path.resolve(options.packageRoot, options.mount.target)
  if (!isPathInside(targetPath, options.packageRoot)) {
    throw new Error(`模块 resource dependency mount target 越界: ${options.dependency.id}:${options.mount.target}`)
  }
  if (pathExists(targetPath)) {
    throw new Error(`模块 resource dependency mount target 已存在: ${options.dependency.id}:${options.mount.target}`)
  }

  mkdirSync(path.dirname(targetPath), { recursive: true })
  symlinkSync(sourcePath, targetPath, process.platform === 'win32' ? 'junction' : 'dir')
  if (!existsSync(targetPath)) {
    throw new Error(`模块 resource dependency mount 创建失败: ${options.dependency.id}:${options.mount.target}`)
  }
}

async function materializePackageDependencies(
  packageRoot: string,
  options: HostAppInstallPackageOptions,
): Promise<void> {
  const reportPath = options.manifest.installation?.dependencyMaterializationReportPath
  if (!reportPath) return

  const resolvedReportPath = path.resolve(packageRoot, reportPath)
  if (!isPathInside(resolvedReportPath, path.resolve(packageRoot))) {
    throw new Error(`模块包 dependency materialization 路径越界: ${reportPath}`)
  }

  const report = await readDependencyMaterializationReport(resolvedReportPath)
  if (report.nodeModulesBundled === true) return
  const command = report.isolatedInstallRootVerification?.installCommand
  if (!isAllowedDependencyMaterializationCommand(command)) {
    throw new Error(`模块包 dependency materialization 命令不受支持: ${JSON.stringify(command)}`)
  }
  if (report.installRoot !== '.') {
    throw new Error(`模块包 dependency materialization installRoot 不受支持: ${String(report.installRoot)}`)
  }

  assertNotAborted(options.signal)
  emitProgress(options, {
    stage: 'installing',
    message: '正在准备模块依赖',
  })
  await runDependencyMaterializationCommand(command, packageRoot, options, options.signal)
}

async function readDependencyMaterializationReport(filePath: string): Promise<{
  installRoot?: unknown
  nodeModulesBundled?: unknown
  isolatedInstallRootVerification?: {
    installCommand?: unknown
  }
}> {
  let value: unknown
  try {
    value = JSON.parse(await readFile(filePath, 'utf-8')) as unknown
  } catch (error) {
    throw new Error(`模块包 dependency materialization report 解析失败: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (!value || typeof value !== 'object') {
    throw new Error('模块包 dependency materialization report 必须是对象')
  }

  return value as {
    installRoot?: unknown
    nodeModulesBundled?: unknown
    isolatedInstallRootVerification?: {
      installCommand?: unknown
    }
  }
}

function restorePackageSymlinks(packageRoot: string): void {
  const manifestPath = path.join(packageRoot, PACKAGE_SYMLINKS_MANIFEST)
  if (!existsSync(manifestPath)) return

  const value = JSON.parse(readFileSync(manifestPath, 'utf-8')) as unknown
  if (!value || typeof value !== 'object') {
    throw new Error('模块包 symlink manifest 必须是对象')
  }
  const manifest = value as {
    links?: Array<{ path?: unknown; target?: unknown }>
  }
  if (!Array.isArray(manifest.links)) {
    throw new Error('模块包 symlink manifest 缺少 links')
  }

  const resolvedPackageRoot = path.resolve(packageRoot)
  for (const link of manifest.links) {
    if (typeof link.path !== 'string' || typeof link.target !== 'string') {
      throw new Error('模块包 symlink manifest 包含非法 link')
    }
    const linkPath = path.resolve(packageRoot, link.path)
    if (!isPathInside(linkPath, resolvedPackageRoot)) {
      throw new Error(`模块包 symlink 路径越界: ${link.path}`)
    }
    const targetPath = path.resolve(path.dirname(linkPath), link.target)
    if (!isPathInside(targetPath, resolvedPackageRoot)) {
      throw new Error(`模块包 symlink target 越界: ${link.path}`)
    }
    if (existsSync(linkPath)) {
      throw new Error(`模块包 symlink 路径已存在: ${link.path}`)
    }
    mkdirSync(path.dirname(linkPath), { recursive: true })
    symlinkSync(link.target, linkPath)
  }
  for (const link of manifest.links) {
    const linkPath = path.resolve(packageRoot, link.path as string)
    const targetPath = path.resolve(path.dirname(linkPath), link.target as string)
    if (!existsSync(targetPath)) {
      throw new Error(`模块包 symlink target 不存在: ${link.path}`)
    }
  }
}

function restoreRuntimeExecutablePermissions(
  packageRoot: string,
  installation?: HostAppInstallationManifest,
): void {
  if (process.platform === 'win32') return
  const runtimeManifestPath = installation?.runtimeManifestPath
  if (!runtimeManifestPath) return

  const resolvedPackageRoot = path.resolve(packageRoot)
  const resolvedRuntimeManifestPath = path.resolve(packageRoot, runtimeManifestPath)
  if (!isPathInside(resolvedRuntimeManifestPath, resolvedPackageRoot) || !existsSync(resolvedRuntimeManifestPath)) return

  let runtimeCommand: unknown
  try {
    const value = JSON.parse(readFileSync(resolvedRuntimeManifestPath, 'utf-8')) as {
      runtime?: {
        command?: unknown
      }
    }
    runtimeCommand = value.runtime?.command
  } catch (error) {
    throw new Error(`模块包 runtime manifest 解析失败: ${error instanceof Error ? error.message : String(error)}`)
  }

  if (!Array.isArray(runtimeCommand) || typeof runtimeCommand[0] !== 'string') return
  const command = runtimeCommand[0]
  if (!isPackageRelativeCommand(command)) return

  const executablePath = path.resolve(packageRoot, command)
  if (!isPathInside(executablePath, resolvedPackageRoot)) {
    throw new Error(`模块包 runtime command 越界: ${command}`)
  }
  if (!existsSync(executablePath)) return
  const stats = statSync(executablePath)
  if (!stats.isFile()) return
  chmodSync(executablePath, stats.mode | 0o755)
}

function isPackageRelativeCommand(command: string): boolean {
  if (path.isAbsolute(command)) return false
  return command.startsWith(`.${path.sep}`) || command.startsWith('./') || command.includes(path.sep)
}

type DependencyMaterializationCommand =
  | ['bun', 'install', '--offline']
  | ['bun', 'install', '--frozen-lockfile']
  | ['bun', 'install', '--production', '--frozen-lockfile']
  | ['corepack', 'pnpm', 'install', '--prod', '--no-frozen-lockfile']

function isAllowedDependencyMaterializationCommand(command: unknown): command is DependencyMaterializationCommand {
  if (!Array.isArray(command)) return false
  if (
    command.length === 3 &&
    command[0] === 'bun' &&
    command[1] === 'install' &&
    (command[2] === '--offline' || command[2] === '--frozen-lockfile')
  ) {
    return true
  }
  if (
    command.length === 4 &&
    command[0] === 'bun' &&
    command[1] === 'install' &&
    command[2] === '--production' &&
    command[3] === '--frozen-lockfile'
  ) {
    return true
  }
  return command.length === 5 &&
    command[0] === 'corepack' &&
    command[1] === 'pnpm' &&
    command[2] === 'install' &&
    command[3] === '--prod' &&
    command[4] === '--no-frozen-lockfile'
}

function runDependencyMaterializationCommand(
  command: DependencyMaterializationCommand,
  cwd: string,
  options: HostAppInstallPackageOptions,
  signal?: AbortSignal,
): Promise<void> {
  assertNotAborted(signal)

  return new Promise((resolve, reject) => {
    let settled = false
    let outputTail = ''
    const appendOutput = (chunk: Buffer | string) => {
      outputTail = `${outputTail}${chunk.toString()}`.slice(-20_000)
    }
    const child = spawn(command[0], command.slice(1), {
      cwd,
      env: buildDependencyMaterializationEnv(options),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const cleanup = () => {
      signal?.removeEventListener('abort', abort)
    }
    const rejectOnce = (error: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const resolveOnce = () => {
      if (settled) return
      settled = true
      cleanup()
      resolve()
    }
    const abort = () => {
      child.kill('SIGTERM')
      rejectOnce(new Error('模块安装已取消'))
    }

    child.stdout.on('data', appendOutput)
    child.stderr.on('data', appendOutput)
    child.once('error', (error) => {
      rejectOnce(new Error(`模块依赖准备失败: ${error.message}`))
    })
    child.once('exit', (code, signalCode) => {
      if (code === 0) {
        resolveOnce()
        return
      }

      rejectOnce(new Error([
        `模块依赖准备失败: ${command.join(' ')} exited with ${code ?? signalCode ?? 'unknown'}`,
        outputTail.trim(),
      ].filter(Boolean).join('\n')))
    })

    signal?.addEventListener('abort', abort, { once: true })
  })
}

function buildDependencyMaterializationEnv(options: HostAppInstallPackageOptions): NodeJS.ProcessEnv {
  const installEnvDir = path.join(options.hostStateDir, 'install-env', options.manifest.id)
  return {
    HOME: path.join(installEnvDir, 'home'),
    PATH: prependPathPrefixes(options.runtimePathPrefixes, process.env.PATH),
    SHELL: process.env.SHELL,
    TMPDIR: process.env.TMPDIR,
    USER: process.env.USER,
    LANG: process.env.LANG,
    LC_ALL: process.env.LC_ALL,
    LC_CTYPE: process.env.LC_CTYPE,
    HUSKY: '0',
    NO_COLOR: '1',
    PROMA_HOST_APP_ID: options.manifest.id,
    PROMA_HOST_STATE_DIR: options.hostStateDir,
    XDG_CONFIG_HOME: path.join(installEnvDir, 'config'),
    XDG_DATA_HOME: path.join(installEnvDir, 'data'),
    XDG_CACHE_HOME: path.join(installEnvDir, 'cache'),
    XDG_STATE_HOME: path.join(installEnvDir, 'state'),
    COREPACK_HOME: path.join(installEnvDir, 'corepack'),
    PNPM_HOME: path.join(installEnvDir, 'pnpm-home'),
    npm_config_cache: path.join(installEnvDir, 'npm-cache'),
    npm_config_store_dir: path.join(installEnvDir, 'pnpm-store'),
    ...pickDependencyMaterializationPassthroughEnv(process.env),
  }
}

function pickDependencyMaterializationPassthroughEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const keys = [
    'ALL_PROXY',
    'BUN_INSTALL',
    'HTTPS_PROXY',
    'HTTP_PROXY',
    'NODE_EXTRA_CA_CERTS',
    'NO_PROXY',
    'SSL_CERT_DIR',
    'SSL_CERT_FILE',
    'all_proxy',
    'https_proxy',
    'http_proxy',
    'no_proxy',
    'npm_config_cafile',
    'npm_config_registry',
    'npm_config_strict_ssl',
  ]
  const picked: NodeJS.ProcessEnv = {}
  for (const key of keys) {
    const value = env[key]
    if (value) picked[key] = value
  }
  return picked
}

function prependPathPrefixes(prefixes: readonly string[] | undefined, existingPath: string | undefined): string | undefined {
  const runtimePaths = Array.from(new Set((prefixes ?? []).map((item) => item.trim()).filter(Boolean)))
  return [...runtimePaths, existingPath].filter((item): item is string => Boolean(item)).join(path.delimiter)
}

function isZipSymlink(entry: AdmZip.IZipEntry): boolean {
  const fileType = (entry.header.attr >>> 16) & 0o170000
  return fileType === 0o120000
}

function assertFileSize(filePath: string, expectedSizeBytes: number | undefined, maxBytes: number): void {
  const stats = statSync(filePath)
  if (stats.size > maxBytes) throw new Error('模块包过大')
  if (expectedSizeBytes && stats.size !== expectedSizeBytes) {
    throw new Error(`模块包大小不一致: expected ${expectedSizeBytes}, actual ${stats.size}`)
  }
}

function emitProgress(
  options: HostAppInstallPackageOptions,
  payload: Omit<HostAppInstallProgressPayload, 'id'>,
): void {
  options.onProgress?.({
    id: options.manifest.id,
    ...payload,
  })
}

function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error('模块安装已取消')
}

function isPathInside(childPath: string, parentPath: string): boolean {
  const relativePath = path.relative(parentPath, childPath)
  return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath))
}

function pathExists(filePath: string): boolean {
  try {
    lstatSync(filePath)
    return true
  } catch {
    return false
  }
}

function omitUndefinedValues<T extends object>(value: T): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined))
}
