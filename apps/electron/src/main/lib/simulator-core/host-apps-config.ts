import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { HostAppErrorInfo, HostAppId, HostAppManifest, HostAppModuleCatalog } from '@proma/shared'
import {
  applyHostAppModuleCatalog,
  loadHostAppModuleCatalog,
  type HostAppModuleCatalogRefreshOptions,
} from '../host-apps/catalog'
import { DEFAULT_HOST_APP_MANIFESTS } from '../host-apps/manifests'
import {
  resolveBundledRuntimePackPathPrefixes,
  resolveRuntimePackResourcesDirs,
  resolveRuntimePackDependencies,
  type RuntimePackResolutionOptions,
} from '../host-apps/runtime-packs'
import { resolveResourcePackDependencies } from '../host-apps/resource-packs'
import type { HostAppRuntimeManagerOptions } from '../host-apps/runtime-manager'
import { HOST_APP_RELEASE_PUBLIC_KEY_PEM } from '../host-apps/release-trust'

export const DEFAULT_HOST_APP_CATALOG_URL =
  'https://github.com/Jiachi-Deng/Proma/releases/download/host-apps-v0.1.0-rc.5/host-app-catalog.json'

export interface HostAppRuntimeDependencyOptions {
  runtimePathPrefixes: Partial<Record<HostAppId, string[]>>
  runtimeDependencyErrors: Partial<Record<HostAppId, HostAppErrorInfo>>
  resourceDependencyErrors: Partial<Record<HostAppId, HostAppErrorInfo>>
}

export function createSimulatorHostAppRuntimeOptions(): HostAppRuntimeManagerOptions {
  const hostStateDir = resolveSimulatorHostStateDir()
  const catalogPath = resolveInitialHostAppCatalogPath(hostStateDir)
  const moduleCatalog = loadHostAppModuleCatalog(catalogPath, {
    expectedSha256: process.env.PROMA_HOST_APP_CATALOG_SHA256,
    signaturePath: resolveInitialHostAppCatalogSignaturePath(catalogPath, hostStateDir),
    publicKeyPath: process.env.PROMA_HOST_APP_CATALOG_PUBLIC_KEY_PATH,
    publicKeyPem: process.env.PROMA_HOST_APP_CATALOG_PUBLIC_KEY_PATH ? undefined : HOST_APP_RELEASE_PUBLIC_KEY_PEM,
  })
  const resourcePackResourcesDirs = resolveSimulatorHostAppResourcePackResourcesDirs(hostStateDir)

  const runtimeDependencyResolution = resolveHostAppRuntimeDependencyOptions(
    DEFAULT_HOST_APP_MANIFESTS,
    moduleCatalog,
    {
      resourcesDirs: resourcePackResourcesDirs,
    },
  )

  return {
    startDir: __dirname,
    simulatorRoot: process.env.PROMA_SIMULATOR_ROOT,
    manifests: DEFAULT_HOST_APP_MANIFESTS,
    moduleCatalog,
    allowedWorkspaceRoots: ['vendor'],
    hostStateDir,
    promaOrigin: resolvePromaOrigin(),
    runtimePathPrefixes: runtimeDependencyResolution.runtimePathPrefixes,
    runtimeDependencyErrors: runtimeDependencyResolution.runtimeDependencyErrors,
    resourceDependencyErrors: runtimeDependencyResolution.resourceDependencyErrors,
    resourcePackResourcesDirs,
    adapterProfileOverrides: resolveAdapterProfileOverrides(),
  }
}

export function createSimulatorHostAppCatalogRefreshOptions(): HostAppModuleCatalogRefreshOptions | null {
  const catalogUrl = process.env.PROMA_HOST_APP_CATALOG_URL ?? DEFAULT_HOST_APP_CATALOG_URL

  const hostStateDir = resolveSimulatorHostStateDir()

  return {
    catalogUrl,
    cachePath: resolveHostAppCatalogCachePath(hostStateDir),
    signatureUrl: process.env.PROMA_HOST_APP_CATALOG_SIGNATURE_URL ?? `${catalogUrl}.sig`,
    signatureCachePath: resolveHostAppCatalogSignatureCachePath(hostStateDir),
    publicKeyPath: process.env.PROMA_HOST_APP_CATALOG_PUBLIC_KEY_PATH,
    publicKeyPem: process.env.PROMA_HOST_APP_CATALOG_PUBLIC_KEY_PATH ? undefined : HOST_APP_RELEASE_PUBLIC_KEY_PEM,
    expectedSha256: process.env.PROMA_HOST_APP_CATALOG_SHA256,
    timeoutMs: parsePositiveInteger(process.env.PROMA_HOST_APP_CATALOG_TIMEOUT_MS),
  }
}

