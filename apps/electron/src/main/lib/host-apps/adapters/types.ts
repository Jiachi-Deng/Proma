import type { HostAppErrorInfo, HostAppManifest, HostAppRuntimeInfo } from '@proma/shared'
import type { HostAppProcessSpec } from '../process'

export interface HostAppAdapterContext {
  manifest: HostAppManifest
  simulatorRoot: string
  workspaceRoot: string
  hostStateDir: string
  promaOrigin: string
  projectDir?: string
  logPath: string
  launchSpec: HostAppProcessSpec
}

export interface HostAppReadinessEvent {
  stream: 'stdout' | 'stderr'
  line: string
}

export interface HostAppHealthResult {
  ok: boolean
  error?: HostAppErrorInfo
}

export interface HostAppAdapter {
  buildLaunchSpec: (context: HostAppAdapterContext) => HostAppProcessSpec
  parseReadiness: (event: HostAppReadinessEvent, context: HostAppAdapterContext) => HostAppRuntimeInfo | null
  checkHealth: (runtime: HostAppRuntimeInfo, context: HostAppAdapterContext) => Promise<HostAppHealthResult>
  getUiUrl: (runtime: HostAppRuntimeInfo) => string | null
}
