import path from 'node:path'
import type { HostAppRuntimeInfo } from '@proma/shared'
import { checkHttpHealth } from '../health'
import { buildHostAppEnv } from '../security'
import type { HostAppAdapter, HostAppAdapterContext, HostAppHealthResult, HostAppReadinessEvent } from './types'

const LISTENING_PATTERN = /openscience server listening on\s+(https?:\/\/(?:localhost|127\.0\.0\.1):(\d+))/i

export const openScienceAdapter: HostAppAdapter = {
  buildLaunchSpec(context: HostAppAdapterContext) {
    const env = buildHostAppEnv(context.manifest, { hostStateDir: context.hostStateDir })
    return {
      command: 'bun',
      args: [
        'run',
        '--cwd',
        'backend/cli',
        '--conditions=browser',
        'src/index.ts',
        '--print-logs',
        '--log-level',
        'INFO',
        'serve',
        '--port',
        '0',
        '--cors',
        context.promaOrigin,
      ],
      cwd: path.resolve(context.simulatorRoot, 'vendor/openscience'),
      env,
      logPath: context.logPath,
    }
  },

  parseReadiness(event: HostAppReadinessEvent): HostAppRuntimeInfo | null {
    if (event.stream !== 'stdout') return null
    const match = LISTENING_PATTERN.exec(event.line)
    if (!match?.[1] || !match[2]) return null

    const port = Number(match[2])
    return {
      url: `http://127.0.0.1:${port}`,
      port,
      updatedAt: new Date().toISOString(),
    }
  },

  async checkHealth(runtime: HostAppRuntimeInfo): Promise<HostAppHealthResult> {
    if (!runtime.port) return { ok: false, error: { code: 'OPENSCIENCE_PORT_MISSING', message: 'OpenScience 缺少运行端口' } }

    const health = await checkHttpHealth(`http://127.0.0.1:${runtime.port}/global/health`, 3000)
    if (!health.ok) {
      return {
        ok: false,
        error: {
          code: 'OPENSCIENCE_HEALTH_FAILED',
          message: 'OpenScience 健康检查失败',
          details: health.error ?? `HTTP ${health.statusCode ?? 'unknown'}`,
        },
      }
    }

    return { ok: true }
  },

  getUiUrl(runtime: HostAppRuntimeInfo): string | null {
    return runtime.url ?? null
  },
}
