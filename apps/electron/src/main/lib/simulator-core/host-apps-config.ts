import os from 'node:os'
import path from 'node:path'
import { loadHostAppModuleCatalog } from '../host-apps/catalog'
import { DEFAULT_HOST_APP_MANIFESTS } from '../host-apps/manifests'
import type { HostAppRuntimeManagerOptions } from '../host-apps/runtime-manager'

export function createSimulatorHostAppRuntimeOptions(): HostAppRuntimeManagerOptions {
  return {
    startDir: __dirname,
    manifests: DEFAULT_HOST_APP_MANIFESTS,
    moduleCatalog: loadHostAppModuleCatalog(process.env.PROMA_HOST_APP_CATALOG_PATH, {
      expectedSha256: process.env.PROMA_HOST_APP_CATALOG_SHA256,
    }),
    allowedWorkspaceRoots: ['vendor'],
    hostStateDir: process.env.PROMA_HOST_STATE_DIR ?? path.join(os.homedir(), '.proma', 'simulator-host'),
    promaOrigin: 'http://127.0.0.1',
  }
}
