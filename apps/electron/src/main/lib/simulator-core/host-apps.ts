import os from 'node:os'
import path from 'node:path'
import { registerHostAppIpc } from '../host-apps/ipc'
import { DEFAULT_HOST_APP_MANIFESTS } from '../host-apps/manifests'
import { HostAppRuntimeManager, type HostAppRuntimeManagerOptions } from '../host-apps/runtime-manager'

const hostAppRuntimeManager = new HostAppRuntimeManager(createSimulatorHostAppRuntimeOptions())

export function createSimulatorHostAppRuntimeOptions(): HostAppRuntimeManagerOptions {
  return {
    startDir: __dirname,
    manifests: DEFAULT_HOST_APP_MANIFESTS,
    allowedWorkspaceRoots: ['vendor'],
    hostStateDir: process.env.PROMA_HOST_STATE_DIR ?? path.join(os.homedir(), '.proma', 'simulator-host'),
    promaOrigin: 'http://127.0.0.1',
  }
}

export function registerSimulatorHostAppIpc(): void {
  registerHostAppIpc(hostAppRuntimeManager)
}

export function getSimulatorHostAppRuntimeManager(): HostAppRuntimeManager {
  return hostAppRuntimeManager
}

export async function stopSimulatorHostApps(): Promise<void> {
  await hostAppRuntimeManager.stopAll()
}
