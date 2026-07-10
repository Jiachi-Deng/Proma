import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { HostAppErrorInfo, HostAppId, HostAppManifest } from '@proma/shared'

export interface HostAppEnvOptions {
  hostStateDir: string
  pathPrefixes?: string[]
  workspaceRoot?: string
}

export interface HostAppLogTail {
  content: string
  truncated: boolean
  bytesRead: number
}

export interface HostAppLoopbackValidation {
  ok: boolean
  url?: string
  error?: HostAppErrorInfo
}

const BASE_ENV_ALLOWLIST = [
  'HOME',
  'PATH',
  'SHELL',
  'TMPDIR',
  'USER',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
] as const

const PROXY_ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy'] as const

const SECRET_ENV_PATTERN = /TOKEN|KEY|SECRET|PASSWORD|AUTH|COOKIE|SESSION|CREDENTIAL|OPENAI|ANTHROPIC|CLAUDE|GITHUB/i

export function resolveOpenDesignNamespace(hostStateDir: string): string {
  const digest = createHash('sha256')
    .update(path.resolve(hostStateDir))
    .digest('hex')
    .slice(0, 12)
  return `simulator-open-design-${digest}`
}

export function buildHostAppEnv(manifest: HostAppManifest, options: HostAppEnvOptions): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}

  for (const key of BASE_ENV_ALLOWLIST) {
    const value = process.env[key]
    if (value && !SECRET_ENV_PATTERN.test(key)) env[key] = value
  }

  for (const key of PROXY_ENV_KEYS) {
    const value = process.env[key]
    if (value && !proxyContainsCredentials(value)) env[key] = value
  }

  env.PATH = prependPathPrefixes(options.pathPrefixes, env.PATH)
  env.NO_COLOR = '1'
  env.PROMA_HOST_APP_ID = manifest.id
  env.PROMA_HOST_STATE_DIR = options.hostStateDir

  if (manifest.kind !== 'host') {
    const appStateDir = path.join(options.hostStateDir, manifest.id)
    env.PROMA_HOST_APP_STATE_DIR = appStateDir
    env.PROMA_HOST_APP_DATA_DIR = path.join(appStateDir, 'data')
    env.HOME = path.join(appStateDir, 'home')
    env.XDG_CONFIG_HOME = path.join(appStateDir, 'config')
    env.XDG_DATA_HOME = path.join(appStateDir, 'data')
    env.XDG_CACHE_HOME = path.join(appStateDir, 'cache')
    env.XDG_STATE_HOME = path.join(appStateDir, 'state')
    env.COREPACK_HOME = path.join(appStateDir, 'corepack')
    env.PNPM_HOME = path.join(appStateDir, 'pnpm-home')
    env.npm_config_cache = path.join(appStateDir, 'npm-cache')
    env.npm_config_store_dir = path.join(appStateDir, 'pnpm-store')
  }

  if (manifest.id === 'open-design') {
    env.OD_DATA_DIR = path.join(options.hostStateDir, 'open-design', 'data')
    if (manifest.adapter.profile === 'packaged-headless') {
      env.OD_PACKAGED_NAMESPACE = resolveOpenDesignNamespace(options.hostStateDir)
      if (options.workspaceRoot) env.OD_RESOURCE_ROOT = realpathIfExists(options.workspaceRoot)
    }
  }

  return env
}

function realpathIfExists(value: string): string {
  try {
    return fs.realpathSync(value)
  } catch {
    return value
  }
}

function prependPathPrefixes(prefixes: string[] | undefined, existingPath: string | undefined): string | undefined {
  const runtimePaths = Array.from(new Set((prefixes ?? []).map((item) => item.trim()).filter(Boolean)))
  if (runtimePaths.length === 0) return existingPath
  return [...runtimePaths, existingPath].filter((item): item is string => Boolean(item)).join(path.delimiter)
}

export function resolveHostAppLogPath(appId: HostAppId, hostStateDir: string): string {
  return path.join(hostStateDir, 'logs', appId, 'latest.log')
}

export function isLoopbackUrl(value: string): boolean {
  return validateLoopbackUrl(value).ok
}

export function validateLoopbackUrl(
  value: string,
  options: { expectedPort?: number } = {},
): HostAppLoopbackValidation {
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:') {
      return {
        ok: false,
        error: {
          code: 'HOST_APP_URL_PROTOCOL_DENIED',
          message: `模块 URL 只允许 http 协议: ${value}`,
        },
      }
    }

    if (url.username || url.password) {
      return {
        ok: false,
        error: {
          code: 'HOST_APP_URL_CREDENTIALS_DENIED',
          message: `模块 URL 不能包含用户名或密码: ${value}`,
        },
      }
    }

    const hostname = url.hostname.toLowerCase()
    const isLoopback =
      hostname === 'localhost' ||
      hostname === '::1' ||
      hostname === '[::1]' ||
      hostname === '127.0.0.1' ||
      /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)

    if (!isLoopback) {
      return {
        ok: false,
        error: {
          code: 'HOST_APP_URL_HOST_DENIED',
          message: `模块 URL 只允许 loopback host: ${value}`,
        },
      }
    }

    if (options.expectedPort != null && url.port !== String(options.expectedPort)) {
      return {
        ok: false,
        error: {
          code: 'HOST_APP_URL_PORT_MISMATCH',
          message: `模块 URL 端口与运行时端口不一致: ${value}`,
        },
      }
    }

    return { ok: true, url: url.toString() }
  } catch {
    return {
      ok: false,
      error: {
        code: 'HOST_APP_URL_INVALID',
        message: `模块 URL 无效: ${value}`,
      },
    }
  }
}

export function assertLoopbackUrl(value: string, appId: HostAppId): void {
  const result = validateLoopbackUrl(value)
  if (result.ok) return
  throw new Error(result.error?.message ?? `模块 ${appId} 只能加载 loopback URL: ${value}`)
}

export function readHostAppLogTail(appId: HostAppId, hostStateDir: string, maxBytes = 64 * 1024): HostAppLogTail {
  const safeMaxBytes = Math.min(maxBytes, 256 * 1024)
  const logPath = resolveHostAppLogPath(appId, hostStateDir)
  const logDir = path.dirname(logPath)
  const realLogDir = fs.realpathSync(logDir)
  const realLogPath = fs.realpathSync(logPath)

  if (!isPathInside(realLogPath, realLogDir)) {
    throw new Error(`日志路径越界: ${logPath}`)
  }

  const stats = fs.statSync(realLogPath)
  const start = Math.max(0, stats.size - safeMaxBytes)
  const length = stats.size - start
  const buffer = Buffer.alloc(length)
  const fd = fs.openSync(realLogPath, 'r')

  try {
    fs.readSync(fd, buffer, 0, length, start)
  } finally {
    fs.closeSync(fd)
  }

  return {
    content: redactHostAppLogText(buffer.toString('utf8')),
    truncated: start > 0,
    bytesRead: length,
  }
}

function proxyContainsCredentials(value: string): boolean {
  try {
    const url = new URL(value)
    return Boolean(url.username || url.password)
  } catch {
    return true
  }
}

export function redactHostAppLogText(value: string): string {
  return value
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s]+/gi, '$1[REDACTED]')
    .replace(/(TOKEN|KEY|SECRET|PASSWORD|AUTH|COOKIE|SESSION|CREDENTIAL)([_A-Z0-9-]*)(=|:)\s*([^\s]+)/gi, '$1$2$3 [REDACTED]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g, '[REDACTED]')
}

function isPathInside(childPath: string, parentPath: string): boolean {
  const relativePath = path.relative(parentPath, childPath)
  return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath))
}
