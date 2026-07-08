import fs from 'node:fs'
import path from 'node:path'
import type { HostAppPackageDependency } from '@proma/shared'

export interface ResourcePackDefinition {
  id: string
  dependencyIds: string[]
  name: string
  resourceDirectoryName: string
  manifestFileName?: string
  minVersion?: string
}

export interface ResourcePackResolutionOptions {
  resourcesDirs?: string[]
}

interface ResourcePackDependencyMetadata extends HostAppPackageDependency {
  downloadUrl?: string
  fallbackUrl?: string
  archiveType?: 'zip'
  sha256?: string
  sizeBytes?: number
  resourceDirectoryName?: string
  manifestFileName?: string
}

export interface ResourcePackManifest {
  schemaVersion: 'host-app-resource-pack-v0'
  id: string
  version: string
}

export interface ResourcePackStatus {
  id: string
  name: string
  dependencyIds: string[]
  available: boolean
  resourceRoot?: string
  manifestPath?: string
  version?: string
  reason?: string
}

export interface ResourcePackDependencyStatus {
  dependency: HostAppPackageDependency
  required: boolean
  pack?: ResourcePackStatus
  available: boolean
  reason?: string
}

export interface ResourcePackDependencyResolution {
  dependencies: ResourcePackDependencyStatus[]
  availableResourceRoots: string[]
  missingRequired: ResourcePackDependencyStatus[]
}

export const DEFAULT_HOST_APP_RESOURCE_PACKS: readonly ResourcePackDefinition[] = [
  {
    id: 'open-design-resources',
    dependencyIds: ['open-design-resources', 'open-design-templates'],
    name: 'OpenDesign resources',
    resourceDirectoryName: 'open-design-resources',
  },
  {
    id: 'openscience-workspace-web',
    dependencyIds: ['openscience-workspace-web'],
    name: 'OpenScience workspace web',
    resourceDirectoryName: 'openscience-workspace-web',
  },
  {
    id: 'openscience-skills',
    dependencyIds: ['openscience-skills'],
    name: 'OpenScience skills',
    resourceDirectoryName: 'openscience-skills',
  },
] as const

export function resolveResourcePackDependencies(
  dependencies: readonly HostAppPackageDependency[] | undefined,
  options: ResourcePackResolutionOptions = {},
  definitions: readonly ResourcePackDefinition[] = DEFAULT_HOST_APP_RESOURCE_PACKS,
): ResourcePackDependencyResolution {
  const dependencyStatuses = (dependencies ?? []).map((dependency) => {
    const required = dependency.required !== false
    const delivery = dependency.delivery ?? 'resource-pack'
    if (delivery === 'bundled') {
      return {
        dependency,
        required,
        available: true,
      }
    }

    const definition = resolveResourcePackDefinitionForDependency(dependency, definitions)
    if (!definition) {
      return {
        dependency,
        required,
        available: false,
        reason: `No resource pack definition matches dependency ${dependency.id}`,
      }
    }
    const pack = resolveResourcePackStatus(definition, options)
    if (!pack.available) {
      return {
        dependency,
        required,
        pack,
        available: false,
        reason: pack.reason,
      }
    }
    if (dependency.version && !resourceVersionSatisfiesDependency(pack.version, dependency.version)) {
      return {
        dependency,
        required,
        pack,
        available: false,
        reason: `${pack.name} version ${pack.version ?? 'unknown'} does not satisfy ${dependency.id} ${dependency.version}`,
      }
    }
    return {
      dependency,
      required,
      pack,
      available: true,
    }
  })

  return {
    dependencies: dependencyStatuses,
    availableResourceRoots: uniqueSorted(dependencyStatuses
      .filter((item) => item.available)
      .flatMap((item) => item.pack?.resourceRoot ? [item.pack.resourceRoot] : [])),
    missingRequired: dependencyStatuses.filter((item) => item.required && !item.available),
  }
}

