import { createHash } from 'node:crypto'
import type { AgentRuntimeEvent, SDKMessage } from '@proma/shared'

export const CODEX_COMPAT_PROJECTION_VERSION = 2 as const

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
  'item.completed': 'item/completed',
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
    this.lastItemSequence.clear()
    this.completedItems.clear()
    this.usageByTurn.clear()
    this.completedTurns.clear()
    this.projectedUserRuns.clear()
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
      case 'item.completed':
        return this.projectCompletedItem(event, payload.params)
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
    this.completedItems.add(key)
    this.lastItemSequence.set(key, event.sequence)
    this.textByItem.delete(key)
    this.reasoningByItem.delete(key)
    this.reasoningSummaryByItem.delete(key)
    return result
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

  private turnUuid(event: AgentRuntimeEvent, turnId: string, kind: string): string {
    return stableUuid([event.sessionId, event.runId, 'turn', turnId, kind])
  }
}
