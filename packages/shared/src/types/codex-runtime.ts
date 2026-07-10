/** Codex runtime 登录状态，可安全暴露给 renderer。 */
export type CodexRuntimeLoginStatus = 'unknown' | 'signed-out' | 'signed-in'

/** Codex hidden setup 的 renderer-safe 状态快照。 */
export interface CodexRuntimeSetupSnapshot {
  readonly enabled: boolean
  readonly installed: boolean
  readonly runtimeVersion?: string
  readonly protocolVersion?: string
  readonly rollbackAvailable: boolean
  readonly profileId?: string
  readonly loginStatus: CodexRuntimeLoginStatus
  readonly installAvailable: boolean
}

/** Codex runtime 安装阶段。 */
export type CodexRuntimeInstallStage =
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'validating'
  | 'activating'
  | 'rolling-back'
  | 'complete'

/** Codex runtime 安装进度，不暴露下载来源、文件路径或凭据。 */
export interface CodexRuntimeInstallProgressPayload {
  readonly runtimeId: 'codex'
  readonly stage: CodexRuntimeInstallStage
  readonly downloadedBytes?: number
  readonly totalBytes?: number
  readonly attempt?: number
  readonly attempts?: number
}

/** 启动 Codex 登录后的 renderer-safe 结果，不暴露 auth URL。 */
export interface CodexRuntimeLoginStartResult {
  readonly loginId: string
  readonly profileId: string
}

/** Codex 登录等待的终态。 */
export type CodexRuntimeLoginCompletionStatus =
  | 'succeeded'
  | 'canceled'
  | 'failed'

/** Codex 登录等待完成结果。 */
export interface CodexRuntimeLoginCompletion {
  readonly status: CodexRuntimeLoginCompletionStatus
}

/** 仅用于可信 setup IPC 的瞬时 API Key 输入；不得持久化或回显。 */
export interface CodexRuntimeApiKeyLoginInput {
  readonly apiKey: string
}

/** 将 Proma 会话绑定到 Codex profile 的 renderer 输入。 */
export interface CodexRuntimeBindSessionInput {
  readonly sessionId: string
  readonly profileId: string
}

/** Codex MCP server 可安全暴露给 renderer 的认证状态。 */
export type CodexRuntimeMcpAuthStatus =
  | 'unsupported'
  | 'notLoggedIn'
  | 'bearerToken'
  | 'oAuth'

/** Codex MCP server 的 renderer-safe 状态。 */
export interface CodexRuntimeMcpServerStatus {
  readonly name: string
  readonly connected: boolean
  readonly authStatus: CodexRuntimeMcpAuthStatus
  readonly toolNames: readonly string[]
}

/** 查询绑定会话 MCP 状态的 renderer 输入。 */
export interface CodexRuntimeMcpStatusInput {
  readonly sessionId: string
}

/** 控制绑定会话 MCP OAuth 的 renderer 输入。 */
export interface CodexRuntimeMcpOAuthInput {
  readonly sessionId: string
  readonly serverName: string
}

/** MCP OAuth 启动结果；authorization URL 仅由可信主进程处理。 */
export interface CodexRuntimeMcpOAuthStartResult {
  readonly sessionId: string
  readonly serverName: string
}

/** MCP OAuth 等待完成结果。 */
export interface CodexRuntimeMcpOAuthCompletion {
  readonly serverName: string
  readonly status: 'succeeded' | 'failed'
}