export function resolveSimulatorHostStateDir(): string {
  return process.env.PROMA_HOST_STATE_DIR ?? path.join(os.homedir(), '.proma', 'simulator-host')
}

export function resolveSimulatorHostAppResourcePackResourcesDirs(hostStateDir = resolveSimulatorHostStateDir()): string[] {
  return unique([
    path.join(hostStateDir, 'resources'),
    ...resolveRuntimePackResourcesDirs(),
  ])
}

function resolvePromaOrigin(): string {
  return process.env.PROMA_HOST_APP_PROMA_ORIGIN ?? 'http://localhost:5173'
}

function resolveInitialHostAppCatalogPath(hostStateDir: string): string | undefined {
  if (process.env.PROMA_HOST_APP_CATALOG_PATH) return process.env.PROMA_HOST_APP_CATALOG_PATH

  const cachePath = resolveHostAppCatalogCachePath(hostStateDir)
  return fs.existsSync(cachePath) ? cachePath : undefined
}

function resolveInitialHostAppCatalogSignaturePath(
  catalogPath: string | undefined,
  hostStateDir: string,
): string | undefined {
  if (!catalogPath) return undefined
  if (process.env.PROMA_HOST_APP_CATALOG_SIGNATURE_PATH) {
    return process.env.PROMA_HOST_APP_CATALOG_SIGNATURE_PATH
  }

  const cachePath = resolveHostAppCatalogCachePath(hostStateDir)
  if (catalogPath === cachePath) return resolveHostAppCatalogSignatureCachePath(hostStateDir)
  return `${catalogPath}.sig`
}

function resolveHostAppCatalogCachePath(hostStateDir: string): string {
  return process.env.PROMA_HOST_APP_CATALOG_CACHE_PATH
    ?? path.join(hostStateDir, 'catalog', 'host-app-catalog.json')
}

function resolveHostAppCatalogSignatureCachePath(hostStateDir: string): string {
  return process.env.PROMA_HOST_APP_CATALOG_SIGNATURE_CACHE_PATH
    ?? `${resolveHostAppCatalogCachePath(hostStateDir)}.sig`
}

function parsePositiveInteger(value?: string): number | undefined {
  if (!value) return undefined
  const parsed = Number(value)
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined
}

export function resolveHostAppRuntimePathPrefixes(
  manifests: readonly HostAppManifest[],
  moduleCatalog: HostAppModuleCatalog | null | undefined,
  options: RuntimePackResolutionOptions = {},
): Partial<Record<HostAppId, string[]>> {
  return resolveHostAppRuntimeDependencyOptions(manifests, moduleCatalog, options).runtimePathPrefixes
}

export function resolveHostAppRuntimeDependencyErrors(
  manifests: readonly HostAppManifest[],
  moduleCatalog: HostAppModuleCatalog | null | undefined,
  options: RuntimePackResolutionOptions = {},
): Partial<Record<HostAppId, HostAppErrorInfo>> {
  return resolveHostAppRuntimeDependencyOptions(manifests, moduleCatalog, options).runtimeDependencyErrors
}

export function resolveHostAppResourceDependencyErrors(
  manifests: readonly HostAppManifest[],
  moduleCatalog: HostAppModuleCatalog | null | undefined,
  options: RuntimePackResolutionOptions = {},
): Partial<Record<HostAppId, HostAppErrorInfo>> {
  return resolveHostAppRuntimeDependencyOptions(manifests, moduleCatalog, options).resourceDependencyErrors
}

