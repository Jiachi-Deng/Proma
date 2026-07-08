import { ipcMain } from 'electron'
import {
  HOST_APP_IPC_CHANNELS,
  type HostAppActionResult,
  type HostAppId,
  type HostAppInstallInput,
  type HostAppListResult,
  type HostAppRollbackInput,
  type HostAppStartInput,
  type HostAppState,
  type HostAppStopInput,
  type HostAppUpdateInput,
} from '@proma/shared'
import { HostAppRuntimeManager } from './runtime-manager'

const HOST_APP_IDS = new Set<HostAppId>(['proma', 'open-design', 'openscience'])

let registered = false

export function registerHostAppIpc(runtimeManager: HostAppRuntimeManager): void {
  if (registered) return
  registered = true

  ipcMain.handle(
    HOST_APP_IPC_CHANNELS.LIST,
    async (): Promise<HostAppListResult> => {
      return { apps: runtimeManager.list() }
    },
  )

  ipcMain.handle(
    HOST_APP_IPC_CHANNELS.GET,
    async (_, id: unknown): Promise<HostAppState | null> => {
      return runtimeManager.get(parseHostAppId(id))
    },
  )

  ipcMain.handle(
    HOST_APP_IPC_CHANNELS.START,
    async (_, input: unknown): Promise<HostAppActionResult> => {
      const parsed = parseStartInput(input)
      return runtimeManager.start(parsed.id, parsed.projectDir)
    },
  )

  ipcMain.handle(
    HOST_APP_IPC_CHANNELS.INSTALL,
    async (event, input: unknown): Promise<HostAppActionResult> => {
      const parsed = parseInstallInput(input)
      return runtimeManager.install(parsed.id, {
        onProgress: (payload) => {
          if (event.sender.isDestroyed()) return
          try {
            event.sender.send(HOST_APP_IPC_CHANNELS.INSTALL_PROGRESS, payload)
          } catch (error) {
            console.warn('[Host Apps] 安装进度事件发送失败', error)
          }
        },
      })
    },
  )

  ipcMain.handle(
    HOST_APP_IPC_CHANNELS.UPDATE,
    async (event, input: unknown): Promise<HostAppActionResult> => {
      const parsed = parseUpdateInput(input)
      return runtimeManager.install(parsed.id, {
        force: true,
        onProgress: (payload) => {
          if (event.sender.isDestroyed()) return
          try {
            event.sender.send(HOST_APP_IPC_CHANNELS.INSTALL_PROGRESS, payload)
          } catch (error) {
            console.warn('[Host Apps] 更新进度事件发送失败', error)
          }
        },
      })
    },
  )

  ipcMain.handle(
    HOST_APP_IPC_CHANNELS.ROLLBACK,
    async (_, input: unknown): Promise<HostAppActionResult> => {
      const parsed = parseRollbackInput(input)
      return runtimeManager.rollback(parsed.id)
    },
  )

  ipcMain.handle(
    HOST_APP_IPC_CHANNELS.INSTALL_CANCEL,
    async (_, input: unknown): Promise<boolean> => {
      const parsed = parseInstallInput(input)
      return runtimeManager.cancelInstall(parsed.id)
    },
  )

  ipcMain.handle(
    HOST_APP_IPC_CHANNELS.STOP,
    async (_, input: unknown): Promise<HostAppActionResult> => {
      const parsed = parseStopInput(input)
      return runtimeManager.stop(parsed.id)
    },
  )

  ipcMain.handle(
    HOST_APP_IPC_CHANNELS.STOP_ALL,
    async (): Promise<void> => {
      await runtimeManager.stopAll()
    },
  )
}

function parseHostAppId(value: unknown): HostAppId {
  if (typeof value === 'string' && HOST_APP_IDS.has(value as HostAppId)) {
    return value as HostAppId
  }

  throw new Error(`无效的 Host App id: ${String(value)}`)
}

function parseStartInput(input: unknown): HostAppStartInput {
  if (!isRecord(input)) throw new Error('启动 Host App 需要传入对象参数')

  const id = parseHostAppId(input.id)
  const projectDir = input.projectDir
  if (projectDir !== undefined && typeof projectDir !== 'string') {
    throw new Error('Host App projectDir 必须是字符串')
  }

  return { id, projectDir }
}

function parseInstallInput(input: unknown): HostAppInstallInput {
  if (!isRecord(input)) throw new Error('安装 Host App 需要传入对象参数')
  return { id: parseHostAppId(input.id) }
}

function parseUpdateInput(input: unknown): HostAppUpdateInput {
  if (!isRecord(input)) throw new Error('更新 Host App 需要传入对象参数')
  return { id: parseHostAppId(input.id) }
}

function parseRollbackInput(input: unknown): HostAppRollbackInput {
  if (!isRecord(input)) throw new Error('回滚 Host App 需要传入对象参数')
  return { id: parseHostAppId(input.id) }
}

function parseStopInput(input: unknown): HostAppStopInput {
  if (!isRecord(input)) throw new Error('停止 Host App 需要传入对象参数')
  return { id: parseHostAppId(input.id) }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}
