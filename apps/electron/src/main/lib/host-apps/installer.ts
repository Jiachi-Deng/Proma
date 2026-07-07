import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { copyFile, mkdir, rm } from 'node:fs/promises'
import { get as httpGet, type IncomingMessage } from 'node:http'
import { get as httpsGet } from 'node:https'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import AdmZip from 'adm-zip'
import type { HostAppManifest } from '@proma/shared'
import { renameWithRetry, rmSyncWithRetry } from '../fs-retry'

export interface HostAppInstallPackageOptions {
  manifest: HostAppManifest
  simulatorRoot: string
  hostStateDir: string
  allowedWorkspaceRoots?: readonly string[]
}

export interface HostAppInstallPackageResult {
  installedPath: string
  sha256: string
}

const MAX_REDIRECTS = 5
const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024 * 1024
const MAX_UNPACKED_BYTES = 4 * 1024 * 1024 * 1024

export async function installHostAppPackage(
  options: HostAppInstallPackageOptions,
): Promise<HostAppInstallPackageResult> {
  const downloadUrl = options.manifest.installation?.downloadUrl
  if (!downloadUrl) throw new Error('模块缺少 downloadUrl')

  const archiveType = options.manifest.installation?.archiveType ?? inferArchiveType(downloadUrl)
  if (archiveType !== 'zip') {
    throw new Error(`暂不支持的模块包格式: ${archiveType}`)
  }

  const targetPath = resolveInstallTargetPath(options)
  if (existsSync(targetPath)) {
    throw new Error(`模块目录已存在，拒绝覆盖: ${targetPath}`)
  }

  const installWorkDir = path.join(options.hostStateDir, 'install-cache', options.manifest.id)
  await mkdir(installWorkDir, { recursive: true })
  const tempRoot = await mkInstallTempDir(installWorkDir)
  const archivePath = path.join(tempRoot, `package.${archiveType}`)
  const extractDir = path.join(tempRoot, 'extracted')
  const stagePath = path.join(path.dirname(targetPath), `.${path.basename(targetPath)}.installing-${Date.now()}`)

  try {
    await downloadPackage(options.manifest, archivePath)
    const sha256 = await computeSha256(archivePath)
    const expectedSha256 = options.manifest.installation?.sha256
    if (expectedSha256 && sha256.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new Error(`模块包 sha256 校验失败: expected ${expectedSha256}, actual ${sha256}`)
    }
    if (!expectedSha256) {
      console.warn(`[Host Apps] ${options.manifest.id} manifest 未提供 sha256，跳过模块包校验`)
    }

    mkdirSync(extractDir, { recursive: true })
    extractZipSafely(archivePath, extractDir)
    const payloadRoot = resolvePayloadRoot(extractDir)
    assertExpectedRootMarkers(payloadRoot, options.manifest.installation?.expectedRootMarkers)
    await mkdir(path.dirname(targetPath), { recursive: true })
    renameWithRetry(payloadRoot, stagePath)

    if (existsSync(targetPath)) {
      throw new Error(`模块目录已在安装过程中被创建，拒绝覆盖: ${targetPath}`)
    }
    renameWithRetry(stagePath, targetPath)
    return { installedPath: targetPath, sha256 }
  } catch (error) {
    if (existsSync(stagePath)) {
      rmSyncWithRetry(stagePath, { recursive: true, force: true })
    }
    throw error
  } finally {
    await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined)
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

async function downloadPackage(manifest: HostAppManifest, filePath: string): Promise<void> {
  const urls = [manifest.installation?.downloadUrl, manifest.installation?.fallbackUrl]
    .filter((url): url is string => Boolean(url))
  let lastError: unknown = null

  for (const url of urls) {
    try {
      await downloadToFile(url, filePath, manifest.installation?.sizeBytes)
      return
    } catch (error) {
      lastError = error
      await rm(filePath, { force: true }).catch(() => undefined)
    }
  }

  throw lastError instanceof Error ? lastError : new Error(`模块包下载失败: ${manifest.name}`)
}

async function downloadToFile(
  downloadUrl: string,
  filePath: string,
  expectedSizeBytes?: number,
): Promise<void> {
  const parsed = new URL(downloadUrl)
  if (parsed.protocol === 'file:') {
    await copyFile(parsed, filePath)
    assertFileSize(filePath, expectedSizeBytes, MAX_ARCHIVE_BYTES)
    return
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`模块包下载 URL 协议不支持: ${parsed.protocol}`)
  }

  await downloadHttpToFile(parsed.toString(), filePath, MAX_REDIRECTS, expectedSizeBytes)
  assertFileSize(filePath, expectedSizeBytes, MAX_ARCHIVE_BYTES)
}

function downloadHttpToFile(
  downloadUrl: string,
  filePath: string,
  redirectsLeft: number,
  expectedSizeBytes?: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(downloadUrl)
    const get = parsed.protocol === 'http:' ? httpGet : httpsGet

    const request = get(downloadUrl, (response: IncomingMessage) => {
      const statusCode = response.statusCode ?? 0
      if (statusCode >= 300 && statusCode < 400 && response.headers.location) {
        response.resume()
        if (redirectsLeft <= 0) {
          reject(new Error('模块包下载重定向次数过多'))
          return
        }
        const nextUrl = new URL(response.headers.location, parsed).toString()
        downloadHttpToFile(nextUrl, filePath, redirectsLeft - 1, expectedSizeBytes).then(resolve, reject)
        return
      }

      if (statusCode < 200 || statusCode >= 300) {
        response.resume()
        reject(new Error(`模块包下载失败: HTTP ${statusCode || '?'}`))
        return
      }

      const contentLength = Number(response.headers['content-length'] ?? 0)
      if (contentLength > MAX_ARCHIVE_BYTES) {
        response.resume()
        reject(new Error('模块包过大'))
        return
      }
      if (expectedSizeBytes && contentLength > 0 && contentLength !== expectedSizeBytes) {
        response.resume()
        reject(new Error(`模块包大小不一致: expected ${expectedSizeBytes}, actual ${contentLength}`))
        return
      }

      const fileStream = createWriteStream(filePath)
      pipeline(response, fileStream).then(resolve, reject)
    })

    request.on('error', reject)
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

function isPathInside(childPath: string, parentPath: string): boolean {
  const relativePath = path.relative(parentPath, childPath)
  return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath))
}
