import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, readdirSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'
import type { HostAppResourceDependency } from '@proma/shared'
import {
  installResourcePackArchive,
  installResourcePackDependency,
  readResourcePackInstalledRecord,
} from './resource-pack-installer'
import { resolveResourcePackDependencies, type ResourcePackDefinition } from './resource-packs'

let tempDir: string | null = null

afterEach(() => {
  if (!tempDir) return
  rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('host app resource pack installer', () => {
  test('Given catalog resource pack dependency with local file URL and matching integrity When installing Then resolver can read the installed resource pack', async () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    const hostStateDir = path.join(root, '.state')
    const archivePath = createResourcePackArchive(root, {
      'catalog-skills/RESOURCE_PACK_MANIFEST.json': JSON.stringify({
        schemaVersion: 'host-app-resource-pack-v0',
        id: 'catalog-skills',
        version: '2.0.0',
      }),
      'catalog-skills/skills/SKILL.md': '# Catalog skill',
    })
    const dependency: HostAppResourceDependency = {
      id: 'catalog-skills',
      name: 'Catalog skills',
      version: '>=2.0.0',
      required: true,
      delivery: 'resource-pack',
      downloadUrl: pathToFileURL(archivePath).toString(),
      archiveType: 'zip',
      sha256: sha256File(archivePath),
      sizeBytes: readFileSync(archivePath).byteLength,
      resourceDirectoryName: 'catalog-skills',
      manifestFileName: 'RESOURCE_PACK_MANIFEST.json',
    }

    const result = await installResourcePackDependency({
      dependency,
      resourcesDir,
      hostStateDir,
    })

    const expectedResourceRoot = path.join(resourcesDir, 'resource-packs', 'catalog-skills')
    expect(result).toMatchObject({
      status: 'installed',
      resourceRoot: expectedResourceRoot,
      manifestPath: path.join(expectedResourceRoot, 'RESOURCE_PACK_MANIFEST.json'),
      dependency,
    })
    expect(readFileSync(path.join(expectedResourceRoot, 'skills', 'SKILL.md'), 'utf-8')).toBe('# Catalog skill')

    const resolution = resolveResourcePackDependencies([dependency], {
      resourcesDirs: [resourcesDir],
    }, [{
      id: 'catalog-skills',
      dependencyIds: ['catalog-skills'],
      name: 'Catalog skills',
      resourceDirectoryName: 'catalog-skills',
      manifestFileName: 'RESOURCE_PACK_MANIFEST.json',
    }])

    expect(resolution.missingRequired).toEqual([])
    expect(resolution.availableResourceRoots).toEqual([expectedResourceRoot])
    expect(resolution.dependencies[0]?.pack).toMatchObject({
      id: 'catalog-skills',
      available: true,
      resourceRoot: expectedResourceRoot,
      version: '2.0.0',
    })
    expect(readResourcePackInstalledRecord(hostStateDir, 'catalog-skills')).toMatchObject({
      schemaVersion: 'host-app-resource-pack-installed-v0',
      id: 'catalog-skills',
      name: 'Catalog skills',
      version: '2.0.0',
      requestedVersion: '>=2.0.0',
      sha256: sha256File(archivePath),
      resourceRoot: expectedResourceRoot,
      manifestPath: path.join(expectedResourceRoot, 'RESOURCE_PACK_MANIFEST.json'),
      downloadUrl: pathToFileURL(archivePath).toString(),
      resourceDirectoryName: 'catalog-skills',
      manifestFileName: 'RESOURCE_PACK_MANIFEST.json',
    })
  })

  test('Given bundled catalog resource dependency When installing Then it is skipped as already satisfied', async () => {
    const root = makeTempRoot()
    const dependency: HostAppResourceDependency = {
      id: 'bundled-skills',
      name: 'Bundled skills',
      required: true,
      delivery: 'bundled',
    }

    const result = await installResourcePackDependency({
      dependency,
      resourcesDir: path.join(root, 'resources'),
    })

    expect(result).toEqual({
      status: 'skipped',
      reason: 'bundled',
      dependency,
    })
  })

  test('Given resource pack dependency without downloadUrl When installing Then it fails without activating the directory', async () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    const dependency: HostAppResourceDependency = {
      id: 'missing-download-skills',
      name: 'Missing download skills',
      required: true,
      delivery: 'resource-pack',
      archiveType: 'zip',
      sha256: '0'.repeat(64),
      sizeBytes: 123,
      resourceDirectoryName: 'missing-download-skills',
      manifestFileName: 'RESOURCE_PACK_MANIFEST.json',
    }

    await expectInstallResourcePackDependencyToThrow({
      dependency,
      resourcesDir,
    }, 'missing downloadUrl')

    expect(existsSync(path.join(resourcesDir, 'resource-packs', 'missing-download-skills'))).toBe(false)
  })

  test('Given HTTP downloadUrl returns resource pack zip When installing Then resolver can read the installed resource pack', async () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    const archivePath = createResourcePackArchive(root, {
      'http-skills/RESOURCE_PACK_MANIFEST.json': JSON.stringify({
        schemaVersion: 'host-app-resource-pack-v0',
        id: 'http-skills',
        version: '3.0.0',
      }),
      'http-skills/skills/SKILL.md': '# HTTP skill',
    })
    const archiveBuffer = readFileSync(archivePath)
    const server = await startResourcePackServer((request, response) => {
      if (request.url !== '/resource-pack.zip') {
        response.writeHead(404)
        response.end()
        return
      }
      response.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': archiveBuffer.byteLength,
      })
      response.end(archiveBuffer)
    })

    try {
      const downloadUrl = `http://127.0.0.1:${getServerPort(server)}/resource-pack.zip`
      const dependency: HostAppResourceDependency = {
        id: 'http-skills',
        name: 'HTTP skills',
        version: '>=3.0.0',
        required: true,
        delivery: 'resource-pack',
        downloadUrl,
        archiveType: 'zip',
        sha256: sha256File(archivePath),
        sizeBytes: archiveBuffer.byteLength,
        resourceDirectoryName: 'http-skills',
        manifestFileName: 'RESOURCE_PACK_MANIFEST.json',
      }

      const result = await installResourcePackDependency({
        dependency,
        resourcesDir,
      })

      const expectedResourceRoot = path.join(resourcesDir, 'resource-packs', 'http-skills')
      expect(result).toMatchObject({
        status: 'installed',
        resourceRoot: expectedResourceRoot,
        manifestPath: path.join(expectedResourceRoot, 'RESOURCE_PACK_MANIFEST.json'),
        dependency,
      })
      expect(readFileSync(path.join(expectedResourceRoot, 'skills', 'SKILL.md'), 'utf-8')).toBe('# HTTP skill')
    } finally {
      await closeServer(server)
    }
  })

  test('Given HTTP resource pack download is cancelled When installing Then temporary archive is removed and nothing is activated', async () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    const downloadDir = path.join(root, 'downloads')
    const archivePath = createResourcePackArchive(root, {
      'cancel-skills/RESOURCE_PACK_MANIFEST.json': JSON.stringify({
        schemaVersion: 'host-app-resource-pack-v0',
        id: 'cancel-skills',
        version: '3.1.0',
      }),
      'cancel-skills/skills/SKILL.md': '# Cancel skill',
    })
    const archiveBuffer = readFileSync(archivePath)
    const server = await startResourcePackServer((_request, response) => {
      response.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': archiveBuffer.byteLength,
      })
      response.write(archiveBuffer.subarray(0, Math.min(32, archiveBuffer.byteLength)))
    })
    const controller = new AbortController()

    try {
      const dependency: HostAppResourceDependency = {
        id: 'cancel-skills',
        name: 'Cancel skills',
        version: '>=3.1.0',
        required: true,
        delivery: 'resource-pack',
        downloadUrl: `http://127.0.0.1:${getServerPort(server)}/resource-pack.zip`,
        archiveType: 'zip',
        sha256: sha256File(archivePath),
        sizeBytes: archiveBuffer.byteLength,
        resourceDirectoryName: 'cancel-skills',
        manifestFileName: 'RESOURCE_PACK_MANIFEST.json',
      }

      await expectInstallResourcePackDependencyToThrow({
        dependency,
        resourcesDir,
        downloadDir,
        signal: controller.signal,
        onDownloadProgress: () => controller.abort(),
      }, 'cancelled')

      expect(existsSync(path.join(resourcesDir, 'resource-packs', 'cancel-skills'))).toBe(false)
      expect(existsSync(downloadDir) ? readdirSync(downloadDir) : []).toEqual([])
    } finally {
      await closeServer(server)
    }
  })

  test('Given primary HTTP downloadUrl returns 503 and fallbackUrl points to file zip When installing Then fallback is used', async () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    const archivePath = createResourcePackArchive(root, {
      'fallback-skills/RESOURCE_PACK_MANIFEST.json': JSON.stringify({
        schemaVersion: 'host-app-resource-pack-v0',
        id: 'fallback-skills',
        version: '4.0.0',
      }),
      'fallback-skills/skills/SKILL.md': '# Fallback skill',
    })
    const server = await startResourcePackServer((_request, response) => {
      response.writeHead(503)
      response.end('primary unavailable')
    })

    try {
      const dependency: HostAppResourceDependency = {
        id: 'fallback-skills',
        name: 'Fallback skills',
        version: '>=4.0.0',
        required: true,
        delivery: 'resource-pack',
        downloadUrl: `http://127.0.0.1:${getServerPort(server)}/resource-pack.zip`,
        fallbackUrl: pathToFileURL(archivePath).toString(),
        archiveType: 'zip',
        sha256: sha256File(archivePath),
        sizeBytes: readFileSync(archivePath).byteLength,
        resourceDirectoryName: 'fallback-skills',
        manifestFileName: 'RESOURCE_PACK_MANIFEST.json',
      }

      const result = await installResourcePackDependency({
        dependency,
        resourcesDir,
      })

      const expectedResourceRoot = path.join(resourcesDir, 'resource-packs', 'fallback-skills')
      expect(result).toMatchObject({
        status: 'installed',
        resourceRoot: expectedResourceRoot,
        manifestPath: path.join(expectedResourceRoot, 'RESOURCE_PACK_MANIFEST.json'),
        dependency,
      })
      expect(readFileSync(path.join(expectedResourceRoot, 'skills', 'SKILL.md'), 'utf-8')).toBe('# Fallback skill')
    } finally {
      await closeServer(server)
    }
  })

  test('Given archive with manifest and resources When installing Then resolver can read the installed resource pack', () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    const archivePath = createResourcePackArchive(root, {
      'openscience-skills/RESOURCE_PACK_MANIFEST.json': JSON.stringify({
        schemaVersion: 'host-app-resource-pack-v0',
        id: 'openscience-skills',
        version: '1.2.3',
      }),
      'openscience-skills/skills/SKILL.md': '# OpenScience skill',
    })

    const result = installResourcePackArchive({
      archivePath,
      resourcesDir,
      definition: openscienceSkillsDefinition,
      expectedSha256: sha256File(archivePath),
    })

    const expectedResourceRoot = path.join(resourcesDir, 'resource-packs', 'openscience-skills')
    expect(result.resourceRoot).toBe(expectedResourceRoot)
    expect(result.manifestPath).toBe(path.join(expectedResourceRoot, 'RESOURCE_PACK_MANIFEST.json'))
    expect(readFileSync(path.join(expectedResourceRoot, 'skills', 'SKILL.md'), 'utf-8')).toBe('# OpenScience skill')

    const resolution = resolveResourcePackDependencies([
      {
        id: 'openscience-skills',
        name: 'OpenScience skills',
        version: '>=1.0.0',
        required: true,
      },
    ], {
      resourcesDirs: [resourcesDir],
    }, [openscienceSkillsDefinition])

    expect(resolution.missingRequired).toEqual([])
    expect(resolution.availableResourceRoots).toEqual([expectedResourceRoot])
    expect(resolution.dependencies[0]?.pack).toMatchObject({
      id: 'openscience-skills',
      available: true,
      resourceRoot: expectedResourceRoot,
      version: '1.2.3',
    })
  })

  test('Given archive with resource pack symlink manifest When installing Then it restores symlinks inside the resource root', () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    const archivePath = createResourcePackArchive(root, {
      'openscience-skills/RESOURCE_PACK_MANIFEST.json': JSON.stringify({
        schemaVersion: 'host-app-resource-pack-v0',
        id: 'openscience-skills',
        version: '1.2.3',
      }),
      'openscience-skills/RESOURCE_PACK_SYMLINKS.json': JSON.stringify({
        schemaVersion: 'simulator-package-symlinks-v0',
        links: [
          {
            path: 'skills/linked',
            target: '../targets/linked',
          },
        ],
      }),
      'openscience-skills/targets/linked/SKILL.md': '# Linked skill',
    })

    const result = installResourcePackArchive({
      archivePath,
      resourcesDir,
      definition: openscienceSkillsDefinition,
    })

    const linkPath = path.join(result.resourceRoot, 'skills', 'linked')
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true)
    expect(readlinkSync(linkPath)).toBe('../targets/linked')
    expect(readFileSync(path.join(linkPath, 'SKILL.md'), 'utf-8')).toBe('# Linked skill')
  })

  test('Given resource pack symlink target escapes root When installing Then it fails without activating the directory', () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    const archivePath = createResourcePackArchive(root, {
      'openscience-skills/RESOURCE_PACK_MANIFEST.json': JSON.stringify({
        schemaVersion: 'host-app-resource-pack-v0',
        id: 'openscience-skills',
        version: '1.2.3',
      }),
      'openscience-skills/RESOURCE_PACK_SYMLINKS.json': JSON.stringify({
        schemaVersion: 'simulator-package-symlinks-v0',
        links: [
          {
            path: 'skills/linked',
            target: '../../../escape',
          },
        ],
      }),
      'openscience-skills/targets/linked/SKILL.md': '# Linked skill',
    })

    expect(() => installResourcePackArchive({
      archivePath,
      resourcesDir,
      definition: openscienceSkillsDefinition,
    })).toThrow('symlink target escapes root')

    expect(existsSync(path.join(resourcesDir, 'resource-packs', 'openscience-skills'))).toBe(false)
  })

  test('Given expected sha256 does not match When installing Then it fails without activating the directory', () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    const archivePath = createResourcePackArchive(root, {
      'openscience-skills/RESOURCE_PACK_MANIFEST.json': JSON.stringify({
        schemaVersion: 'host-app-resource-pack-v0',
        id: 'openscience-skills',
        version: '1.0.0',
      }),
    })

    expect(() => installResourcePackArchive({
      archivePath,
      resourcesDir,
      definition: openscienceSkillsDefinition,
      expectedSha256: '0'.repeat(64),
    })).toThrow('sha256 mismatch')

    expect(existsSync(path.join(resourcesDir, 'resource-packs', 'openscience-skills'))).toBe(false)
  })

  test.each([
    '../escape.txt',
    '/absolute-escape.txt',
  ])('Given zip entry path traversal %s When installing Then it fails closed', (unsafeEntryName) => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    const archivePath = createResourcePackArchive(root, {
      'openscience-skills/RESOURCE_PACK_MANIFEST.json': JSON.stringify({
        schemaVersion: 'host-app-resource-pack-v0',
        id: 'openscience-skills',
        version: '1.0.0',
      }),
      [unsafeEntryName]: 'escape',
    })

    expect(() => installResourcePackArchive({
      archivePath,
      resourcesDir,
      definition: openscienceSkillsDefinition,
    })).toThrow(/escapes install root|must be under/)

    expect(existsSync(path.join(resourcesDir, 'resource-packs', 'openscience-skills'))).toBe(false)
    expect(existsSync(path.join(root, 'escape.txt'))).toBe(false)
    expect(existsSync('/absolute-escape.txt')).toBe(false)
  })

  test('Given manifest id does not match definition id When installing Then it fails without activating the directory', () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    const archivePath = createResourcePackArchive(root, {
      'openscience-skills/RESOURCE_PACK_MANIFEST.json': JSON.stringify({
        schemaVersion: 'host-app-resource-pack-v0',
        id: 'wrong-resource-pack',
        version: '1.0.0',
      }),
      'openscience-skills/skills/SKILL.md': '# Wrong pack',
    })

    expect(() => installResourcePackArchive({
      archivePath,
      resourcesDir,
      definition: openscienceSkillsDefinition,
    })).toThrow('does not match openscience-skills')

    expect(existsSync(path.join(resourcesDir, 'resource-packs', 'openscience-skills'))).toBe(false)
  })
})

