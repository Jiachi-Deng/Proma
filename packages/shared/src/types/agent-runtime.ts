import type { AgentQueueMessageInput, AgentSendInput } from './agent'

/** Phase 0 锁定的 Agent runtime 标识。 */
export type AgentRuntimeKind = 'claude-sdk' | 'codex-app-server'

/** Proma 会话与具体 Agent runtime 会话的持久化绑定。 */
export interface AgentRuntimeBinding {
  schemaVersion: 1
  kind: AgentRuntimeKind
  profileId: string
  adapterVersion: string
  capabilitySetVersion: number
  boundAt: number
  /** Runtime 自己的会话标识，例如线程 ID；未建立 provider 会话时可省略。 */
  providerSessionId?: string
  binaryVersion?: string
  protocolVersion?: string
}

/**
 * Provider-neutral runtime 事件信封。
 *
 * Provider 原始或未知事件应保留在 payload 中，不应向公共字段加入 provider 专有属性。
 */
export interface AgentRuntimeEvent<TPayload = unknown> {
  schemaVersion: 1
  eventId: string
  runId: string
  /** 同一 run 内单调递增的事件序号。 */
  sequence: number
  runtime: AgentRuntimeKind
  /** Proma 会话 ID。 */
  sessionId: string
  /** Runtime 自己的会话标识，用于 thread/session 关联。 */
  providerSessionId?: string
  /** Runtime turn 标识。 */
  turnId?: string
  /** Runtime item/tool/message 标识。 */
  itemId?: string
  type: string
  timestamp: number
  payload?: TPayload
}

/** Runtime 能力开关；不支持的能力必须在 UI 下层拒绝。 */
export interface AgentRuntimeCapabilities {
  textStreaming: boolean
  reasoning: boolean
  usage: boolean
  history: boolean
  interrupt: boolean
  queue: boolean
  commandExecution: boolean
  fileChanges: boolean
  webSearch: boolean
  approvals: boolean
  requestUserInput: boolean
  mcp: boolean
  fork: boolean
  fileRewind: boolean
  automation: boolean
  headless: boolean
  delegation: boolean
  backgroundTasks: boolean
}

/** Runtime 事件接收器；异步返回时 controller 必须等待交付完成。 */
export type AgentRuntimeEventSink = (event: AgentRuntimeEvent) => void | Promise<void>

/** 一次 runtime run 的终态结果。流式内容通过 AgentRuntimeEventSink 交付。 */
export interface AgentRunResult {
  runId: string
  sessionId: string
  runtimeBinding: AgentRuntimeBinding
  status: 'completed' | 'stopped' | 'failed'
  /** status 为 failed 时的 provider-neutral 错误摘要。 */
  error?: string
}

/** Agent runtime 的最小生命周期边界。 */
export interface AgentRuntimeController {
  readonly kind: AgentRuntimeKind

  capabilities(binding: AgentRuntimeBinding): AgentRuntimeCapabilities
  run(input: AgentSendInput, eventSink: AgentRuntimeEventSink): Promise<AgentRunResult>
  stop(sessionId: string): Promise<void>
  /** 仅 capabilities.queue 为 true 的 runtime 需要实现。 */
  queue?(input: AgentQueueMessageInput): Promise<string>
  isActive(sessionId: string): boolean
  dispose(): Promise<void>
}

/** 校验从持久化数据中读取的 runtime binding。 */
export function isAgentRuntimeBinding(value: unknown): value is AgentRuntimeBinding {
  if (typeof value !== 'object' || value === null) return false

  const binding = value as Record<string, unknown>
  const isNonEmptyString = (field: unknown): field is string => (
    typeof field === 'string' && field.trim().length > 0
  )
  const isOptionalString = (field: unknown): boolean => (
    field === undefined || isNonEmptyString(field)
  )

  return binding.schemaVersion === 1
    && (binding.kind === 'claude-sdk' || binding.kind === 'codex-app-server')
    && isNonEmptyString(binding.profileId)
    && isNonEmptyString(binding.adapterVersion)
    && typeof binding.capabilitySetVersion === 'number'
    && Number.isInteger(binding.capabilitySetVersion)
    && binding.capabilitySetVersion > 0
    && typeof binding.boundAt === 'number'
    && Number.isFinite(binding.boundAt)
    && isOptionalString(binding.providerSessionId)
    && isOptionalString(binding.binaryVersion)
    && isOptionalString(binding.protocolVersion)
}

/** Legacy 会话在首次发送前使用的默认 Claude binding。 */
export function createDefaultClaudeRuntimeBinding(
  overrides: Partial<Omit<AgentRuntimeBinding, 'schemaVersion' | 'kind'>> = {},
): AgentRuntimeBinding {
  const {
    profileId = 'default',
    adapterVersion = '1',
    capabilitySetVersion = 1,
    boundAt = Date.now(),
    ...optionalMetadata
  } = overrides

  return {
    schemaVersion: 1,
    kind: 'claude-sdk',
    profileId,
    adapterVersion,
    capabilitySetVersion,
    boundAt,
    ...optionalMetadata,
  }
}
