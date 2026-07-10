import { ipcMain } from 'electron'
import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import { AGENT_IPC_CHANNELS } from '@proma/shared'
import type {
  AgentRuntimeBinding,
  CodexRuntimeLoginCompletion,
  CodexRuntimeLoginStartResult,
  CodexRuntimeMcpOAuthCompletion,
  CodexRuntimeMcpOAuthStartResult,
  CodexRuntimeMcpServerStatus,
  CodexRuntimeSetupSnapshot,
} from '@proma/shared'
import {
  parseCodexRuntimeApiKeyLoginInput,
  parseCodexRuntimeBindSessionInput,
  parseCodexRuntimeMcpOAuthInput,
  parseCodexRuntimeMcpStatusInput,
  parseCodexRuntimeOpaqueId,
  toRendererInstallProgress,
} from './codex-runtime-ipc-contract'
import {
  bindInternalCodexRuntimeSession,
  cancelCodexRuntimeMcpOAuth,
  cancelCodexChatgptLogin,
  cancelCodexRuntimeInstall,
  getCodexRuntimeSetupSnapshot,
  getCodexRuntimeMcpStatus,
  installCodexRuntime,
  loginCodexWithApiKey,
  logoutCodexAccount,
  refreshCodexAccount,
  startCodexChatgptLogin,
  startCodexRuntimeMcpOAuth,
  waitForCodexRuntimeMcpOAuth,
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
  getMcpStatus(sessionId: string): Promise<readonly CodexRuntimeMcpServerStatus[]>
  startMcpOAuth(
    sessionId: string,
    serverName: string,
  ): Promise<CodexRuntimeMcpOAuthStartResult>
  waitForMcpOAuth(
    sessionId: string,
    serverName: string,
  ): Promise<CodexRuntimeMcpOAuthCompletion>
  cancelMcpOAuth(sessionId: string, serverName: string): void | Promise<void>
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
  getMcpStatus: getCodexRuntimeMcpStatus,
  startMcpOAuth: startCodexRuntimeMcpOAuth,
  waitForMcpOAuth: waitForCodexRuntimeMcpOAuth,
  cancelMcpOAuth: cancelCodexRuntimeMcpOAuth,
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

  runtimeIpc.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_MCP_STATUS,
    async (event, input: unknown): Promise<readonly CodexRuntimeMcpServerStatus[]> => {
      assertTrustedSender(event, options.isTrustedSender)
      const parsed = parseCodexRuntimeMcpStatusInput(input)
      return service.getMcpStatus(parsed.sessionId)
    },
  )

  runtimeIpc.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_MCP_OAUTH_START,
    async (event, input: unknown): Promise<CodexRuntimeMcpOAuthStartResult> => {
      assertTrustedSender(event, options.isTrustedSender)
      const parsed = parseCodexRuntimeMcpOAuthInput(input)
      return service.startMcpOAuth(parsed.sessionId, parsed.serverName)
    },
  )

  runtimeIpc.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_MCP_OAUTH_WAIT,
    async (event, input: unknown): Promise<CodexRuntimeMcpOAuthCompletion> => {
      assertTrustedSender(event, options.isTrustedSender)
      const parsed = parseCodexRuntimeMcpOAuthInput(input)
      return service.waitForMcpOAuth(parsed.sessionId, parsed.serverName)
    },
  )

  runtimeIpc.handle(
    AGENT_IPC_CHANNELS.CODEX_RUNTIME_MCP_OAUTH_CANCEL,
    async (event, input: unknown): Promise<void> => {
      assertTrustedSender(event, options.isTrustedSender)
      const parsed = parseCodexRuntimeMcpOAuthInput(input)
      await service.cancelMcpOAuth(parsed.sessionId, parsed.serverName)
    },
  )
}
