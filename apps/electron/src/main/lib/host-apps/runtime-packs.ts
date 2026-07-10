import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type {
  HostAppModuleCatalog,
  HostAppPackageDependency,
  HostAppRuntimePackArtifact,
  HostAppRuntimePackCatalogEntry,
} from '@proma/shared'

export const RUNTIME_VERSION_PROBE_TIMEOUT_MS = 15_000

export interface RuntimePackDefinition {
  id: string
  dependencyIds: string[]
  name: string
  command: string
  binaryName?: string | Partial<Record<NodeJS.Platform, string>>
  resourceDirectoryName: string
  versionArgs?: string[]
  minVersion?: string
  maxVersionExclusive?: string
}

export interface RuntimePackResolutionOptions {
  resourcesDirs?: string[]
  platform?: NodeJS.Platform
  arch?: string
}

export interface RuntimePackStatus {
  id: string
  name: string
  dependencyIds: string[]
  available: boolean
  pathPrefixes: string[]
  binaryPath?: string
  version?: string
  reason?: string
}

export interface RuntimePackDependencyStatus {
  dependency: HostAppPackageDependency
  required: boolean
  pack?: RuntimePackStatus
  available: boolean
  reason?: string
}

export interface RuntimePackDependencyResolution {
  dependencies: RuntimePackDependencyStatus[]
  pathPrefixes: string[]
  missingRequired: RuntimePackDependencyStatus[]
}

export interface RuntimePackCatalogSelection {
  pack: HostAppRuntimePackCatalogEntry
  artifact: HostAppRuntimePackArtifact
  platformArch: string
}

export const DEFAULT_HOST_APP_RUNTIME_PACKS: readonly RuntimePackDefinition[] = [
  {
    id: 'node24',
    dependencyIds: ['node', 'nodejs'],
    name: 'Node.js 24',
    command: 'node',
    binaryName: { win32: 'node.exe' },
    resourceDirectoryName: 'node24',
    versionArgs: ['--version'],
    minVersion: '24.0.0',
    maxVersionExclusive: '25.0.0',
  },
  {
    id: 'bun',
    dependencyIds: ['bun'],
    name: 'Bun',
    command: 'bun',
    binaryName: { win32: 'bun.exe' },
    resourceDirectoryName: 'bun',
    versionArgs: ['--version'],
    minVersion: '1.3.5',
  },
] as const

export function selectRuntimePackCatalogArtifact(
  catalog: HostAppModuleCatalog | null | undefined,
  runtimePackId: string,
  options: Pick<RuntimePackResolutionOptions, 'platform' | 'arch'> = {},
): RuntimePackCatalogSelection | null {
  const pack = catalog?.runtimePacks?.find((item) => item.id === runtimePackId)
  if (!pack) return null
  const platformArch = `${options.platform ?? process.platform}-${options.arch ?? process.arch}`
  const artifact = pack.artifacts[platformArch]
  return artifact ? { pack, artifact, platformArch } : null
}

export function findRuntimePackDefinitionForDependency(
  dependency: HostAppPackageDependency,
  definitions: readonly RuntimePackDefinition[] = DEFAULT_HOST_APP_RUNTIME_PACKS,
): RuntimePackDefinition | undefined {
  return definitions.find((item) => item.dependencyIds.includes(dependency.id) || item.id === dependency.id)
}

export function resolveBundledRuntimePackPathPrefixes(
  runtimePackId: string,
  options: RuntimePackResolutionOptions = {},
  definitions: readonly RuntimePackDefinition[] = DEFAULT_HOST_APP_RUNTIME_PACKS,
): string[] {
  const definition = definitions.find((item) => item.id === runtimePackId)
  if (!definition) return []
  return unique(runtimePackCandidatePaths(definition, options)
    .filter((candidate) => {
      const version = readRuntimeVersion(candidate, definition.versionArgs ?? ['--version'])
      return Boolean(version && versionSatisfies(version, definition))
    })
    .map((candidate) => path.dirname(candidate)))
}

