import { describe, expect, mock, test } from 'bun:test'
import { AGENT_IPC_CHANNELS } from '@proma/shared'
import type { IpcMainInvokeEvent } from 'electron'
import type { CodexRuntimeIpcService } from './codex-runtime-ipc'

mock.module('electron', () => ({
  ipcMain: { handle: () => undefined },
}))
mock.module('../../agent-service', () => ({
  bindInternalCodexRuntimeSession: async () => { throw new Error('unexpected default service') },
  cancelCodexChatgptLogin: async () => { throw new Error('unexpected default service') },
  cancelCodexRuntimeMcpOAuth: async () => { throw new Error('unexpected default service') },
  cancelCodexRuntimeInstall: () => { throw new Error('unexpected default service') },
  getCodexRuntimeSetupSnapshot: async () => { throw new Error('unexpected default service') },
  getCodexRuntimeMcpStatus: async () => { throw new Error('unexpected default service') },
  installCodexRuntime: async () => { throw new Error('unexpected default service') },
  loginCodexWithApiKey: async () => { throw new Error('unexpected default service') },
  logoutCodexAccount: async () => { throw new Error('unexpected default service') },
  refreshCodexAccount: async () => { throw new Error('unexpected default service') },
  startCodexChatgptLogin: async () => { throw new Error('unexpected default service') },
  startCodexRuntimeMcpOAuth: async () => { throw new Error('unexpected default service') },
  waitForCodexRuntimeMcpOAuth: async () => { throw new Error('unexpected default service') },
  waitForCodexChatgptLogin: async () => { throw new Error('unexpected default service') },
}))

const { registerCodexRuntimeIpc } = await import('./codex-runtime-ipc')

const SETUP_CHANNELS = [
  AGENT_IPC_CHANNELS.CODEX_RUNTIME_SNAPSHOT,
  AGENT_IPC_CHANNELS.CODEX_RUNTIME_INSTALL,
  AGENT_IPC_CHANNELS.CODEX_RUNTIME_INSTALL_CANCEL,
  AGENT_IPC_CHANNELS.CODEX_RUNTIME_LOGIN_START,
  AGENT_IPC_CHANNELS.CODEX_RUNTIME_LOGIN_WAIT,
  AGENT_IPC_CHANNELS.CODEX_RUNTIME_LOGIN_CANCEL,
  AGENT_IPC_CHANNELS.CODEX_RUNTIME_API_KEY_LOGIN,
  AGENT_IPC_CHANNELS.CODEX_RUNTIME_ACCOUNT_REFRESH,
  AGENT_IPC_CHANNELS.CODEX_RUNTIME_LOGOUT,
  AGENT_IPC_CHANNELS.CODEX_RUNTIME_BIND_SESSION,
  AGENT_IPC_CHANNELS.CODEX_RUNTIME_MCP_STATUS,
  AGENT_IPC_CHANNELS.CODEX_RUNTIME_MCP_OAUTH_START,
  AGENT_IPC_CHANNELS.CODEX_RUNTIME_MCP_OAUTH_WAIT,
  AGENT_IPC_CHANNELS.CODEX_RUNTIME_MCP_OAUTH_CANCEL,
] as const