export function resolveResourcePackStatus(
  definition: ResourcePackDefinition,
  options: ResourcePackResolutionOptions = {},
): ResourcePackStatus {
  const candidates = resourcePackCandidateManifestPaths(definition, options)
  let invalidManifest: ResourcePackStatus | null = null

  for (const manifestPath of candidates) {
    if (!fs.existsSync(manifestPath)) continue
    const manifest = readResourcePackManifest(manifestPath)
    if (!manifest.ok) {
      invalidManifest ??= {
        id: definition.id,
        name: definition.name,
        dependencyIds: [...definition.dependencyIds],
        available: false,
        manifestPath,
        reason: manifest.error,
      }
      continue
    }
    if (manifest.value.id !== definition.id) {
      invalidManifest ??= {
        id: definition.id,
        name: definition.name,
        dependencyIds: [...definition.dependencyIds],
        available: false,
        manifestPath,
        version: manifest.value.version,
        reason: `${definition.name} manifest id ${manifest.value.id} does not match ${definition.id}`,
      }
      continue
    }
    if (definition.minVersion && !resourceVersionSatisfiesDependency(manifest.value.version, `>=${definition.minVersion}`)) {
      invalidManifest ??= {
        id: definition.id,
        name: definition.name,
        dependencyIds: [...definition.dependencyIds],
        available: false,
        manifestPath,
        version: manifest.value.version,
        reason: `${definition.name} version ${manifest.value.version} does not satisfy >=${definition.minVersion}`,
      }
      continue
    }
    return {
      id: definition.id,
      name: definition.name,
      dependencyIds: [...definition.dependencyIds],
      available: true,
      resourceRoot: path.dirname(manifestPath),
      manifestPath,
      version: manifest.value.version,
    }
  }

  if (invalidManifest) return invalidManifest

  return {
    id: definition.id,
    name: definition.name,
    dependencyIds: [...definition.dependencyIds],
    available: false,
    reason: `No usable ${definition.name} manifest found in declared resource pack roots`,
  }
}

export function resourcePackCandidateManifestPaths(
  definition: ResourcePackDefinition,
  options: ResourcePackResolutionOptions = {},
): string[] {
  const manifestFileName = definition.manifestFileName ?? 'RESOURCE_PACK_MANIFEST.json'

  return resolveBundledResourcesDirs(options.resourcesDirs).flatMap((resourcesDir) => [
    path.join(resourcesDir, 'resource-packs', definition.resourceDirectoryName, manifestFileName),
    path.join(resourcesDir, definition.resourceDirectoryName, manifestFileName),
  ])
}

function resolveResourcePackDefinitionForDependency(
  dependency: HostAppPackageDependency,
  definitions: readonly ResourcePackDefinition[],
): ResourcePackDefinition | undefined {
  const metadata = dependency as ResourcePackDependencyMetadata
  const definition = definitions.find((item) => (
    item.dependencyIds.includes(dependency.id) || item.id === dependency.id
  ))
  if (definition) {
    return {
      ...definition,
      dependencyIds: definition.dependencyIds.includes(dependency.id)
        ? [...definition.dependencyIds]
        : [...definition.dependencyIds, dependency.id],
      name: dependency.name ?? definition.name,
      resourceDirectoryName: metadata.resourceDirectoryName ?? definition.resourceDirectoryName,
      manifestFileName: metadata.manifestFileName ?? definition.manifestFileName,
    }
  }

  if (!hasResourcePackMetadata(metadata)) return undefined

  return {
    id: dependency.id,
    dependencyIds: [dependency.id],
    name: dependency.name ?? dependency.id,
    resourceDirectoryName: metadata.resourceDirectoryName ?? dependency.id,
    manifestFileName: metadata.manifestFileName,
  }
}

function hasResourcePackMetadata(dependency: ResourcePackDependencyMetadata): boolean {
  return Boolean(
    dependency.name
    || dependency.downloadUrl
    || dependency.fallbackUrl
    || dependency.archiveType
    || dependency.sha256
    || dependency.sizeBytes
    || dependency.resourceDirectoryName
    || dependency.manifestFileName,
  )
}

