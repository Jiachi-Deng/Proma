import { createHash } from 'node:crypto'
import type { AgentRuntimeEvent, SDKMessage } from '@proma/shared'

export const CODEX_COMPAT_PROJECTION_VERSION = 3 as const

export type CodexCompatProjectionDurability = 'transient' | 'persistent'

export interface CodexCompatProjection {
  projectionVersion: typeof CODEX_COMPAT_PROJECTION_VERSION
  durability: CodexCompatProjectionDurability
  message: SDKMessage
}

interface ProviderPayload {
  method: string
  params: Readonly<Record<string, unknown>>
}

interface BufferedText {
  sequence: number
  text: string
}

type ToolItemType = 'commandExecution' | 'webSearch' | 'fileChange' | 'mcpToolCall'

type SafeJsonValue =
  | null
  | boolean
  | number
  | string
  | SafeJsonValue[]
  | { [key: string]: SafeJsonValue }

interface BufferedChanges {
  sequence: number
  changes: SafeFileChange[]
}

interface SafeFileChange {
  path: string
  kind:
    | { type: 'add' | 'delete' }
    | { type: 'update'; move_path: string | null }
  diff: string
}

interface StartedTool {
  type: ToolItemType
  name: string
}

interface ToolStartProjection {
  type: ToolItemType
  name: string
  input: Record<string, unknown>
}

interface ToolCompletionProjection {
  content: string
  isError: boolean
  structured: Record<string, unknown>
}

interface TokenUsageBreakdown {
  totalTokens: number
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  reasoningOutputTokens: number
}

interface TokenUsageSnapshot {
  total: TokenUsageBreakdown
  last: TokenUsageBreakdown
  modelContextWindow: number | null
}

interface StoredUsage {
  sequence: number
  snapshot: TokenUsageSnapshot
}

interface CorrelatedIds {
  threadId: string
  turnId: string
  itemId?: string
}

type SDKUsage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}

const METHOD_BY_EVENT_TYPE: Readonly<Record<string, string>> = {
  'user.message': 'proma/userMessage',
  'message.delta': 'item/agentMessage/delta',
  'reasoning.delta': 'item/reasoning/textDelta',
  'reasoning.summary.delta': 'item/reasoning/summaryTextDelta',
  'item.started': 'item/started',
  'item.completed': 'item/completed',
  'command.output.delta': 'item/commandExecution/outputDelta',
  'file_change.patch.updated': 'item/fileChange/patchUpdated',
  'tool.progress': 'item/mcpToolCall/progress',
  'turn.diff.updated': 'turn/diff/updated',
  'usage.updated': 'thread/tokenUsage/updated',
  'turn.completed': 'turn/completed',
}

const hasOwn = (value: object, key: PropertyKey): boolean =>
  Object.prototype.hasOwnProperty.call(value, key)

const asRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Readonly<Record<string, unknown>>
}

const asId = (value: unknown): string | undefined => {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > 256
    || value !== value.trim()
    || /[\u0000-\u001f\u007f]/.test(value)
  ) return undefined
  return value
}

const asNonNegativeInteger = (value: unknown): number | undefined => {
  if (!Number.isSafeInteger(value) || (value as number) < 0) return undefined
  return value as number
}

const asSafeIntegerOrNull = (value: unknown): number | null | undefined => {
  if (value === null) return null
  return Number.isSafeInteger(value) ? value as number : undefined
}

const asStringOrNull = (value: unknown): string | null | undefined => {
  if (value === null) return null
  return typeof value === 'string' ? value : undefined
}

const asNonEmptyText = (value: unknown, maxLength = 1_000_000): string | undefined => {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > maxLength
    || value.trim().length === 0
    || value.includes('\u0000')
  ) return undefined
  return value
}

