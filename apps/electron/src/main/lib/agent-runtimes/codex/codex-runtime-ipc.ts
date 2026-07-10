import { ipcMain } from 'electron'
import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import { AGENT_IPC_CHANNELS } from '@proma/shared'
import type {
  AgentRuntimeBinding,
  CodexRuntimeLoginCompletion,
  CodexRuntimeLoginStartResult,
  CodexRuntimeSetupSnapshot,
} from '@proma/shared'
import {
  parseCodexRuntimeApiKeyLoginInput,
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
  loginCodexWithApiKey,
  logoutCodexAccount,
  refreshCodexAccount,
  startCodexChatgptLogin,
  waitForCodexChatgptLogin,
} from '../../agent-service'

type CodexRuntimeIpcMain = Pick<IpcMain, 'handle'>

export interface CodexRuntimeIpcService {
  getSnapshot(): Promise<CodexRuntimeSetupSnapshot>
  install(
    onProgress: Parameters<typeof installCodexRuntime>[0],
  ): Promise<CodexRuntimeSetupSnapshot>
  cancelInstall(): void
  startChatgptLogin(): Promise<CodexRuntimeLoginStartResult>
  waitForChatgptLogin(loginId: string): Promise<CodexRuntimeLoginCompletion>
  cancelChatgptLogin(loginId: string): Promise<void>
  loginWithApiKey(apiKey: string): Promise<CodexRuntimeSetupSnapshot>
  refreshAccount(): Promise<CodexRuntimeSetupSnapshot>
  logoutAccount(): Promise<CodexRuntimeSetupSnapshot>
  bindSession(sessionId: string, profileId: string): Promise<AgentRuntimeBinding>
}

export interface RegisterCodexRuntimeIpcOptions {
  readonly isTrustedSender: (event: IpcMainInvokeEvent) => boolean
  readonly ipc?: CodexRuntimeIpcMain
  readonly service?: CodexRuntimeIpcService
}

const defaultService: CodexRuntimeIpcService = {
  getSnapshot: getCodexRuntimeSetupSnapshot,
  install: installCodexRuntime,
  cancelInstall: cancelCodexRuntimeInstall,
  startChatgptLogin: startCodexChatgptLogin,
  waitForChatgptLogin: waitForCodexChatgptLogin,
  cancelChatgptLogin: cancelCodexChatgptLogin,
  loginWithApiKey: loginCodexWithApiKey,
  refreshAccount: refreshCodexAccount,
  logoutAccount: logoutCodexAccount,
  bindSession: bindInternalCodexRuntimeSession,
}

function assertTrustedSender(
  event: IpcMainInvokeEvent,
  isTrustedSender: RegisterCodexRuntimeIpcOptions['isTrustedSender'],
): void {
  let trusted = false
  try {
    trusted = isTrustedSender(event) === true
  } catch {
    trusted = false
  }
  if (!trusted) throw new Error('Codex Runtime IPC sender is not trusted')
}

/** 注册仅在内部 feature flag 下可执行的 Codex setup IPC。 */
export function registerCodexRuntimeIpc(options: RegisterCodexRuntimeIpcOptions): void {
  if (!options || typeof options !== 'object' || typeof options.isTrustedSender !== 'function') {
    throw new TypeError('Codex Runtime IPC trusted sender predicate is required')
  }
  const runtimeIpc = options.ipc ?? ipcMain
  const service = options.service ?? defaultService

  runtimeIpc.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_SNAPSHOT,
    async (event): Promise<CodexRuntimeSetupSnapshot> => {
      assertTrustedSender(event, options.isTrustedSender)
      return service.getSnapshot()
    },
  )

  runtimeIpc.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_INSTALL,
    async (event): Promise<CodexRuntimeSetupSnapshot> => {
      assertTrustedSender(event, options.isTrustedSender)
      return service.install((progress) => {
        if (event.sender.isDestroyed()) return
        event.sender.send(
          AGENT_IPC_CHANNELS.CODEX_RUNTIME_INSTALL_PROGRESS,
          toRendererInstallProgress(progress),
        )
      })
    },
  )

  runtimeIpc.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_INSTALL_CANCEL,
    async (event): Promise<void> => {
      assertTrustedSender(event, options.isTrustedSender)
      service.cancelInstall()
    },
  )

  runtimeIpc.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_LOGIN_START,
    async (event): Promise<CodexRuntimeLoginStartResult> => {
      assertTrustedSender(event, options.isTrustedSender)
      return service.startChatgptLogin()
    },
  )

  runtimeIpc.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_LOGIN_WAIT,
    async (event, loginId: unknown): Promise<CodexRuntimeLoginCompletion> => {
      assertTrustedSender(event, options.isTrustedSender)
      return service.waitForChatgptLogin(parseCodexRuntimeOpaqueId(loginId, 'loginId'))
    },
  )

  runtimeIpc.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_LOGIN_CANCEL,
    async (event, loginId: unknown): Promise<void> => {
      assertTrustedSender(event, options.isTrustedSender)
      return service.cancelChatgptLogin(parseCodexRuntimeOpaqueId(loginId, 'loginId'))
    },
  )

  runtimeIpc.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_API_KEY_LOGIN,
    async (event, input: unknown): Promise<CodexRuntimeSetupSnapshot> => {
      assertTrustedSender(event, options.isTrustedSender)
      const parsed = parseCodexRuntimeApiKeyLoginInput(input)
      return service.loginWithApiKey(parsed.apiKey)
    },
  )

  runtimeIpc.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_ACCOUNT_REFRESH,
    async (event): Promise<CodexRuntimeSetupSnapshot> => {
      assertTrustedSender(event, options.isTrustedSender)
      return service.refreshAccount()
    },
  )

  runtimeIpc.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_LOGOUT,
    async (event): Promise<CodexRuntimeSetupSnapshot> => {
      assertTrustedSender(event, options.isTrustedSender)
      return service.logoutAccount()
    },
  )

  runtimeIpc.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_BIND_SESSION,
    async (event, input: unknown): Promise<AgentRuntimeBinding> => {
      assertTrustedSender(event, options.isTrustedSender)
      const parsed = parseCodexRuntimeBindSessionInput(input)
      return service.bindSession(parsed.sessionId, parsed.profileId)
    },
  )
}
