import path from 'node:path'
import { getConfigDir } from '../../config-paths'
import type { CodexRuntimeDistributionManagerOptions } from './artifacts/distribution-manager'

export const CODEX_RUNTIME_CONFIG_ENV = Object.freeze({
  catalogUrl: 'PROMA_CODEX_RUNTIME_CATALOG_URL',
  allowLocalCatalog: 'PROMA_CODEX_RUNTIME_ALLOW_LOCAL_CATALOG',
  development: 'PROMA_DEV',
} as const)

export const DEFAULT_CODEX_RUNTIME_CATALOG_URL =
  'https://github.com/Jiachi-Deng/Proma/releases/download/codex-runtime-v0.139.0-rc.1/runtime-artifact-catalog-v1.json'

export interface CodexRuntimeHostPaths {
  rootDir: string
  profileRoot: string
  eventRoot: string
  logRoot: string
  catalogCachePath: string
}

export interface CodexRuntimeHostConfig {
  paths: CodexRuntimeHostPaths
  distribution: CodexRuntimeDistributionManagerOptions | null
}

export function resolveCodexRuntimeHostPaths(
  configDir = getConfigDir(),
): CodexRuntimeHostPaths {
  if (typeof configDir !== 'string' || configDir.trim().length === 0) {
    throw new TypeError('Proma config directory is required for Codex runtime paths')
  }
  const resolvedConfigDir = path.resolve(configDir)
  if (resolvedConfigDir === path.parse(resolvedConfigDir).root) {
    throw new Error('Proma config directory cannot be a filesystem root')
  }
  const stateRoot = path.join(resolvedConfigDir, 'agent-runtimes', 'codex')
  return Object.freeze({
    rootDir: path.join(resolvedConfigDir, 'runtimes', 'codex'),
    profileRoot: path.join(stateRoot, 'profiles'),
    eventRoot: path.join(stateRoot, 'events'),
    logRoot: path.join(stateRoot, 'logs'),
    catalogCachePath: path.join(stateRoot, 'catalog', 'runtime-artifact-catalog-v1.json'),
  })
}

export function createCodexRuntimeHostConfig(
  options: {
    configDir?: string
    env?: Readonly<NodeJS.ProcessEnv>
  } = {},
): CodexRuntimeHostConfig {
  const env = options.env ?? process.env
  const paths = resolveCodexRuntimeHostPaths(options.configDir)
  const catalogUrl = optionalNonEmpty(env[CODEX_RUNTIME_CONFIG_ENV.catalogUrl])
    ?? DEFAULT_CODEX_RUNTIME_CATALOG_URL

  const allowLocalCatalog = readBooleanFlag(
    env[CODEX_RUNTIME_CONFIG_ENV.allowLocalCatalog],
  )
  const development = readBooleanFlag(env[CODEX_RUNTIME_CONFIG_ENV.development])
  return {
    paths,
    distribution: {
      catalogUrl,
      cachePath: paths.catalogCachePath,
      runtimeRoot: paths.rootDir,
      allowInsecureLocalhost: development && allowLocalCatalog,
      allowFile: development && allowLocalCatalog,
    },
  }
}

function optionalNonEmpty(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const normalized = value.trim()
  if (!normalized) return undefined
  if (normalized !== value) {
    throw new Error(`${CODEX_RUNTIME_CONFIG_ENV.catalogUrl} must not contain surrounding whitespace`)
  }
  return normalized
}

function readBooleanFlag(value: string | undefined): boolean {
  if (!value) return false
  const normalized = value.trim().toLowerCase()
  return normalized === '1' || normalized === 'true'
}