function safeJsonValue(
  value: unknown,
  seen = new Set<object>(),
  budget = { remaining: 10_000 },
): SafeJsonValue | undefined {
  if (--budget.remaining < 0) return undefined
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'object') return undefined
  if (seen.has(value)) return undefined

  seen.add(value)
  try {
    if (Array.isArray(value)) {
      const result: SafeJsonValue[] = []
      for (const entry of value) {
        const cloned = safeJsonValue(entry, seen, budget)
        if (cloned === undefined) return undefined
        result.push(cloned)
      }
      return result
    }

    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return undefined

    const result: { [key: string]: SafeJsonValue } = {}
    for (const key of Object.keys(value as object).sort()) {
      const cloned = safeJsonValue((value as Record<string, unknown>)[key], seen, budget)
      if (cloned === undefined) return undefined
      Object.defineProperty(result, key, {
        value: cloned,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    return result
  } finally {
    seen.delete(value)
  }
}

function safeJsonRecord(value: unknown): Record<string, unknown> | undefined {
  const cloned = safeJsonValue(value)
  return cloned && typeof cloned === 'object' && !Array.isArray(cloned)
    ? cloned as Record<string, unknown>
    : undefined
}

function stableJson(value: Record<string, unknown>): string {
  return JSON.stringify(value)
}

function safeFileChanges(value: unknown): SafeFileChange[] | undefined {
  if (!Array.isArray(value)) return undefined

  const changes: SafeFileChange[] = []
  for (const rawChange of value) {
    const change = asRecord(rawChange)
    const kind = change && asRecord(change.kind)
    const path = change && asNonEmptyText(change.path, 4_096)
    const diff = change?.diff
    const type = kind?.type
    if (!change || !kind || !path || typeof diff !== 'string') return undefined

    if (type === 'add' || type === 'delete') {
      changes.push({ path, kind: { type }, diff })
      continue
    }
    if (type !== 'update') return undefined

    const movePath = asStringOrNull(kind.move_path)
    if (movePath === undefined || (movePath !== null && !asNonEmptyText(movePath, 4_096))) {
      return undefined
    }
    changes.push({ path, kind: { type, move_path: movePath }, diff })
  }
  return changes
}

function safeWebSearchAction(value: unknown): SafeJsonValue | undefined {
  if (value === null) return null
  const action = asRecord(value)
  if (
    !action
    || (action.type !== 'search'
      && action.type !== 'openPage'
      && action.type !== 'findInPage'
      && action.type !== 'other')
  ) return undefined
  return safeJsonValue(action)
}

function safeMcpComponent(value: string): string {
  const maxLength = 28
  const slug = value
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
  if (slug === value && slug.length <= maxLength) return slug

  const suffix = createHash('sha256').update(value).digest('hex').slice(0, 8)
  const prefix = (slug || 'unnamed').slice(0, maxLength - suffix.length - 1)
  return `${prefix}_${suffix}`
}

function safeMcpToolName(server: string, tool: string): string {
  return `mcp__${safeMcpComponent(server)}__${safeMcpComponent(tool)}`
}

function providerPayload(value: unknown): ProviderPayload | undefined {
  const payload = asRecord(value)
  if (!payload || !hasOwn(payload, 'params')) return undefined

  const method = asId(payload.method)
  const params = asRecord(payload.params)
  if (!method || !params) return undefined
  return { method, params }
}

function usageBreakdown(value: unknown): TokenUsageBreakdown | undefined {
  const record = asRecord(value)
  if (!record) return undefined

  const totalTokens = asNonNegativeInteger(record.totalTokens)
  const inputTokens = asNonNegativeInteger(record.inputTokens)
  const cachedInputTokens = asNonNegativeInteger(record.cachedInputTokens)
  const outputTokens = asNonNegativeInteger(record.outputTokens)
  const reasoningOutputTokens = asNonNegativeInteger(record.reasoningOutputTokens)
  if (
    totalTokens === undefined
    || inputTokens === undefined
    || cachedInputTokens === undefined
    || outputTokens === undefined
    || reasoningOutputTokens === undefined
    || cachedInputTokens > inputTokens
  ) {
    return undefined
  }

  return {
    totalTokens,
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
  }
}

function usageSnapshot(value: unknown): TokenUsageSnapshot | undefined {
  const record = asRecord(value)
  if (!record) return undefined

  const total = usageBreakdown(record.total)
  const last = usageBreakdown(record.last)
  const modelContextWindow = record.modelContextWindow === null
    ? null
    : asNonNegativeInteger(record.modelContextWindow)
  if (!total || !last || modelContextWindow === undefined) return undefined

  return { total, last, modelContextWindow }
}

function cloneUsageSnapshot(snapshot: TokenUsageSnapshot): TokenUsageSnapshot {
  return {
    total: { ...snapshot.total },
    last: { ...snapshot.last },
    modelContextWindow: snapshot.modelContextWindow,
  }
}

function sdkUsage(usage: TokenUsageBreakdown): SDKUsage {
  return {
    // Codex cached input is a subset of inputTokens. Proma's SDK shape counts
    // cached input separately, so subtract it to avoid double counting.
    input_tokens: usage.inputTokens - usage.cachedInputTokens,
    output_tokens: usage.outputTokens,
    cache_read_input_tokens: usage.cachedInputTokens,
    cache_creation_input_tokens: 0,
  }
}

function joinedProviderText(value: unknown): string | undefined {
  if (!Array.isArray(value) || value.some(part => typeof part !== 'string')) return undefined
  const joined = (value as string[]).join('\n\n')
  return joined.length > 0 ? joined : undefined
}

function stableUuid(parts: readonly string[]): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(['codex-compat', CODEX_COMPAT_PROJECTION_VERSION, ...parts]))
    .digest('hex')
  const variant = ((Number.parseInt(digest[16]!, 16) & 0x3) | 0x8).toString(16)

  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    `5${digest.slice(13, 16)}`,
    `${variant}${digest.slice(17, 20)}`,
    digest.slice(20, 32),
  ].join('-')
}

