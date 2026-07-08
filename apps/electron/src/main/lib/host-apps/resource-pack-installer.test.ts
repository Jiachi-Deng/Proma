import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'
import type { HostAppResourceDependency } from '@proma/shared'
import { installResourcePackArchive, installResourcePackDependency } from './resource-pack-installer'
import { resolveResourcePackDependencies, type ResourcePackDefinition } from './resource-packs'

let tempDir: string | null = null

afterEach(() => {
  if (!tempDir) return
  rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('host app resource pack installer', () => {
  test('Given catalog resource pack dependency with local file URL and matching integrity When installing Then resolver can read the installed resource pack', () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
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

    const result = installResourcePackDependency({
      dependency,
      resourcesDir,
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
  })

  test('Given bundled catalog resource dependency When installing Then it is skipped as already satisfied', () => {
    const root = makeTempRoot()
    const dependency: HostAppResourceDependency = {
      id: 'bundled-skills',
      name: 'Bundled skills',
      required: true,
      delivery: 'bundled',
    }

    const result = installResourcePackDependency({
      dependency,
      resourcesDir: path.join(root, 'resources'),
    })

    expect(result).toEqual({
      status: 'skipped',
      reason: 'bundled',
      dependency,
    })
  })

  test('Given resource pack dependency without downloadUrl When installing Then it fails without activating the directory', () => {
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

    expect(() => installResourcePackDependency({
      dependency,
      resourcesDir,
    })).toThrow('missing downloadUrl')

    expect(existsSync(path.join(resourcesDir, 'resource-packs', 'missing-download-skills'))).toBe(false)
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
