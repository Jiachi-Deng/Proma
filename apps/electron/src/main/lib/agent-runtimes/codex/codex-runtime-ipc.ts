import { ipcMain } from 'electron'
import { AGENT_IPC_CHANNELS } from '@proma/shared'
import type {
  AgentRuntimeBinding,
  CodexRuntimeLoginCompletion,
  CodexRuntimeLoginStartResult,
  CodexRuntimeSetupSnapshot,
} from '@proma/shared'
import {
  parseCodexRuntimeBindSessionInput,
  parseCodexRuntimeOpaqueId,
  toRendererInstallProgress,
} from './codex-runtime-ipc-contract'
import {
  bindInternalCodexRuntimeSession,
  cancelCodexChatgptLogin,
  cancelCodexRuntimeInstall,
  getCodexRuntimeSetupSnapshot,
  installCodexRuntime,
  logoutCodexAccount,
  refreshCodexAccount,
  startCodexChatgptLogin,
  waitForCodexChatgptLogin,
} from '../../agent-service'

/** 注册仅在内部 feature flag 下可执行的 Codex setup IPC。 */
export function registerCodexRuntimeIpc(): void {
  ipcMain.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_SNAPSHOT,
    async (): Promise<CodexRuntimeSetupSnapshot> => getCodexRuntimeSetupSnapshot(),
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_INSTALL,
    async (event): Promise<CodexRuntimeSetupSnapshot> => installCodexRuntime((progress) => {
      if (event.sender.isDestroyed()) return
      event.sender.send(
        AGENT_IPC_CHANNELS.CODEX_RUNTIME_INSTALL_PROGRESS,
        toRendererInstallProgress(progress),
      )
    }),
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_INSTALL_CANCEL,
    async (): Promise<void> => cancelCodexRuntimeInstall(),
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_LOGIN_START,
    async (): Promise<CodexRuntimeLoginStartResult> => startCodexChatgptLogin(),
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_LOGIN_WAIT,
    async (_, loginId: unknown): Promise<CodexRuntimeLoginCompletion> => (
      waitForCodexChatgptLogin(parseCodexRuntimeOpaqueId(loginId, 'loginId'))
    ),
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_LOGIN_CANCEL,
    async (_, loginId: unknown): Promise<void> => (
      cancelCodexChatgptLogin(parseCodexRuntimeOpaqueId(loginId, 'loginId'))
    ),
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_ACCOUNT_REFRESH,
    async (): Promise<CodexRuntimeSetupSnapshot> => refreshCodexAccount(),
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_LOGOUT,
    async (): Promise<CodexRuntimeSetupSnapshot> => logoutCodexAccount(),
  )

  ipcMain.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_BIND_SESSION,
    async (_, input: unknown): Promise<AgentRuntimeBinding> => {
      const parsed = parseCodexRuntimeBindSessionInput(input)
      return bindInternalCodexRuntimeSession(parsed.sessionId, parsed.profileId)
    },
  )
}