function projection(
  durability: CodexCompatProjectionDurability,
  message: SDKMessage,
): CodexCompatProjection[] {
  return [{
    projectionVersion: CODEX_COMPAT_PROJECTION_VERSION,
    durability,
    message,
  }]
}

/** Stateful compatibility boundary from canonical Codex runtime events to SDKMessage. */
export class CodexCompatProjector {
  private readonly textByItem = new Map<string, BufferedText>()
  private readonly reasoningByItem = new Map<string, BufferedText>()
  private readonly reasoningSummaryByItem = new Map<string, BufferedText>()
  private readonly commandOutputByItem = new Map<string, BufferedText>()
  private readonly fileChangesByItem = new Map<string, BufferedChanges>()
  private readonly toolProgressByItem = new Map<string, BufferedText>()
  private readonly turnDiffByTurn = new Map<string, BufferedText>()
  private readonly startedTools = new Map<string, StartedTool>()
  private readonly lastItemSequence = new Map<string, number>()
  private readonly completedItems = new Set<string>()
  private readonly usageByTurn = new Map<string, StoredUsage>()
  private readonly completedTurns = new Set<string>()
  private readonly projectedUserRuns = new Set<string>()

  project(event: AgentRuntimeEvent): CodexCompatProjection[] {
    if (event?.runtime !== 'codex-app-server') {
      const runtime = event && typeof event === 'object'
        ? (event as { runtime?: unknown }).runtime
        : undefined
      throw new TypeError(
        `CodexCompatProjector only accepts runtime=codex-app-server; received ${String(runtime)}`,
      )
    }

    try {
      return this.projectCodexEvent(event)
    } catch {
      // Provider payloads are persisted data. A malformed object must not take
      // down replay or partially mutate the projector's state.
      return []
    }
  }

  reset(): void {
    this.textByItem.clear()
    this.reasoningByItem.clear()
    this.reasoningSummaryByItem.clear()
    this.commandOutputByItem.clear()
    this.fileChangesByItem.clear()
    this.toolProgressByItem.clear()
    this.turnDiffByTurn.clear()
    this.startedTools.clear()
    this.lastItemSequence.clear()
    this.completedItems.clear()
    this.usageByTurn.clear()
    this.completedTurns.clear()
    this.projectedUserRuns.clear()
  }

  hasState(): boolean {
    return this.textByItem.size > 0
      || this.reasoningByItem.size > 0
      || this.reasoningSummaryByItem.size > 0
      || this.commandOutputByItem.size > 0
      || this.fileChangesByItem.size > 0
      || this.toolProgressByItem.size > 0
      || this.turnDiffByTurn.size > 0
      || this.startedTools.size > 0
      || this.lastItemSequence.size > 0
      || this.completedItems.size > 0
      || this.usageByTurn.size > 0
      || this.completedTurns.size > 0
      || this.projectedUserRuns.size > 0
  }

