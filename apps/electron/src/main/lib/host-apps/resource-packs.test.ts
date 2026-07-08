import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { HostAppPackageDependency } from '@proma/shared'
import { resolveResourcePackDependencies } from './resource-packs'

let tempDir: string | null = null

afterEach(() => {
  if (!tempDir) return
  rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('host app resource pack resolver contract', () => {
  test('Given OpenDesign and OpenScience resource packs are available When resolving dependencies Then returns resource roots', () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    const openDesignResources = writeResourcePack(resourcesDir, 'open-design-resources', 'open-design-resources', '1.0.0')
    const openScienceSkills = writeResourcePack(resourcesDir, 'openscience-skills', 'openscience-skills', '1.2.0')

    const resolution = resolveResourcePackDependencies([
      createResourceDependency('open-design-resources', 'OpenDesign resources', '>=1 <2'),
      createResourceDependency('openscience-skills', 'OpenScience skills', '>=1.2.0'),
    ], {
      resourcesDirs: [resourcesDir],
    })

    expect(resolution.missingRequired).toEqual([])
    expect(resolution.availableResourceRoots).toEqual([openDesignResources, openScienceSkills].sort())
    expect(resolution.dependencies.map((item) => ({
      id: item.dependency.id,
      available: item.available,
      packId: item.pack?.id,
      version: item.pack?.version,
    }))).toEqual([
      {
        id: 'open-design-resources',
        available: true,
        packId: 'open-design-resources',
        version: '1.0.0',
      },
      {
        id: 'openscience-skills',
        available: true,
        packId: 'openscience-skills',
        version: '1.2.0',
      },
    ])
  })

  test('Given resource dependency is bundled When resolving dependencies Then it is satisfied by the module package', () => {
    const resolution = resolveResourcePackDependencies([
      {
        id: 'open-design-resources',
        name: 'OpenDesign resources',
        required: true,
        delivery: 'bundled',
      },
    ], {
      resourcesDirs: [],
    })

    expect(resolution.availableResourceRoots).toEqual([])
    expect(resolution.missingRequired).toEqual([])
    expect(resolution.dependencies).toEqual([
      {
        dependency: {
          id: 'open-design-resources',
          name: 'OpenDesign resources',
          required: true,
          delivery: 'bundled',
        },
        required: true,
        available: true,
      },
    ])
  })

  test('Given required resource pack is missing When resolving dependencies Then marks it unavailable with diagnostics', () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    writeResourcePack(resourcesDir, 'openscience-skills', 'openscience-skills', '1.0.0')

    const resolution = resolveResourcePackDependencies([
      createResourceDependency('openscience-workspace-web', 'OpenScience workspace web', '>=1.0.0'),
      createResourceDependency('openscience-skills', 'OpenScience skills', '>=1.0.0'),
    ], {
      resourcesDirs: [resourcesDir],
    })

    expect(resolution.availableResourceRoots).toEqual([
      path.join(resourcesDir, 'resource-packs', 'openscience-skills'),
    ])
    expect(resolution.missingRequired.map((item) => item.dependency.id)).toEqual(['openscience-workspace-web'])
    expect(resolution.missingRequired[0]?.reason).toContain('No usable OpenScience workspace web manifest found')
  })

  test('Given resource pack version is incompatible When resolving dependencies Then fails closed', () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    writeResourcePack(resourcesDir, 'openscience-skills', 'openscience-skills', '1.2.0')

    const resolution = resolveResourcePackDependencies([
      createResourceDependency('openscience-skills', 'OpenScience skills', '>=2.0.0'),
    ], {
      resourcesDirs: [resourcesDir],
    })

    expect(resolution.availableResourceRoots).toEqual([])
    expect(resolution.missingRequired.map((item) => item.dependency.id)).toEqual(['openscience-skills'])
    expect(resolution.missingRequired[0]?.pack?.available).toBe(true)
    expect(resolution.missingRequired[0]?.reason).toContain('OpenScience skills version 1.2.0 does not satisfy openscience-skills >=2.0.0')
  })

  test('Given matching resource pack exists outside declared resources dirs When resolving dependencies Then it is not used', () => {
    const root = makeTempRoot()
    const resourcesDir = path.join(root, 'resources')
    const systemResourcesDir = path.join(root, 'system-resources')
    const systemPackRoot = writeResourcePack(systemResourcesDir, 'openscience-skills', 'openscience-skills', '1.2.0')

    const resolution = resolveResourcePackDependencies([
      createResourceDependency('openscience-skills', 'OpenScience skills', '>=1.0.0'),
    ], {
      resourcesDirs: [resourcesDir],
    })

    expect(resolution.availableResourceRoots).toEqual([])
    expect(resolution.availableResourceRoots).not.toContain(systemPackRoot)
    expect(resolution.missingRequired.map((item) => item.dependency.id)).toEqual(['openscience-skills'])
    expect(resolution.missingRequired[0]?.reason).toContain('declared resource pack roots')
    expect(resolution.missingRequired[0]?.reason).not.toContain(systemResourcesDir)
  })
})

function createResourceDependency(
  id: string,
  name: string,
  version: string,
): HostAppPackageDependency {
  return {
    id,
    name,
    version,
    required: true,
  }
}

function makeTempRoot(): string {
  tempDir = mkdtempSync(path.join(tmpdir(), 'proma-resource-packs-'))
  return tempDir
}

function writeResourcePack(
  resourcesDir: string,
  directoryName: string,
  id: string,
  version: string,
): string {
  const resourceRoot = path.join(resourcesDir, 'resource-packs', directoryName)
  mkdirSync(resourceRoot, { recursive: true })
  writeFileSync(path.join(resourceRoot, 'RESOURCE_PACK_MANIFEST.json'), JSON.stringify({
    schemaVersion: 'host-app-resource-pack-v0',
    id,
    version,
  }, null, 2), 'utf-8')
  return resourceRoot
}
