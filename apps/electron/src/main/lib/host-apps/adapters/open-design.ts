import path from 'node:path'
import type { HostAppRuntimeInfo } from '@proma/shared'
import { checkHttpHealth } from '../health'
import { buildHostAppEnv } from '../security'
import type { HostAppAdapter, HostAppAdapterContext, HostAppHealthResult, HostAppReadinessEvent } from './types'

let readinessBuffer = ''

export const openDesignAdapter: HostAppAdapter = {
  buildLaunchSpec(context) {
    const env = buildHostAppEnv(context.manifest, { hostStateDir: context.hostStateDir })
    return {
      command: 'corepack',
      args: [
        'pnpm',
        'tools-dev',
        'run',
        'web',
        '--namespace',
        'simulator-open-design',
        '--tools-dev-root',
        path.join(context.hostStateDir, 'open-design', 'runtime'),
        '--no-env-file',
        '--json',
      ],
      cwd: path.resolve(context.simulatorRoot, 'vendor/open-design'),
      env,
      logPath: context.logPath,
    }
  },

  parseReadiness(event: HostAppReadinessEvent): HostAppRuntimeInfo | null {
    if (event.stream !== 'stdout') return null

    const payload = parseReadinessJson(event.line)
    if (!payload) return null

    const daemonUrl = findUrl(payload, ['daemon', 'status', 'url'])
    const webUrl = findUrl(payload, ['web', 'status', 'url'])
    if (!daemonUrl || !webUrl) return null

    return {
      daemonUrl,
      webUrl,
      url: webUrl,
      port: portFromUrl(webUrl),
      updatedAt: new Date().toISOString(),
    }
  },

  async checkHealth(runtime: HostAppRuntimeInfo): Promise<HostAppHealthResult> {
    if (!runtime.daemonUrl) return { ok: false, error: { code: 'OPEN_DESIGN_DAEMON_URL_MISSING', message: 'OpenDesign 缺少 daemon URL' } }

    const health = await checkHttpHealth(new URL('/api/health', runtime.daemonUrl).toString(), 3000)
    if (!health.ok) {
      return {
        ok: false,
        error: {
          code: 'OPEN_DESIGN_HEALTH_FAILED',
          message: 'OpenDesign daemon 健康检查失败',
          details: health.error ?? `HTTP ${health.statusCode ?? 'unknown'}`,
        },
      }
    }

    return { ok: true }
  },

  getUiUrl(runtime: HostAppRuntimeInfo): string | null {
    return runtime.webUrl ?? runtime.url ?? null
  },
}

function parseReadinessJson(line: string): unknown | null {
  const trimmedLine = line.trim()
  if (!trimmedLine && !readinessBuffer) return null

  if (!readinessBuffer && !trimmedLine.startsWith('{')) return null
  readinessBuffer = readinessBuffer ? `${readinessBuffer}\n${line}` : line

  try {
    const payload = JSON.parse(readinessBuffer)
    readinessBuffer = ''
    return payload
  } catch {
    if (readinessBuffer.length > 512 * 1024) readinessBuffer = ''
    return null
  }
}

function findUrl(value: unknown, preferredPath: string[]): string | null {
  const direct = readNestedString(value, ['started', ...preferredPath]) ?? readNestedString(value, preferredPath)
  if (direct) return direct

  if (Array.isArray(value)) {
    for (const item of value) {
      const nested = findUrl(item, preferredPath)
      if (nested) return nested
    }
  }

  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) {
      const nested = findUrl(child, preferredPath)
      if (nested) return nested
    }
  }

  return null
}

function readNestedString(value: unknown, pathParts: string[]): string | null {
  let current = value
  for (const part of pathParts) {
    if (!current || typeof current !== 'object' || !(part in current)) return null
    current = (current as Record<string, unknown>)[part]
  }
  return typeof current === 'string' ? current : null
}

function portFromUrl(url: string): number | undefined {
  const port = Number(new URL(url).port)
  return Number.isFinite(port) ? port : undefined
}