const openscienceSkillsDefinition: ResourcePackDefinition = {
  id: 'openscience-skills',
  dependencyIds: ['openscience-skills'],
  name: 'OpenScience skills',
  resourceDirectoryName: 'openscience-skills',
}

function makeTempRoot(): string {
  tempDir = mkdtempSync(path.join(tmpdir(), 'proma-resource-pack-installer-'))
  return tempDir
}

function createResourcePackArchive(root: string, entries: Record<string, string>): string {
  const zip = new AdmZip()
  for (const [entryName, content] of Object.entries(entries)) {
    zip.addFile(entryName, Buffer.from(content, 'utf-8'))
  }
  const archivePath = path.join(root, `resource-pack-${createHash('sha1').update(JSON.stringify(entries)).digest('hex')}.zip`)
  zip.writeZip(archivePath)
  return archivePath
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

async function expectInstallResourcePackDependencyToThrow(
  options: Parameters<typeof installResourcePackDependency>[0],
  expectedMessage: string,
): Promise<void> {
  try {
    const result = installResourcePackDependency(options)
    await expect(result).rejects.toThrow(expectedMessage)
  } catch (error) {
    expect(() => {
      throw error
    }).toThrow(expectedMessage)
  }
}

async function startResourcePackServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<Server> {
  const server = createServer(handler)
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  return server
}

function getServerPort(server: Server): number {
  const address = server.address()
  if (!address || typeof address === 'string') {
    throw new Error('resource pack test server did not bind to a TCP port')
  }
  return (address as AddressInfo).port
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}