describe('Codex Runtime trusted setup IPC', () => {
  test('rejects every untrusted sender before parsing input or touching setup state', async () => {
    const harness = createHarness(() => false)

    for (const channel of SETUP_CHANNELS) {
      await expect(harness.invoke(channel, {
        credentialProfile: 'must-not-be-parsed',
      })).rejects.toThrow('sender is not trusted')
    }

    expect(harness.calls).toEqual([])
  })

  test('fails closed when the trusted sender predicate throws', async () => {
    const harness = createHarness(() => {
      throw new Error('host window race')
    })

    await expect(harness.invoke(AGENT_IPC_CHANNELS.CODEX_RUNTIME_SNAPSHOT))
      .rejects.toThrow('sender is not trusted')
    expect(harness.calls).toEqual([])
  })

  test('routes trusted calls and keeps install source details out of renderer progress', async () => {
    const harness = createHarness(() => true)

    await harness.invoke(AGENT_IPC_CHANNELS.CODEX_RUNTIME_SNAPSHOT)
    await harness.invoke(AGENT_IPC_CHANNELS.CODEX_RUNTIME_INSTALL)
    await harness.invoke(AGENT_IPC_CHANNELS.CODEX_RUNTIME_INSTALL_CANCEL)
    await harness.invoke(AGENT_IPC_CHANNELS.CODEX_RUNTIME_LOGIN_START)
    await harness.invoke(AGENT_IPC_CHANNELS.CODEX_RUNTIME_LOGIN_WAIT, 'login-1')
    await harness.invoke(AGENT_IPC_CHANNELS.CODEX_RUNTIME_LOGIN_CANCEL, 'login-1')
    await harness.invoke(AGENT_IPC_CHANNELS.CODEX_RUNTIME_API_KEY_LOGIN, {
      apiKey: 'sk-test-only-secret',
    })
    await harness.invoke(AGENT_IPC_CHANNELS.CODEX_RUNTIME_ACCOUNT_REFRESH)
    await harness.invoke(AGENT_IPC_CHANNELS.CODEX_RUNTIME_LOGOUT)
    await harness.invoke(AGENT_IPC_CHANNELS.CODEX_RUNTIME_BIND_SESSION, {
      sessionId: 'session-1',
      profileId: 'profile-1',
    })
    await harness.invoke(AGENT_IPC_CHANNELS.CODEX_RUNTIME_MCP_STATUS, {
      sessionId: 'session-1',
    })
    const oauthStart = await harness.invoke(
      AGENT_IPC_CHANNELS.CODEX_RUNTIME_MCP_OAUTH_START,
      { sessionId: 'session-1', serverName: 'github_tools' },
    )
    await harness.invoke(AGENT_IPC_CHANNELS.CODEX_RUNTIME_MCP_OAUTH_WAIT, {
      sessionId: 'session-1',
      serverName: 'github_tools',
    })
    await harness.invoke(AGENT_IPC_CHANNELS.CODEX_RUNTIME_MCP_OAUTH_CANCEL, {
      sessionId: 'session-1',
      serverName: 'github_tools',
    })

    expect(harness.calls).toEqual([
      'snapshot',
      'install',
      'cancel-install',
      'login-start',
      'login-wait:login-1',
      'login-cancel:login-1',
      'api-key-login',
      'account-refresh',
      'logout',
      'bind:session-1:profile-1',
      'mcp-status:session-1',
      'mcp-oauth-start:session-1:github_tools',
      'mcp-oauth-wait:session-1:github_tools',
      'mcp-oauth-cancel:session-1:github_tools',
    ])
    expect(oauthStart).toEqual({
      sessionId: 'session-1',
      serverName: 'github_tools',
    })
    expect(oauthStart).not.toHaveProperty('authorizationUrl')
    expect(harness.sent).toEqual([{
      channel: AGENT_IPC_CHANNELS.CODEX_RUNTIME_INSTALL_PROGRESS,
      payload: {
        runtimeId: 'codex',
        stage: 'downloading',
        downloadedBytes: 1,
        totalBytes: 2,
      },
    }])
  })

  test('validates API Key input only after sender trust and never retains the secret', async () => {
    const harness = createHarness(() => true)

    await expect(harness.invoke(
      AGENT_IPC_CHANNELS.CODEX_RUNTIME_API_KEY_LOGIN,
      { apiKey: 'contains whitespace' },
    )).rejects.toThrow('API Key 无效')
    expect(harness.calls).toEqual([])

    await harness.invoke(AGENT_IPC_CHANNELS.CODEX_RUNTIME_API_KEY_LOGIN, {
      apiKey: 'sk-ephemeral-secret',
    })
    expect(harness.calls).toEqual(['api-key-login'])
    expect(JSON.stringify({ calls: harness.calls, sent: harness.sent }))
      .not.toContain('ephemeral-secret')
  })

  test('validates MCP inputs before service access', async () => {
    const harness = createHarness(() => true)

    await expect(harness.invoke(
      AGENT_IPC_CHANNELS.CODEX_RUNTIME_MCP_STATUS,
      { sessionId: 'session-1', extra: true },
    )).rejects.toThrow('字段无效')
    await expect(harness.invoke(
      AGENT_IPC_CHANNELS.CODEX_RUNTIME_MCP_OAUTH_START,
      { sessionId: 'session-1', serverName: 'invalid server' },
    )).rejects.toThrow('serverName 无效')
    expect(harness.calls).toEqual([])
  })

  test('requires an explicit trusted sender predicate', () => {
    expect(() => registerCodexRuntimeIpc({} as never)).toThrow(
      'trusted sender predicate is required',
    )
  })
})