  private projectCodexEvent(event: AgentRuntimeEvent): CodexCompatProjection[] {
    if (event.type === 'provider.unknown') return []

    const expectedMethod = METHOD_BY_EVENT_TYPE[event.type]
    const payload = providerPayload(event.payload)
    if (
      !expectedMethod
      || !payload
      || payload.method !== expectedMethod
      || !asId(event.sessionId)
      || !asId(event.runId)
      || !Number.isSafeInteger(event.sequence)
      || event.sequence < 1
      || typeof event.timestamp !== 'number'
      || !Number.isFinite(event.timestamp)
    ) {
      return []
    }

    switch (event.type) {
      case 'user.message':
        return this.projectUserMessage(event, payload.params)
      case 'message.delta':
        return this.projectTextDelta(event, payload.params)
      case 'reasoning.delta':
        return this.projectReasoningDelta(event, payload.params, false)
      case 'reasoning.summary.delta':
        return this.projectReasoningDelta(event, payload.params, true)
      case 'item.started':
        return this.projectStartedItem(event, payload.params)
      case 'item.completed':
        return this.projectCompletedItem(event, payload.params)
      case 'command.output.delta':
        return this.bufferCommandOutput(event, payload.params)
      case 'file_change.patch.updated':
        return this.bufferFileChanges(event, payload.params)
      case 'tool.progress':
        return this.bufferToolProgress(event, payload.params)
      case 'turn.diff.updated':
        return this.bufferTurnDiff(event, payload.params)
      case 'usage.updated':
        return this.projectUsage(event, payload.params)
      case 'turn.completed':
        return this.projectCompletedTurn(event, payload.params)
      default:
        return []
    }
  }

  private projectUserMessage(
    event: AgentRuntimeEvent,
    params: Readonly<Record<string, unknown>>,
  ): CodexCompatProjection[] {
    const threadId = asId(params.threadId)
    const text = params.text
    if (
      !threadId
      || typeof text !== 'string'
      || text.length === 0
      || (event.providerSessionId !== undefined && event.providerSessionId !== threadId)
      || this.projectedUserRuns.has(event.runId)
    ) return []

    const message: SDKMessage = {
      type: 'user',
      message: { content: [{ type: 'text', text }] },
      parent_tool_use_id: null,
      session_id: threadId,
      uuid: stableUuid([event.sessionId, event.runId, 'user']),
      _createdAt: event.timestamp,
      _codexProjectionVersion: CODEX_COMPAT_PROJECTION_VERSION,
    } as SDKMessage
    this.projectedUserRuns.add(event.runId)
    return projection('persistent', message)
  }

  private projectTextDelta(
    event: AgentRuntimeEvent,
    params: Readonly<Record<string, unknown>>,
  ): CodexCompatProjection[] {
    const ids = this.correlatedIds(event, params, true)
    const delta = params.delta
    if (!ids?.itemId || typeof delta !== 'string' || delta.length === 0) return []

    const key = this.itemKey(event, ids.itemId)
    if (!this.acceptItemSequence(key, event.sequence)) return []

    const uuid = this.itemUuid(event, ids.itemId)
    const result = projection('transient', this.assistantMessage(
      event,
      ids.threadId,
      uuid,
      ids.itemId,
      [{ type: 'text', text: delta }],
      true,
    ))
    const previous = this.textByItem.get(key)?.text ?? ''
    this.textByItem.set(key, { sequence: event.sequence, text: previous + delta })
    this.lastItemSequence.set(key, event.sequence)
    return result
  }

  private projectReasoningDelta(
    event: AgentRuntimeEvent,
    params: Readonly<Record<string, unknown>>,
    summary: boolean,
  ): CodexCompatProjection[] {
    const ids = this.correlatedIds(event, params, true)
    const delta = params.delta
    if (!ids?.itemId || typeof delta !== 'string' || delta.length === 0) return []

    const key = this.itemKey(event, ids.itemId)
    if (!this.acceptItemSequence(key, event.sequence)) return []

    const uuid = this.itemUuid(event, ids.itemId)
    const result = projection('transient', this.assistantMessage(
      event,
      ids.threadId,
      uuid,
      ids.itemId,
      [{ type: 'thinking', thinking: delta }],
      true,
    ))
    const target = summary ? this.reasoningSummaryByItem : this.reasoningByItem
    const previous = target.get(key)?.text ?? ''
    target.set(key, { sequence: event.sequence, text: previous + delta })
    this.lastItemSequence.set(key, event.sequence)
    return result
  }

