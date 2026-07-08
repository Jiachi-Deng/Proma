import type { HostAppRuntimeInfo } from '@proma/shared'
import { checkHttpHealth } from '../health'
import type { HostAppAdapter, HostAppAdapterContext, HostAppHealthResult, HostAppReadinessEvent } from './types'

let readinessBuffer = ''

export const openDesignAdapter: HostAppAdapter = {
  buildLaunchSpec(context: HostAppAdapterContext) {
    return context.launchSpec
  },

  parseReadiness(event: HostAppReadinessEvent, context: HostAppAdapterContext): HostAppRuntimeInfo | null {
    if (event.stream !== 'stdout') return null

    if (context.manifest.adapter.profile === 'packaged-headless') {
      const webUrl = findHttpUrl(event.line)
      if (!webUrl) return null

      return {
        webUrl,
        url: webUrl,
        port: portFromUrl(webUrl),
        updatedAt: new Date().toISOString(),
      }
    }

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

  async checkHealth(runtime: HostAppRuntimeInfo, context: HostAppAdapterContext): Promise<HostAppHealthResult> {
    const webUrl = runtime.webUrl ?? runtime.url
    if (!webUrl) return { ok: false, error: { code: 'OPEN_DESIGN_WEB_URL_MISSING', message: 'OpenDesign 缺少 web UI URL' } }

    if (!runtime.daemonUrl && context.manifest.adapter.profile === 'packaged-headless') {
      const webHealth = await checkHttpHealth(webUrl, 3000)
      if (webHealth.ok) return { ok: true }
      return {
        ok: false,
        error: {
          code: 'OPEN_DESIGN_HEALTH_FAILED',
          message: 'OpenDesign packaged web UI 健康检查失败',
          details: webHealth.error ?? `HTTP ${webHealth.statusCode ?? 'unknown'}`,
        },
      }
    }

    if (!runtime.daemonUrl) return { ok: false, error: { code: 'OPEN_DESIGN_DAEMON_URL_MISSING', message: 'OpenDesign 缺少 daemon URL' } }

    const daemonHealth = await checkHttpHealth(new URL('/api/health', runtime.daemonUrl).toString(), 3000)
    if (!daemonHealth.ok) {
      return {
        ok: false,
        error: {
          code: 'OPEN_DESIGN_HEALTH_FAILED',
          message: 'OpenDesign daemon 健康检查失败',
          details: daemonHealth.error ?? `HTTP ${daemonHealth.statusCode ?? 'unknown'}`,
        },
      }
    }

    const webHealth = await checkHttpHealth(webUrl, 3000)
    if (!webHealth.ok) {
      return {
        ok: false,
        error: {
          code: 'OPEN_DESIGN_HEALTH_FAILED',
          message: 'OpenDesign web UI 健康检查失败',
          details: webHealth.error ?? `HTTP ${webHealth.statusCode ?? 'unknown'}`,
        },
      }
    }

    return { ok: true }
  },

  getUiUrl(runtime: HostAppRuntimeInfo): string | null {
    return runtime.webUrl ?? runtime.url ?? null
  },
}

function findHttpUrl(value: string): string | null {
  return value.match(/https?:\/\/[^\s]+/)?.[0] ?? null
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
