import { registerHostAppIpc } from '../host-apps/ipc'
import { HostAppRuntimeManager } from '../host-apps/runtime-manager'
import { createSimulatorHostAppRuntimeOptions } from './host-apps-config'

const hostAppRuntimeManager = new HostAppRuntimeManager(createSimulatorHostAppRuntimeOptions())

export function registerSimulatorHostAppIpc(): void {
  registerHostAppIpc(hostAppRuntimeManager)
}

export function getSimulatorHostAppRuntimeManager(): HostAppRuntimeManager {
  return hostAppRuntimeManager
}

export async function stopSimulatorHostApps(): Promise<void> {
  await hostAppRuntimeManager.stopAll()
}