export function resolveRuntimePackDependencies(
  dependencies: readonly HostAppPackageDependency[] | undefined,
  options: RuntimePackResolutionOptions = {},
  definitions: readonly RuntimePackDefinition[] = DEFAULT_HOST_APP_RUNTIME_PACKS,
): RuntimePackDependencyResolution {
  const statuses = new Map(definitions.map((definition) => [
    definition.id,
    resolveRuntimePackStatus(definition, options),
  ]))
  const dependencyStatuses = (dependencies ?? []).map((dependency) => {
    const pack = findRuntimePackForDependency(dependency, definitions, statuses)
    const required = dependency.required !== false
    if (!pack) {
      return {
        dependency,
        required,
        available: false,
        reason: `No runtime pack definition matches dependency ${dependency.id}`,
      }
    }
    if (!pack.available) {
      return {
        dependency,
        required,
        pack,
        available: false,
        reason: pack.reason,
      }
    }
    if (dependency.version && !runtimeVersionSatisfiesDependency(pack.version, dependency.version)) {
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
    pathPrefixes: uniqueSorted(dependencyStatuses
      .filter((item) => item.available)
      .flatMap((item) => item.pack?.pathPrefixes ?? [])),
    missingRequired: dependencyStatuses.filter((item) => item.required && !item.available),
  }
}

export function resolveRuntimePackStatus(
  definition: RuntimePackDefinition,
  options: RuntimePackResolutionOptions = {},
): RuntimePackStatus {
  const candidates = runtimePackCandidatePaths(definition, options)
  let versionMismatch: RuntimePackStatus | null = null
  for (const candidate of candidates) {
    const version = readRuntimeVersion(candidate, definition.versionArgs ?? ['--version'])
    if (!version) continue
    if (!versionSatisfies(version, definition)) {
      versionMismatch ??= {
        id: definition.id,
        name: definition.name,
        dependencyIds: [...definition.dependencyIds],
        available: false,
        pathPrefixes: [],
        binaryPath: candidate,
        version,
        reason: `${definition.name} version ${version} does not satisfy ${formatRuntimePackVersionRange(definition)}`,
      }
      continue
    }
    return {
      id: definition.id,
      name: definition.name,
      dependencyIds: [...definition.dependencyIds],
      available: true,
      pathPrefixes: [path.dirname(candidate)],
      binaryPath: candidate,
      version,
    }
  }

  if (versionMismatch) return versionMismatch

  return {
    id: definition.id,
    name: definition.name,
    dependencyIds: [...definition.dependencyIds],
    available: false,
    pathPrefixes: [],
    reason: `No usable ${definition.name} binary found in declared runtime pack resources`,
  }
}

export function runtimePackCandidatePaths(
  definition: RuntimePackDefinition,
  options: RuntimePackResolutionOptions = {},
): string[] {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const platformArch = `${platform}-${arch}`
  const binaryName = runtimePackBinaryName(definition, platform)

  return resolveRuntimePackResourcesDirs(options.resourcesDirs).flatMap((resourcesDir) => {
    const runtimeRoot = path.join(resourcesDir, 'runtimes', definition.resourceDirectoryName)
    return [
      path.join(runtimeRoot, platformArch, 'bin', binaryName),
      path.join(runtimeRoot, platformArch, binaryName),
      path.join(runtimeRoot, 'bin', binaryName),
      path.join(runtimeRoot, binaryName),
    ]
  })
}

export function resolveRuntimePackResourcesDirs(overrides?: string[]): string[] {
  const processWithResourcesPath = process as NodeJS.Process & { resourcesPath?: string }
  const candidates = overrides ?? [
    processWithResourcesPath.resourcesPath,
    path.join(__dirname, 'resources'),
    path.join(__dirname, '..', 'resources'),
  ]

  return Array.from(new Set(candidates.filter((item): item is string => Boolean(item?.trim()))))
}

function findRuntimePackForDependency(
  dependency: HostAppPackageDependency,
  definitions: readonly RuntimePackDefinition[],
  statuses: Map<string, RuntimePackStatus>,
): RuntimePackStatus | undefined {
  const definition = findRuntimePackDefinitionForDependency(dependency, definitions)
  if (!definition) return undefined
  return statuses.get(definition.id)
}

function runtimePackBinaryName(definition: RuntimePackDefinition, platform: NodeJS.Platform): string {
  if (!definition.binaryName) return definition.command
  if (typeof definition.binaryName === 'string') return definition.binaryName
  return definition.binaryName[platform] ?? definition.command
}

function readRuntimeVersion(binaryPath: string, versionArgs: readonly string[]): string | null {
  if (!fs.existsSync(binaryPath)) return null

  try {
    const output = execFileSync(binaryPath, [...versionArgs], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: RUNTIME_VERSION_PROBE_TIMEOUT_MS,
    }).trim()
    return output || null
  } catch {
    return null
  }
}

function versionSatisfies(versionOutput: string, definition: RuntimePackDefinition): boolean {
  const version = parseSemver(versionOutput)
  if (!version) return false
  const minVersion = definition.minVersion ? parseSemver(definition.minVersion) : null
  const maxVersionExclusive = definition.maxVersionExclusive ? parseSemver(definition.maxVersionExclusive) : null

  if (definition.minVersion && !minVersion) return false
  if (definition.maxVersionExclusive && !maxVersionExclusive) return false
  if (minVersion && compareSemver(version, minVersion) < 0) return false
  if (maxVersionExclusive && compareSemver(version, maxVersionExclusive) >= 0) return false
  return true
}

function runtimeVersionSatisfiesDependency(versionOutput: string | undefined, dependencyRange: string): boolean {
  if (!versionOutput) return false
  const version = parseSemver(versionOutput)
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

function formatRuntimePackVersionRange(definition: RuntimePackDefinition): string {
  return [
    definition.minVersion ? `>= ${definition.minVersion}` : null,
    definition.maxVersionExclusive ? `< ${definition.maxVersionExclusive}` : null,
  ].filter(Boolean).join(' ') || 'declared version range'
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
      constraints.push({
        operator,
        version,
      })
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

function parseSemver(value: string): [number, number, number] | null {
  const match = value.match(/(\d+)\.(\d+)\.(\d+)/)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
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

function compareSemver(current: [number, number, number], minimum: [number, number, number]): number {
  const [currentMajor, currentMinor, currentPatch] = current
  const [minimumMajor, minimumMinor, minimumPatch] = minimum
  const pairs: Array<[number, number]> = [
    [currentMajor, minimumMajor],
    [currentMinor, minimumMinor],
    [currentPatch, minimumPatch],
  ]

  for (const [currentPart, minimumPart] of pairs) {
    const diff = currentPart - minimumPart
    if (diff !== 0) return diff
  }

  return 0
}

function uniqueSorted(values: string[]): string[] {
  return [...new Set(values)].sort()
}

function unique(values: string[]): string[] {
  return [...new Set(values)]
}