export function resolveHostAppRuntimeDependencyOptions(
  manifests: readonly HostAppManifest[],
  moduleCatalog: HostAppModuleCatalog | null | undefined,
  options: RuntimePackResolutionOptions = {},
): HostAppRuntimeDependencyOptions {
  const effectiveManifests = applyHostAppModuleCatalog(manifests, moduleCatalog)
  const runtimePathPrefixes: Partial<Record<HostAppId, string[]>> = {}
  const runtimeDependencyErrors: Partial<Record<HostAppId, HostAppErrorInfo>> = {}
  const resourceDependencyErrors: Partial<Record<HostAppId, HostAppErrorInfo>> = {}

  for (const manifest of effectiveManifests) {
    const runtimeDependencyResolution = resolveRuntimePackDependencies(
      manifest.installation?.runtimeDependencies,
      options,
    )
    const declaredRuntimePrefixes = runtimeDependencyResolution.pathPrefixes
    const appSpecificPrefixes = manifest.id === 'open-design'
      ? resolveOpenDesignRuntimePathPrefixesWithOptions(options)
      : []
    const pathPrefixes = unique([...appSpecificPrefixes, ...declaredRuntimePrefixes])
    if (pathPrefixes.length > 0) runtimePathPrefixes[manifest.id] = pathPrefixes
    if (runtimeDependencyResolution.missingRequired.length > 0) {
      runtimeDependencyErrors[manifest.id] = {
        code: 'HOST_APP_RUNTIME_PACK_MISSING',
        message: `${manifest.name} 缺少必需 runtime pack`,
        details: runtimeDependencyResolution.missingRequired
          .map(formatMissingRuntimeDependency)
          .join('\n'),
      }
    }

    const resourceDependencyResolution = resolveResourcePackDependencies(
      manifest.installation?.resourceDependencies,
      options,
    )
    if (resourceDependencyResolution.missingRequired.length > 0) {
      resourceDependencyErrors[manifest.id] = {
        code: 'HOST_APP_RESOURCE_PACK_MISSING',
        message: `${manifest.name} 缺少必需 resource pack`,
        details: resourceDependencyResolution.missingRequired
          .map(formatMissingResourceDependency)
          .join('\n'),
      }
    }
  }

  return {
    runtimePathPrefixes,
    runtimeDependencyErrors,
    resourceDependencyErrors,
  }
}

function resolveOpenDesignRuntimePathPrefixesWithOptions(options: RuntimePackResolutionOptions): string[] {
  const candidates = [
    normalizeRuntimeBinaryPath(process.env.PROMA_OPEN_DESIGN_NODE24_PATH),
    ...splitRuntimePathPrefixes(process.env.PROMA_OPEN_DESIGN_RUNTIME_PATH_PREFIXES),
    ...resolveBundledOpenDesignNode24PathPrefixes(options),
  ].filter((item): item is string => Boolean(item))

  return unique(candidates)
}

function resolveAdapterProfileOverrides(): HostAppRuntimeManagerOptions['adapterProfileOverrides'] | undefined {
  const openDesignProfile = process.env.PROMA_OPEN_DESIGN_PROFILE?.trim()
  return openDesignProfile ? { 'open-design': openDesignProfile } : undefined
}

export function resolveBundledOpenDesignNode24PathPrefixes(
  options: RuntimePackResolutionOptions = {},
): string[] {
  return resolveBundledRuntimePackPathPrefixes('node24', options)
}

function splitRuntimePathPrefixes(value?: string): Array<string | null> {
  if (!value) return []
  return value.split(path.delimiter).map(normalizeRuntimePathPrefix)
}

function normalizeRuntimePathPrefix(value?: string): string | null {
  const trimmed = value?.trim()
  if (!trimmed) return null
  return trimmed
}

function normalizeRuntimeBinaryPath(value?: string): string | null {
  const trimmed = value?.trim()
  if (!trimmed) return null
  return isRuntimeBinaryName(path.basename(trimmed)) ? path.dirname(trimmed) : trimmed
}

function isRuntimeBinaryName(value: string): boolean {
  return value === 'node' || value === 'node.exe' || value === 'bun' || value === 'bun.exe'
}

function formatMissingRuntimeDependency(
  item: ReturnType<typeof resolveRuntimePackDependencies>['missingRequired'][number],
): string {
  const dependencyName = item.dependency.name ?? item.dependency.id
  const version = item.dependency.version ? ` ${item.dependency.version}` : ''
  const reason = item.reason ?? item.pack?.reason ?? 'runtime pack unavailable'
  return `${dependencyName}${version}: ${reason}`
}

function formatMissingResourceDependency(
  item: ReturnType<typeof resolveResourcePackDependencies>['missingRequired'][number],
): string {
  const dependencyName = item.dependency.name ?? item.dependency.id
  const version = item.dependency.version ? ` ${item.dependency.version}` : ''
  const reason = item.reason ?? item.pack?.reason ?? 'resource pack unavailable'
  return `${dependencyName}${version}: ${reason}`
}

function unique(values: string[]): string[] {
  return [...new Set(values)]
}