  private projectStartedItem(
    event: AgentRuntimeEvent,
    params: Readonly<Record<string, unknown>>,
  ): CodexCompatProjection[] {
    const item = asRecord(params.item)
    const itemId = item && asId(item.id)
    if (!item || !itemId) return []

    const ids = this.correlatedIds(event, params, false, itemId)
    const tool = this.toolStart(item)
    if (!ids || !tool) return []

    const key = this.itemKey(event, itemId)
    if (
      this.startedTools.has(key)
      || this.completedItems.has(key)
      || !this.acceptItemSequence(key, event.sequence)
    ) return []

    const message = this.assistantMessage(
      event,
      ids.threadId,
      this.toolMessageUuid(event, itemId, 'tool-use'),
      itemId,
      [{ type: 'tool_use', id: itemId, name: tool.name, input: tool.input }],
      false,
    )
    const result = projection('persistent', message)
    this.startedTools.set(key, { type: tool.type, name: tool.name })
    this.lastItemSequence.set(key, event.sequence)
    return result
  }

  private bufferCommandOutput(
    event: AgentRuntimeEvent,
    params: Readonly<Record<string, unknown>>,
  ): CodexCompatProjection[] {
    const ids = this.correlatedIds(event, params, true)
    const delta = params.delta
    if (!ids?.itemId || typeof delta !== 'string' || delta.length === 0) return []

    const key = this.itemKey(event, ids.itemId)
    if (
      this.startedTools.get(key)?.type !== 'commandExecution'
      || !this.acceptItemSequence(key, event.sequence)
    ) return []

    const previous = this.commandOutputByItem.get(key)?.text ?? ''
    this.commandOutputByItem.set(key, { sequence: event.sequence, text: previous + delta })
    this.lastItemSequence.set(key, event.sequence)
    return []
  }

  private bufferFileChanges(
    event: AgentRuntimeEvent,
    params: Readonly<Record<string, unknown>>,
  ): CodexCompatProjection[] {
    const ids = this.correlatedIds(event, params, true)
    const changes = safeFileChanges(params.changes)
    if (!ids?.itemId || !changes) return []

    const key = this.itemKey(event, ids.itemId)
    if (
      this.startedTools.get(key)?.type !== 'fileChange'
      || !this.acceptItemSequence(key, event.sequence)
    ) return []

    this.fileChangesByItem.set(key, { sequence: event.sequence, changes })
    this.lastItemSequence.set(key, event.sequence)
    return []
  }

  private bufferToolProgress(
    event: AgentRuntimeEvent,
    params: Readonly<Record<string, unknown>>,
  ): CodexCompatProjection[] {
    const ids = this.correlatedIds(event, params, true)
    const message = asNonEmptyText(params.message)
    if (!ids?.itemId || !message) return []

    const key = this.itemKey(event, ids.itemId)
    if (
      this.startedTools.get(key)?.type !== 'mcpToolCall'
      || !this.acceptItemSequence(key, event.sequence)
    ) return []

    // SDKToolProgressMessage has no provider progress-text field. Retain the
    // heartbeat for correlation without inventing a renderer payload.
    this.toolProgressByItem.set(key, { sequence: event.sequence, text: message })
    this.lastItemSequence.set(key, event.sequence)
    return []
  }

  private bufferTurnDiff(
    event: AgentRuntimeEvent,
    params: Readonly<Record<string, unknown>>,
  ): CodexCompatProjection[] {
    const ids = this.correlatedIds(event, params, false)
    const diff = params.diff
    if (!ids || typeof diff !== 'string') return []

    const key = this.turnKey(event, ids.turnId)
    const previous = this.turnDiffByTurn.get(key)
    if (this.completedTurns.has(key) || (previous && event.sequence <= previous.sequence)) return []

    this.turnDiffByTurn.set(key, { sequence: event.sequence, text: diff })
    return []
  }

