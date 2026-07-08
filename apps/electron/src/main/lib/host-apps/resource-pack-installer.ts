import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import AdmZip from 'adm-zip'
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