function resolveBundledResourcesDirs(overrides?: string[]): string[] {
  const processWithResourcesPath = process as NodeJS.Process & { resourcesPath?: string }
  const candidates = overrides ?? [
    processWithResourcesPath.resourcesPath,
    path.join(__dirname, 'resources'),
    path.join(__dirname, '..', 'resources'),
  ]

  return Array.from(new Set(candidates.filter((item): item is string => Boolean(item?.trim()))))
}

function readResourcePackManifest(filePath: string): { ok: true; value: ResourcePackManifest } | { ok: false; error: string } {
  try {
    const value = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown
    if (!isRecord(value)) return { ok: false, error: `Resource pack manifest must be an object: ${filePath}` }
    if (value.schemaVersion !== 'host-app-resource-pack-v0') {
      return { ok: false, error: `Resource pack manifest schemaVersion is invalid: ${filePath}` }
    }
    if (typeof value.id !== 'string' || value.id.trim().length === 0) {
      return { ok: false, error: `Resource pack manifest id is invalid: ${filePath}` }
    }
    if (typeof value.version !== 'string' || value.version.trim().length === 0) {
      return { ok: false, error: `Resource pack manifest version is invalid: ${filePath}` }
    }
    return {
      ok: true,
      value: {
        schemaVersion: 'host-app-resource-pack-v0',
        id: value.id,
        version: value.version,
      },
    }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

function resourceVersionSatisfiesDependency(versionOutput: string | undefined, dependencyRange: string): boolean {
  if (!versionOutput) return false
  const version = parseSemverRangeVersion(versionOutput)
  const constraints = parseVersionRangeConstraints(dependencyRange)
  if (!version || !constraints) return false

  return constraints.every((constraint) => {
    const comparison = compareSemver(version, constraint.version)
    switch (constraint.operator) {
      case '>':
        return comparison > 0
      case '>=':
        return comparison >= 0
      case '<':
        return comparison < 0
      case '<=':
        return comparison <= 0
      case '=':
        return comparison === 0
    }
  })
}

function parseVersionRangeConstraints(value: string): Array<{
  operator: '>' | '>=' | '<' | '<=' | '='
  version: [number, number, number]
}> | null {
  const tokens = value.trim().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return null

  const constraints: Array<{
    operator: '>' | '>=' | '<' | '<=' | '='
    version: [number, number, number]
  }> = []

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (!token) return null
    const inlineMatch = token.match(/^(>=|>|<=|<|=)?v?(\d+(?:\.\d+){0,2})$/)
    if (inlineMatch) {
      const operator = normalizeVersionOperator(inlineMatch[1])
      const version = inlineMatch[2] ? parseSemverRangeVersion(inlineMatch[2]) : null
      if (!operator || !version) return null
      constraints.push({ operator, version })
      continue
    }

    const operator = normalizeVersionOperator(token)
    const nextToken = tokens[index + 1]
    if (!operator || !nextToken) return null
    const version = parseSemverRangeVersion(nextToken)
    if (!version || !nextToken.match(/^v?\d+(?:\.\d+){0,2}$/)) return null
    constraints.push({ operator, version })
    index += 1
  }

  return constraints.length > 0 ? constraints : null
}

function normalizeVersionOperator(value?: string): '>' | '>=' | '<' | '<=' | '=' | null {
  if (!value) return '='
  if (value === '>' || value === '>=' || value === '<' || value === '<=' || value === '=') return value
  return null
}

function parseSemverRangeVersion(value: string): [number, number, number] | null {
  const match = value.match(/^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/)
  if (!match) return null
  return [
    Number(match[1]),
    match[2] == null ? 0 : Number(match[2]),
    match[3] == null ? 0 : Number(match[3]),
  ]
}

function compareSemver(current: [number, number, number], target: [number, number, number]): number {
  const pairs: Array<[number, number]> = [
    [current[0], target[0]],
    [current[1], target[1]],
    [current[2], target[2]],
  ]

  for (const [currentPart, targetPart] of pairs) {
    const diff = currentPart - targetPart
    if (diff !== 0) return diff
  }

  return 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort()
}