  private projectCompletedItem(
    event: AgentRuntimeEvent,
    params: Readonly<Record<string, unknown>>,
  ): CodexCompatProjection[] {
    const item = asRecord(params.item)
    const itemId = item && asId(item.id)
    if (!item || !itemId) return []

    const ids = this.correlatedIds(event, params, false, itemId)
    if (!ids) return []

    const key = this.itemKey(event, itemId)
    if (
      this.completedItems.has(key)
      || !this.acceptItemSequence(key, event.sequence)
    ) {
      return []
    }

    const startedTool = this.startedTools.get(key)
    if (startedTool) {
      const completion = this.toolCompletion(item, startedTool, key)
      if (!completion) return []

      const result = projection('persistent', this.toolResultMessage(
        event,
        ids.threadId,
        itemId,
        completion,
      ))
      this.completeItem(key, event.sequence)
      return result
    }
    if (
      item.type === 'commandExecution'
      || item.type === 'webSearch'
      || item.type === 'fileChange'
      || item.type === 'mcpToolCall'
    ) return []

    let content: Array<Record<string, unknown>> | undefined
    if (item.type === 'agentMessage') {
      const buffered = this.textByItem.get(key)?.text
      const text = typeof item.text === 'string' && item.text.length > 0
        ? item.text
        : buffered
      if (text === undefined) return []
      content = [{ type: 'text', text }]
    } else if (item.type === 'reasoning') {
      const thinking = joinedProviderText(item.summary)
        ?? joinedProviderText(item.content)
        ?? this.reasoningSummaryByItem.get(key)?.text
        ?? this.reasoningByItem.get(key)?.text
      if (thinking === undefined) return []
      content = [{ type: 'thinking', thinking }]
    } else {
      return []
    }

    const uuid = this.itemUuid(event, itemId)
    const result = projection('persistent', this.assistantMessage(
      event,
      ids.threadId,
      uuid,
      itemId,
      content,
      false,
    ))
    this.completeItem(key, event.sequence)
    return result
  }

  private toolStart(item: Readonly<Record<string, unknown>>): ToolStartProjection | undefined {
    if (item.type === 'commandExecution') {
      const command = asNonEmptyText(item.command)
      const cwd = asNonEmptyText(item.cwd, 4_096)
      if (!command || !cwd || item.status !== 'inProgress') return undefined
      return { type: item.type, name: 'Bash', input: { command, cwd } }
    }

    if (item.type === 'webSearch') {
      const query = asNonEmptyText(item.query, 100_000)
      if (!query) return undefined
      return { type: item.type, name: 'WebSearch', input: { query } }
    }

    if (item.type === 'fileChange') {
      const changes = safeFileChanges(item.changes)
      if (!changes || item.status !== 'inProgress') return undefined
      const firstPath = changes[0]?.path
      return {
        type: item.type,
        name: 'Edit',
        input: {
          ...(firstPath ? { file_path: firstPath } : {}),
          unified_diff: changes.map(change => change.diff).join('\n'),
          changes,
        },
      }
    }

    if (item.type !== 'mcpToolCall') return undefined
    const server = asId(item.server)
    const tool = asId(item.tool)
    const args = safeJsonValue(item.arguments)
    if (!server || !tool || item.status !== 'inProgress' || args === undefined) return undefined
    const input = args !== null && typeof args === 'object' && !Array.isArray(args)
      ? args as Record<string, unknown>
      : { arguments: args }
    return {
      type: item.type,
      name: safeMcpToolName(server, tool),
      input,
    }
  }

