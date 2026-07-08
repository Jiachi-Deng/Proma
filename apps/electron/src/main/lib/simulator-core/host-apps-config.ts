import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { loadHostAppModuleCatalog, type HostAppModuleCatalogRefreshOptions } from '../host-apps/catalog'
import { DEFAULT_HOST_APP_MANIFESTS } from '../host-apps/manifests'
import type { HostAppRuntimeManagerOptions } from '../host-apps/runtime-manager'

interface BundledRuntimePathOptions {
  resourcesDirs?: string[]
  platform?: NodeJS.Platform
  arch?: string
}

export function createSimulatorHostAppRuntimeOptions(): HostAppRuntimeManagerOptions {
  const hostStateDir = resolveSimulatorHostStateDir()
  const catalogPath = resolveInitialHostAppCatalogPath(hostStateDir)

  return {
    startDir: __dirname,
    simulatorRoot: process.env.PROMA_SIMULATOR_ROOT,
    manifests: DEFAULT_HOST_APP_MANIFESTS,
    moduleCatalog: loadHostAppModuleCatalog(catalogPath, {
      expectedSha256: process.env.PROMA_HOST_APP_CATALOG_SHA256,
      signaturePath: resolveInitialHostAppCatalogSignaturePath(catalogPath, hostStateDir),
      publicKeyPath: process.env.PROMA_HOST_APP_CATALOG_PUBLIC_KEY_PATH,
    }),
    allowedWorkspaceRoots: ['vendor'],
    hostStateDir,
    promaOrigin: resolvePromaOrigin(),
    runtimePathPrefixes: {
      'open-design': resolveOpenDesignRuntimePathPrefixes(),
    },
    adapterProfileOverrides: resolveAdapterProfileOverrides(),
  }
}

export function createSimulatorHostAppCatalogRefreshOptions(): HostAppModuleCatalogRefreshOptions | null {
  const catalogUrl = process.env.PROMA_HOST_APP_CATALOG_URL
  if (!catalogUrl) return null

  const hostStateDir = resolveSimulatorHostStateDir()

  return {
    catalogUrl,
    cachePath: resolveHostAppCatalogCachePath(hostStateDir),
    signatureUrl: process.env.PROMA_HOST_APP_CATALOG_SIGNATURE_URL,
    signatureCachePath: resolveHostAppCatalogSignatureCachePath(hostStateDir),
    publicKeyPath: process.env.PROMA_HOST_APP_CATALOG_PUBLIC_KEY_PATH,
    expectedSha256: process.env.PROMA_HOST_APP_CATALOG_SHA256,
    timeoutMs: parsePositiveInteger(process.env.PROMA_HOST_APP_CATALOG_TIMEOUT_MS),
  }
}

export function resolveSimulatorHostStateDir(): string {
  return process.env.PROMA_HOST_STATE_DIR ?? path.join(os.homedir(), '.proma', 'simulator-host')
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

function resolveOpenDesignRuntimePathPrefixes(): string[] {
  const candidates = [
    normalizeRuntimeBinaryPath(process.env.PROMA_OPEN_DESIGN_NODE24_PATH),
    ...splitRuntimePathPrefixes(process.env.PROMA_OPEN_DESIGN_RUNTIME_PATH_PREFIXES),
    ...resolveBundledOpenDesignNode24PathPrefixes(),
  ].filter((item): item is string => Boolean(item))

  return Array.from(new Set(candidates))
}

function resolveAdapterProfileOverrides(): HostAppRuntimeManagerOptions['adapterProfileOverrides'] | undefined {
  const openDesignProfile = process.env.PROMA_OPEN_DESIGN_PROFILE?.trim()
  return openDesignProfile ? { 'open-design': openDesignProfile } : undefined
}

export function resolveBundledOpenDesignNode24PathPrefixes(
  options: BundledRuntimePathOptions = {},
): string[] {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const nodeBinaryName = platform === 'win32' ? 'node.exe' : 'node'
  const platformArch = `${platform}-${arch}`
  const candidates = resolveBundledResourcesDirs(options.resourcesDirs)
    .flatMap((resourcesDir) => {
      const runtimeRoot = path.join(resourcesDir, 'runtimes', 'node24')
      return [
        path.join(runtimeRoot, platformArch, 'bin', nodeBinaryName),
        path.join(runtimeRoot, platformArch, nodeBinaryName),
        path.join(runtimeRoot, 'bin', nodeBinaryName),
        path.join(runtimeRoot, nodeBinaryName),
      ]
    })

  const prefixes = candidates
    .filter(isNode24Executable)
    .map((nodePath) => path.dirname(nodePath))

  return Array.from(new Set(prefixes))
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
  return isNodeBinaryName(path.basename(trimmed)) ? path.dirname(trimmed) : trimmed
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

function isNodeBinaryName(value: string): boolean {
  return value === 'node' || value === 'node.exe'
}

function isNode24Executable(nodePath: string): boolean {
  if (!fs.existsSync(nodePath)) return false

  try {
    const version = execFileSync(nodePath, ['--version'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim()
    return /^v24\./.test(version)
  } catch {
    return false
  }
}
