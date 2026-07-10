import { describe, expect, test } from 'bun:test'
import {
  AGENT_IPC_CHANNELS,
  type CodexRuntimeApiKeyLoginInput,
  type CodexRuntimeBindSessionInput,
  type CodexRuntimeInstallProgressPayload,
  type CodexRuntimeInstallStage,
  type CodexRuntimeLoginCompletion,
  type CodexRuntimeLoginCompletionStatus,
  type CodexRuntimeLoginStartResult,
  type CodexRuntimeLoginStatus,
  type CodexRuntimeMcpAuthStatus,
  type CodexRuntimeMcpOAuthCompletion,
  type CodexRuntimeMcpOAuthInput,
  type CodexRuntimeMcpOAuthStartResult,
  type CodexRuntimeMcpServerStatus,
  type CodexRuntimeMcpStatusInput,
  type CodexRuntimeSetupSnapshot,
} from './index'

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends
  (<Value>() => Value extends Right ? 1 : 2)
    ? true
    : false

type Assert<Condition extends true> = Condition

type ExpectedSnapshot = Readonly<{
  enabled: boolean
  installed: boolean
  runtimeVersion?: string
  protocolVersion?: string
  rollbackAvailable: boolean
  profileId?: string
  loginStatus: 'unknown' | 'signed-out' | 'signed-in'
  installAvailable: boolean
}>

type ExpectedProgress = Readonly<{
  runtimeId: 'codex'
  stage: CodexRuntimeInstallStage
  downloadedBytes?: number
  totalBytes?: number
  attempt?: number
  attempts?: number
}>

const contractShapeAssertions: [
  Assert<Equal<CodexRuntimeLoginStatus, ExpectedSnapshot['loginStatus']>>,
  Assert<Equal<CodexRuntimeSetupSnapshot, ExpectedSnapshot>>,
  Assert<Equal<CodexRuntimeInstallProgressPayload, ExpectedProgress>>,
  Assert<Equal<
    CodexRuntimeInstallStage,
    | 'downloading'
    | 'verifying'
    | 'extracting'
    | 'validating'
    | 'activating'
    | 'rolling-back'
    | 'complete'
  >>,
  Assert<Equal<
    CodexRuntimeLoginStartResult,
    Readonly<{ loginId: string; profileId: string }>
  >>,
  Assert<Equal<
    CodexRuntimeLoginCompletionStatus,
    'succeeded' | 'canceled' | 'failed'
  >>,
  Assert<Equal<
    CodexRuntimeLoginCompletion,
    Readonly<{ status: CodexRuntimeLoginCompletionStatus }>
  >>,
  Assert<Equal<
    CodexRuntimeBindSessionInput,
    Readonly<{ sessionId: string; profileId: string }>
  >>,
  Assert<Equal<
    CodexRuntimeApiKeyLoginInput,
    Readonly<{ apiKey: string }>
  >>,
  Assert<Equal<
    CodexRuntimeMcpAuthStatus,
    'unsupported' | 'notLoggedIn' | 'bearerToken' | 'oAuth'
  >>,
  Assert<Equal<
    CodexRuntimeMcpServerStatus,
    Readonly<{
      name: string
      connected: boolean
      authStatus: CodexRuntimeMcpAuthStatus
      toolNames: readonly string[]
    }>
  >>,
  Assert<Equal<
    CodexRuntimeMcpStatusInput,
    Readonly<{ sessionId: string }>
  >>,
  Assert<Equal<
    CodexRuntimeMcpOAuthInput,
    Readonly<{ sessionId: string; serverName: string }>
  >>,
  Assert<Equal<
    CodexRuntimeMcpOAuthStartResult,
    Readonly<{ sessionId: string; serverName: string }>
  >>,
  Assert<Equal<
    CodexRuntimeMcpOAuthCompletion,
    Readonly<{ serverName: string; status: 'succeeded' | 'failed' }>
  >>,
] = [
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
]

const expectedChannels = {
  CODEX_RUNTIME_SNAPSHOT: 'agent:codex-runtime:snapshot',
  CODEX_RUNTIME_INSTALL: 'agent:codex-runtime:install',
  CODEX_RUNTIME_INSTALL_PROGRESS: 'agent:codex-runtime:install-progress',
  CODEX_RUNTIME_INSTALL_CANCEL: 'agent:codex-runtime:install-cancel',
  CODEX_RUNTIME_LOGIN_START: 'agent:codex-runtime:login-start',
  CODEX_RUNTIME_LOGIN_WAIT: 'agent:codex-runtime:login-wait',
  CODEX_RUNTIME_LOGIN_CANCEL: 'agent:codex-runtime:login-cancel',
  CODEX_RUNTIME_API_KEY_LOGIN: 'agent:codex-runtime:api-key-login',
  CODEX_RUNTIME_ACCOUNT_REFRESH: 'agent:codex-runtime:account-refresh',
  CODEX_RUNTIME_LOGOUT: 'agent:codex-runtime:logout',
  CODEX_RUNTIME_BIND_SESSION: 'agent:codex-runtime:bind-session',
  CODEX_RUNTIME_MCP_STATUS: 'agent:codex-runtime:mcp-status',
  CODEX_RUNTIME_MCP_OAUTH_START: 'agent:codex-runtime:mcp-oauth-start',
  CODEX_RUNTIME_MCP_OAUTH_WAIT: 'agent:codex-runtime:mcp-oauth-wait',
  CODEX_RUNTIME_MCP_OAUTH_CANCEL: 'agent:codex-runtime:mcp-oauth-cancel',
} as const

describe('Codex runtime setup shared contract', () => {
  test('只暴露 renderer-safe 的精确类型字段', () => {
    expect(contractShapeAssertions.every(Boolean)).toBe(true)
  })

  test('锁定全部 Codex runtime setup IPC channels', () => {
    const actualChannels = Object.fromEntries(
      Object.entries(AGENT_IPC_CHANNELS)
        .filter(([, value]) => value.startsWith('agent:codex-runtime:')),
    )

    expect(actualChannels).toEqual(expectedChannels)
    expect(new Set(Object.values(actualChannels)).size).toBe(15)
  })
})