  private toolCompletion(
    item: Readonly<Record<string, unknown>>,
    started: StartedTool,
    key: string,
  ): ToolCompletionProjection | undefined {
    if (item.type !== started.type) return undefined

    if (item.type === 'commandExecution') {
      const status = item.status
      const providerOutput = asStringOrNull(item.aggregatedOutput)
      const exitCode = asSafeIntegerOrNull(item.exitCode)
      if (
        (status !== 'completed' && status !== 'failed' && status !== 'declined')
        || providerOutput === undefined
        || exitCode === undefined
      ) return undefined

      const statusText = `status=${status}${exitCode === null ? '' : `, exitCode=${exitCode}`}`
      const outputText = providerOutput ?? this.commandOutputByItem.get(key)?.text ?? ''
      const content = outputText.length > 0
        ? `${outputText}${outputText.endsWith('\n') ? '' : '\n'}[${statusText}]`
        : `[${statusText}]`
      return {
        content,
        isError: status !== 'completed' || (exitCode !== null && exitCode !== 0),
        structured: { status, exitCode, aggregatedOutput: outputText },
      }
    }

    if (item.type === 'webSearch') {
      const query = asNonEmptyText(item.query, 100_000)
      const action = safeWebSearchAction(item.action)
      if (!query || action === undefined) return undefined
      const structured = { query, action }
      return { content: stableJson(structured), isError: false, structured }
    }

    if (item.type === 'fileChange') {
      const status = item.status
      if (status !== 'completed' && status !== 'failed' && status !== 'declined') return undefined

      const hasProviderChanges = hasOwn(item, 'changes')
      const providerChanges = hasProviderChanges ? safeFileChanges(item.changes) : undefined
      if (hasProviderChanges && !providerChanges) return undefined
      const bufferedChanges = this.fileChangesByItem.get(key)?.changes
      const changes = providerChanges && providerChanges.length > 0
        ? providerChanges
        : bufferedChanges && bufferedChanges.length > 0
          ? bufferedChanges
          : providerChanges
      if (!changes) return undefined
      const structured = { status, changes }
      return {
        content: stableJson(structured),
        isError: status !== 'completed',
        structured,
      }
    }

    const server = asId(item.server)
    const tool = asId(item.tool)
    const status = item.status
    if (
      !server
      || !tool
      || safeMcpToolName(server, tool) !== started.name
      || (status !== 'completed' && status !== 'failed')
      || !hasOwn(item, 'result')
      || !hasOwn(item, 'error')
    ) return undefined

    const result = safeJsonValue(item.result)
    if (result === undefined) return undefined
    const error = item.error === null ? null : safeJsonRecord(item.error)
    if (error === undefined || (error !== null && !asNonEmptyText(error.message))) return undefined

    const structured = { status, result, error }
    return {
      content: stableJson(structured),
      isError: status === 'failed' || error !== null,
      structured,
    }
  }

