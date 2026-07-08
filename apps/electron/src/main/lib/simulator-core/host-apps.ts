import { refreshHostAppModuleCatalog } from '../host-apps/catalog'
import { registerHostAppIpc } from '../host-apps/ipc'
import { HostAppRuntimeManager } from '../host-apps/runtime-manager'
import {
  createSimulatorHostAppCatalogRefreshOptions,
  createSimulatorHostAppRuntimeOptions,
} from './host-apps-config'

const hostAppRuntimeManager = new HostAppRuntimeManager(createSimulatorHostAppRuntimeOptions())
let catalogRefreshStarted = false

export function registerSimulatorHostAppIpc(): void {
  registerHostAppIpc(hostAppRuntimeManager)
  startSimulatorHostAppCatalogRefresh()
}

export function getSimulatorHostAppRuntimeManager(): HostAppRuntimeManager {
  return hostAppRuntimeManager
}

export function startSimulatorHostAppCatalogRefresh(): void {
  if (catalogRefreshStarted) return
  const options = createSimulatorHostAppCatalogRefreshOptions()
  if (!options) return

  catalogRefreshStarted = true
  void refreshSimulatorHostAppCatalog().catch((error) => {
    console.warn('[Host Apps] 模块 catalog 后台刷新失败', error)
  })
}

export async function refreshSimulatorHostAppCatalog(): Promise<boolean> {
  const options = createSimulatorHostAppCatalogRefreshOptions()
  if (!options) return false

  const catalog = await refreshHostAppModuleCatalog(options)
  if (!catalog) return false

  hostAppRuntimeManager.setModuleCatalog(catalog)
  return true
}

export async function stopSimulatorHostApps(): Promise<void> {
  await hostAppRuntimeManager.stopAll()
}
