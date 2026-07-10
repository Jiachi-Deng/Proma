import { BrowserWindow } from 'electron'
import { HOST_APP_IPC_CHANNELS, type HostAppCatalogUpdatedPayload } from '@proma/shared'
import { refreshHostAppModuleCatalog } from '../host-apps/catalog'
import { registerHostAppIpc } from '../host-apps/ipc'
import { HostAppRuntimeManager } from '../host-apps/runtime-manager'
import {
  createSimulatorHostAppCatalogRefreshOptions,
  createSimulatorHostAppRuntimeOptions,
  resolveSimulatorHostAppResourcePackResourcesDirs,
  resolveHostAppRuntimeDependencyOptions,
} from './host-apps-config'
import { DEFAULT_HOST_APP_MANIFESTS } from '../host-apps/manifests'
import { openDesignHostAgentAccess } from '../agent-service'

const hostAppRuntimeManager = new HostAppRuntimeManager({
  ...createSimulatorHostAppRuntimeOptions(),
  hostAgentAccess: openDesignHostAgentAccess,
})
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
  hostAppRuntimeManager.setRuntimeDependencyResolution(
    resolveHostAppRuntimeDependencyOptions(DEFAULT_HOST_APP_MANIFESTS, catalog, {
      resourcesDirs: resolveSimulatorHostAppResourcePackResourcesDirs(),
    }),
  )
  broadcastHostAppCatalogUpdated({
    refreshedAt: new Date().toISOString(),
    apps: hostAppRuntimeManager.list(),
  })
  return true
}

export async function stopSimulatorHostApps(): Promise<void> {
  await hostAppRuntimeManager.stopAll()
}

function broadcastHostAppCatalogUpdated(payload: HostAppCatalogUpdatedPayload): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.webContents.isDestroyed()) continue
    win.webContents.send(HOST_APP_IPC_CHANNELS.CATALOG_UPDATED, payload)
  }
}