function createHarness(isTrustedSender: (event: IpcMainInvokeEvent) => boolean): {
  calls: string[]
  sent: Array<{ channel: string; payload: unknown }>
  invoke(channel: string, input?: unknown): Promise<unknown>
} {
  type Handler = (event: IpcMainInvokeEvent, input?: unknown) => unknown
  const handlers = new Map<string, Handler>()
  const calls: string[] = []
  const sent: Array<{ channel: string; payload: unknown }> = []
  const event = {
    sender: {
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => sent.push({ channel, payload }),
    },
  } as unknown as IpcMainInvokeEvent
  const snapshot = {
    enabled: true,
    installed: true,
    rollbackAvailable: false,
    profileId: 'profile-1',
    loginStatus: 'signed-in' as const,
    installAvailable: true,
  }
  const service: CodexRuntimeIpcService = {
    async getSnapshot() {
      calls.push('snapshot')
      return snapshot
    },
    async install(onProgress) {
      calls.push('install')
      onProgress?.({
        runtimeId: 'codex',
        stage: 'downloading',
        downloadedBytes: 1,
        totalBytes: 2,
        sourceUrl: 'https://private.example.test/runtime',
      })
      return snapshot
    },
    cancelInstall() {
      calls.push('cancel-install')
    },
    async startChatgptLogin() {
      calls.push('login-start')
      return { loginId: 'login-1', profileId: 'profile-1' }
    },
    async waitForChatgptLogin(loginId) {
      calls.push(`login-wait:${loginId}`)
      return { status: 'succeeded' }
    },
    async cancelChatgptLogin(loginId) {
      calls.push(`login-cancel:${loginId}`)
    },
    async loginWithApiKey() {
      calls.push('api-key-login')
      return snapshot
    },
    async refreshAccount() {
      calls.push('account-refresh')
      return snapshot
    },
    async logoutAccount() {
      calls.push('logout')
      return snapshot
    },
    async bindSession(sessionId, profileId) {
      calls.push(`bind:${sessionId}:${profileId}`)
      return {
        schemaVersion: 1,
        kind: 'codex-app-server',
        profileId,
        adapterVersion: '1',
        capabilitySetVersion: 'codex-read-only-v1',
        boundAt: 1,
      }
    },
    async getMcpStatus(sessionId) {
      calls.push(`mcp-status:${sessionId}`)
      return [{
        name: 'github_tools',
        connected: true,
        authStatus: 'oAuth',
        toolNames: ['search'],
      }]
    },
    async startMcpOAuth(sessionId, serverName) {
      calls.push(`mcp-oauth-start:${sessionId}:${serverName}`)
      return { sessionId, serverName }
    },
    async waitForMcpOAuth(sessionId, serverName) {
      calls.push(`mcp-oauth-wait:${sessionId}:${serverName}`)
      return { serverName, status: 'succeeded' }
    },
    cancelMcpOAuth(sessionId, serverName) {
      calls.push(`mcp-oauth-cancel:${sessionId}:${serverName}`)
    },
  }

  registerCodexRuntimeIpc({
    isTrustedSender,
    ipc: {
      handle(channel, handler) {
        handlers.set(channel, handler as Handler)
      },
    },
    service,
  })

  return {
    calls,
    sent,
    async invoke(channel, input) {
      const handler = handlers.get(channel)
      if (!handler) throw new Error(`missing handler: ${channel}`)
      return handler(event, input)
    },
  }
}