  private toolResultMessage(
    event: AgentRuntimeEvent,
    sessionId: string,
    itemId: string,
    completion: ToolCompletionProjection,
  ): SDKMessage {
    return {
      type: 'user',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: itemId,
          content: completion.content,
          ...(completion.isError ? { is_error: true } : {}),
        }],
      },
      parent_tool_use_id: null,
      session_id: sessionId,
      uuid: this.toolMessageUuid(event, itemId, 'tool-result'),
      tool_use_result: completion.structured,
      _createdAt: event.timestamp,
      _codexProjectionVersion: CODEX_COMPAT_PROJECTION_VERSION,
    } as SDKMessage
  }

  private completeItem(key: string, sequence: number): void {
    this.completedItems.add(key)
    this.lastItemSequence.set(key, sequence)
    this.textByItem.delete(key)
    this.reasoningByItem.delete(key)
    this.reasoningSummaryByItem.delete(key)
    this.commandOutputByItem.delete(key)
    this.fileChangesByItem.delete(key)
    this.toolProgressByItem.delete(key)
    this.startedTools.delete(key)
  }

  private projectUsage(
    event: AgentRuntimeEvent,
    params: Readonly<Record<string, unknown>>,
  ): CodexCompatProjection[] {
    const ids = this.correlatedIds(event, params, false)
    const snapshot = usageSnapshot(params.tokenUsage)
    if (!ids || !snapshot) return []

    const key = this.turnKey(event, ids.turnId)
    const previous = this.usageByTurn.get(key)
    if (
      this.completedTurns.has(key)
      || (previous && event.sequence <= previous.sequence)
    ) {
      return []
    }

    const uuid = this.turnUuid(event, ids.turnId, 'usage')
    const message = this.assistantMessage(
      event,
      ids.threadId,
      uuid,
      uuid,
      [],
      true,
      sdkUsage(snapshot.last),
      cloneUsageSnapshot(snapshot),
    )
    const result = projection('transient', message)
    this.usageByTurn.set(key, { sequence: event.sequence, snapshot })
    return result
  }

  private projectCompletedTurn(
    event: AgentRuntimeEvent,
    params: Readonly<Record<string, unknown>>,
  ): CodexCompatProjection[] {
    const turn = asRecord(params.turn)
    const turnId = turn && asId(turn.id)
    if (!turn || !turnId) return []

    const ids = this.correlatedIds(event, params, false, undefined, turnId)
    if (!ids) return []

    const status = turn.status
    if (status !== 'completed' && status !== 'failed' && status !== 'interrupted') return []

    const key = this.turnKey(event, turnId)
    const storedUsage = this.usageByTurn.get(key)
    if (
      this.completedTurns.has(key)
      || (storedUsage && event.sequence <= storedUsage.sequence)
    ) {
      return []
    }

    const usage = storedUsage
      ? sdkUsage(storedUsage.snapshot.total)
      : sdkUsage({
        totalTokens: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        reasoningOutputTokens: 0,
      })
    const uuid = this.turnUuid(event, turnId, 'result')
    const subtype = status === 'completed'
      ? 'success'
      : status === 'interrupted'
        ? 'interrupted'
        : 'error_during_execution'
    const message: SDKMessage = {
      type: 'result',
      subtype,
      usage,
      session_id: ids.threadId,
      uuid,
      _createdAt: event.timestamp,
      _codexProjectionVersion: CODEX_COMPAT_PROJECTION_VERSION,
      ...(status === 'completed' ? {} : { terminal_reason: status }),
      ...(status === 'failed' ? this.turnErrors(turn.error) : {}),
      ...(storedUsage
        ? { _codexUsage: cloneUsageSnapshot(storedUsage.snapshot) }
        : {}),
    }
    const result = projection('persistent', message)
    this.completedTurns.add(key)
    this.turnDiffByTurn.delete(key)
    return result
  }

  private correlatedIds(
    event: AgentRuntimeEvent,
    params: Readonly<Record<string, unknown>>,
    requireItem: boolean,
    nestedItemId?: string,
    nestedTurnId?: string,
  ): CorrelatedIds | undefined {
    const threadId = asId(params.threadId)
    const turnId = nestedTurnId ?? asId(params.turnId)
    const itemId = nestedItemId ?? asId(params.itemId)
    if (!threadId || !turnId || (requireItem && !itemId)) return undefined
    if (event.providerSessionId !== undefined && event.providerSessionId !== threadId) return undefined
    if (event.turnId !== undefined && event.turnId !== turnId) return undefined
    if (event.itemId !== undefined && event.itemId !== itemId) return undefined
    return itemId ? { threadId, turnId, itemId } : { threadId, turnId }
  }

  private acceptItemSequence(key: string, sequence: number): boolean {
    if (this.completedItems.has(key)) return false
    const previous = this.lastItemSequence.get(key)
    return previous === undefined || sequence > previous
  }

  private assistantMessage(
    event: AgentRuntimeEvent,
    sessionId: string,
    uuid: string,
    messageId: string,
    content: Array<Record<string, unknown>>,
    transient: boolean,
    usage?: SDKUsage,
    codexUsage?: TokenUsageSnapshot,
  ): SDKMessage {
    return {
      type: 'assistant',
      message: {
        id: messageId,
        content,
        ...(usage ? { usage } : {}),
      },
      parent_tool_use_id: null,
      session_id: sessionId,
      uuid,
      _createdAt: event.timestamp,
      _codexProjectionVersion: CODEX_COMPAT_PROJECTION_VERSION,
      ...(transient ? { _codexTransient: true } : {}),
      ...(codexUsage ? { _codexUsage: codexUsage } : {}),
    } as SDKMessage
  }

  private turnErrors(value: unknown): { errors?: string[] } {
    const error = asRecord(value)
    if (!error) return {}

    const errors = [error.message, error.additionalDetails]
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    return errors.length > 0 ? { errors: [...new Set(errors)] } : {}
  }

  private itemKey(event: AgentRuntimeEvent, itemId: string): string {
    return JSON.stringify([event.sessionId, event.runId, itemId])
  }

  private turnKey(event: AgentRuntimeEvent, turnId: string): string {
    return JSON.stringify([event.sessionId, event.runId, turnId])
  }

  private itemUuid(event: AgentRuntimeEvent, itemId: string): string {
    return stableUuid([event.sessionId, event.runId, 'item', itemId])
  }

  private toolMessageUuid(
    event: AgentRuntimeEvent,
    itemId: string,
    kind: 'tool-use' | 'tool-result',
  ): string {
    return stableUuid([event.sessionId, event.runId, 'item', itemId, kind])
  }

  private turnUuid(event: AgentRuntimeEvent, turnId: string, kind: string): string {
    return stableUuid([event.sessionId, event.runId, 'turn', turnId, kind])
  }
}
