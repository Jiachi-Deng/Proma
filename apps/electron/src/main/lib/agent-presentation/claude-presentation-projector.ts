import { createHash } from 'node:crypto'
import { types as nodeUtilTypes } from 'node:util'
import {
  AGENT_PRESENTATION_PROJECTION_VERSION,
  AGENT_PRESENTATION_SCHEMA_VERSION,
  isAgentPresentationItem,
} from '@proma/shared'
import type {
  AgentPresentationFileChange,
  AgentPresentationItem,
  AgentPresentationJsonValue,
  AgentPresentationSource,
  AgentPresentationToolCategory,
  SDKMessage,
  SDKToolUseBlock,
} from '@proma/shared'
import { createAgentPresentationId } from './presentation-id'

const MAX_TEXT_LENGTH = 2 * 1024 * 1024
const MAX_CONTAINER_SIZE = 50_000
const MAX_JSON_DEPTH = 256
const MAX_JSON_NODES = 100_000
const INVALID_JSON = Symbol('invalid-json')
const FILE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
const RESULT_SUBTYPES = new Set([
  'success',
  'error',
  'error_max_turns',
  'error_max_budget_usd',
  'error_during_execution',
])

type DataRecord = ReadonlyMap<string, unknown>

interface JsonBudget {
  remainingNodes: number
}

interface Envelope {
  readonly record: DataRecord
  readonly timestamp: number
  readonly providerSessionId?: string
  readonly eventId?: string
}

interface ToolReference {
  readonly callId: string
  readonly name: string
  readonly category: AgentPresentationToolCategory
  readonly input: AgentPresentationJsonValue
  readonly changes?: readonly AgentPresentationFileChange[]
}

interface ParsedContext {
  readonly sessionId: string
  readonly fallbackTimestamp: number
  readonly sourceRecordIndex: number
  readonly tools: ReadonlyMap<string, ToolReference>
  readonly ambiguousToolIds: ReadonlySet<string>
}

export interface ClaudePresentationProjectionContext {
  /** Proma-owned session ID. */
  readonly sessionId: string
  /** Used only when the SDK message has no persisted `_createdAt`. */
  readonly fallbackTimestamp: number
  /** Zero-based position of this SDK message in the persisted source history. */
  readonly sourceRecordIndex: number
  /** Known starts used to classify name-less `tool_result` blocks. */
  readonly toolUseBlocks?: readonly SDKToolUseBlock[]
}

export interface ClaudePresentationHistoryProjectionContext {
  /** Proma-owned session ID. */
  readonly sessionId: string
  /** Deterministic timestamp used only by legacy records without `_createdAt`. */
  readonly fallbackTimestamp: number
}

/** Pure, fail-closed projection of one Claude SDK message. */
export function projectClaudePresentationMessage(
  message: SDKMessage,
  context: ClaudePresentationProjectionContext,
): AgentPresentationItem[] {
  const parsedContext = parseContext(context)
  if (!parsedContext) return []
  const envelope = parseEnvelope(message, parsedContext.fallbackTimestamp)
  if (!envelope) return []

  switch (envelope.record.get('type')) {
    case 'assistant':
      return projectAssistant(envelope, parsedContext)
    case 'user':
      return projectUser(envelope, parsedContext)
    case 'tool_progress':
      return projectProgress(envelope, parsedContext)
    case 'result':
      return projectResult(envelope, parsedContext)
    default:
      return []
  }
}

/** Projects one ordered, persisted Claude history without exposing provider objects. */
export function projectClaudePresentationHistory(
  messages: readonly SDKMessage[],
  context: ClaudePresentationHistoryProjectionContext,
): AgentPresentationItem[] {
  const parsedMessages = array(messages)
  const parsedContext = parseHistoryContext(context)
  if (!parsedMessages || !parsedContext) return []

  const toolUseBlocks = collectHistoryToolUseBlocks(
    parsedMessages,
    parsedContext.fallbackTimestamp,
  )
  const projected: AgentPresentationItem[] = []
  for (let sourceRecordIndex = 0; sourceRecordIndex < parsedMessages.length; sourceRecordIndex += 1) {
    projected.push(...projectClaudePresentationMessage(
      parsedMessages[sourceRecordIndex] as SDKMessage,
      {
        ...parsedContext,
        sourceRecordIndex,
        toolUseBlocks,
      },
    ))
  }
  return projected
}

function parseHistoryContext(value: unknown): ClaudePresentationHistoryProjectionContext | null {
  const context = record(value)
  if (
    !context
    || context.size !== 2
    || !context.has('sessionId')
    || !context.has('fallbackTimestamp')
    || !isId(context.get('sessionId'))
    || !isTimestamp(context.get('fallbackTimestamp'))
  ) return null
  return {
    sessionId: context.get('sessionId') as string,
    fallbackTimestamp: context.get('fallbackTimestamp') as number,
  }
}

function collectHistoryToolUseBlocks(
  messages: readonly unknown[],
  fallbackTimestamp: number,
): SDKToolUseBlock[] {
  const tools: SDKToolUseBlock[] = []
  for (const rawMessage of messages) {
    const envelope = parseEnvelope(rawMessage, fallbackTimestamp)
    if (!envelope || envelope.record.get('type') !== 'assistant') continue
    const message = record(envelope.record.get('message'))
    const content = message ? array(message.get('content')) : null
    if (!content) continue

    for (const rawBlock of content) {
      const tool = parseTool(rawBlock)
      if (!tool || tool.input === null || Array.isArray(tool.input)) continue
      tools.push({
        type: 'tool_use',
        id: tool.callId,
        name: tool.name,
        input: tool.input as Record<string, unknown>,
      })
    }
  }
  return tools
}

function projectAssistant(envelope: Envelope, context: ParsedContext): AgentPresentationItem[] {
  const message = record(envelope.record.get('message'))
  const content = message ? array(message.get('content')) : null
  if (!content) return []

  const items: AgentPresentationItem[] = []
  content.forEach((value, index) => {
    const block = record(value)
    if (!block) return

    if (block.get('type') === 'text') {
      const text = block.get('text')
      if (!isText(text) || text.length === 0) return
      append(items, {
        ...base(contentId(context, envelope, 'message', index, text), 'message', 'persistent', envelope, context),
        role: 'assistant',
        text,
        state: 'completed',
      })
      return
    }

    if (block.get('type') === 'thinking') {
      const text = block.get('thinking')
      if (!isText(text) || text.length === 0) return
      append(items, {
        ...base(contentId(context, envelope, 'reasoning', index, text), 'reasoning', 'persistent', envelope, context),
        text,
        summary: false,
        state: 'completed',
      })
      return
    }

    if (block.get('type') === 'tool_use') {
      const tool = parseTool(value)
      if (!tool || context.ambiguousToolIds.has(tool.callId)) return
      appendTool(items, tool, 'started', 'persistent', envelope, context)
    }
  })
  return items
}

function projectUser(envelope: Envelope, context: ParsedContext): AgentPresentationItem[] {
  const synthetic = envelope.record.get('isSynthetic')
  if (envelope.record.has('isSynthetic') && typeof synthetic !== 'boolean') return []
  const message = record(envelope.record.get('message'))
  const content = message ? array(message.get('content')) : null
  if (!content) return []

  const items: AgentPresentationItem[] = []
  content.forEach((value, index) => {
    const block = record(value)
    if (!block) return

    if (block.get('type') === 'text') {
      const text = block.get('text')
      if (synthetic === true || !isText(text) || text.length === 0) return
      append(items, {
        ...base(contentId(context, envelope, 'message', index, text), 'message', 'persistent', envelope, context),
        role: 'user',
        text,
        state: 'completed',
      })
      return
    }

    if (block.get('type') !== 'tool_result') return
    const result = parseToolResult(block)
    if (!result || context.ambiguousToolIds.has(result.callId)) return
    const tool = context.tools.get(result.callId)
    if (!tool) return
    appendTool(
      items,
      tool,
      result.isError ? 'failed' : 'completed',
      'persistent',
      envelope,
      context,
      result.output,
      result.isError,
    )
  })
  return items
}

function projectProgress(envelope: Envelope, context: ParsedContext): AgentPresentationItem[] {
  const callId = envelope.record.get('tool_use_id')
  const name = envelope.record.get('tool_name')
  if (!isId(callId) || !isToolName(name) || context.ambiguousToolIds.has(callId)) return []
  const tool = context.tools.get(callId)
  if (!tool || tool.name !== name) return []

  let progressText: string | undefined
  if (envelope.record.has('elapsed_time_seconds')) {
    const elapsed = envelope.record.get('elapsed_time_seconds')
    if (typeof elapsed !== 'number' || !Number.isFinite(elapsed) || elapsed < 0) return []
    progressText = `${elapsed}s`
  }

  const items: AgentPresentationItem[] = []
  appendTool(items, tool, 'progress', 'transient', envelope, context, undefined, undefined, progressText)
  return items
}

function projectResult(envelope: Envelope, context: ParsedContext): AgentPresentationItem[] {
  const subtype = envelope.record.get('subtype')
  if (typeof subtype !== 'string' || !RESULT_SUBTYPES.has(subtype)) return []
  const usage = parseUsage(envelope.record.get('usage'))
  if (!usage) return []

  const correlation = envelope.eventId
    ?? fingerprint(JSON.stringify([context.sourceRecordIndex, envelope.timestamp, subtype, usage]))
  const source = sourceFor(envelope, context)
  const common = {
    schemaVersion: AGENT_PRESENTATION_SCHEMA_VERSION,
    projectionVersion: AGENT_PRESENTATION_PROJECTION_VERSION,
    durability: 'persistent' as const,
    timestamp: envelope.timestamp,
    source,
  }
  const usageItem = {
    ...common,
    id: presentationId(context.sessionId, 'result', correlation, 'usage'),
    kind: 'usage' as const,
    scope: 'run' as const,
    total: usage,
  }
  const statusItem = {
    ...common,
    id: presentationId(context.sessionId, 'result', correlation, 'status'),
    kind: 'status' as const,
    scope: 'run' as const,
    state: subtype === 'success' ? 'completed' as const : 'failed' as const,
  }
  return isAgentPresentationItem(usageItem) && isAgentPresentationItem(statusItem)
    ? [usageItem, statusItem]
    : []
}

function appendTool(
  items: AgentPresentationItem[],
  tool: ToolReference,
  state: 'started' | 'progress' | 'completed' | 'failed',
  durability: 'persistent' | 'transient',
  envelope: Envelope,
  context: ParsedContext,
  output?: AgentPresentationJsonValue,
  isError?: boolean,
  progressText?: string,
): void {
  const id = presentationId(context.sessionId, 'tool-call', tool.callId)
  if (tool.changes) {
    append(items, {
      ...base(id, 'fileChange', durability, envelope, context, tool.callId),
      callId: tool.callId,
      state,
      changes: tool.changes,
    })
    return
  }
  append(items, {
    ...base(id, 'tool', durability, envelope, context, tool.callId),
    callId: tool.callId,
    category: tool.category,
    name: tool.name,
    state,
    input: tool.input,
    ...(output === undefined ? {} : { output }),
    ...(isError === undefined ? {} : { isError }),
    ...(progressText === undefined ? {} : { progressText }),
  })
}

function parseContext(value: unknown): ParsedContext | null {
  const context = record(value)
  if (!context) return null
  const sessionId = context.get('sessionId')
  const fallbackTimestamp = context.get('fallbackTimestamp')
  const sourceRecordIndex = context.get('sourceRecordIndex')
  if (
    !isId(sessionId)
    || !isTimestamp(fallbackTimestamp)
    || !isSourceRecordIndex(sourceRecordIndex)
  ) return null

  const supplied = context.has('toolUseBlocks') ? array(context.get('toolUseBlocks')) : []
  if (!supplied) return null
  const tools = new Map<string, ToolReference>()
  const ambiguousToolIds = new Set<string>()
  for (const value of supplied) {
    const tool = parseTool(value)
    if (!tool || ambiguousToolIds.has(tool.callId)) continue
    const previous = tools.get(tool.callId)
    if (!previous) {
      tools.set(tool.callId, tool)
    } else if (JSON.stringify(previous) !== JSON.stringify(tool)) {
      tools.delete(tool.callId)
      ambiguousToolIds.add(tool.callId)
    }
  }
  return { sessionId, fallbackTimestamp, sourceRecordIndex, tools, ambiguousToolIds }
}

function parseEnvelope(value: unknown, fallbackTimestamp: number): Envelope | null {
  const snapshot = record(value)
  if (!snapshot || typeof snapshot.get('type') !== 'string') return null
  const createdAt = snapshot.has('_createdAt') ? snapshot.get('_createdAt') : fallbackTimestamp
  if (!isTimestamp(createdAt)) return null

  const sessionId = snapshot.get('session_id')
  if (snapshot.has('session_id') && !isId(sessionId)) return null
  const eventId = snapshot.get('uuid')
  if (snapshot.has('uuid') && !isId(eventId)) return null
  const parentId = snapshot.get('parent_tool_use_id')
  if (snapshot.has('parent_tool_use_id') && parentId !== null && !isId(parentId)) return null

  return {
    record: snapshot,
    timestamp: createdAt,
    ...(sessionId === undefined ? {} : { providerSessionId: sessionId as string }),
    ...(eventId === undefined ? {} : { eventId: eventId as string }),
  }
}

function parseTool(value: unknown): ToolReference | null {
  const block = record(value)
  if (!block || block.get('type') !== 'tool_use') return null
  const callId = block.get('id')
  const name = block.get('name')
  if (!isId(callId) || !isToolName(name)) return null
  const inputRecord = record(block.get('input'))
  const input = cloneJson(block.get('input'))
  if (!inputRecord || input === INVALID_JSON || input === null || Array.isArray(input)) return null

  if (FILE_TOOLS.has(name)) {
    const path = name === 'NotebookEdit'
      ? inputRecord.get('notebook_path')
      : (inputRecord.get('file_path') ?? inputRecord.get('filePath') ?? inputRecord.get('path'))
    if (typeof path !== 'string') return null
    const diff = inputRecord.get('unified_diff')
    if (diff !== undefined && !isText(diff)) return null
    return {
      callId,
      name,
      category: 'generic',
      input,
      changes: [{
        path,
        operation: name === 'Write' ? 'unknown' : 'update',
        diff: typeof diff === 'string' ? diff : '',
      }],
    }
  }

  return { callId, name, category: toolCategory(name), input }
}

function parseToolResult(block: DataRecord): {
  readonly callId: string
  readonly isError: boolean
  readonly output?: AgentPresentationJsonValue
} | null {
  const callId = block.get('tool_use_id')
  if (!isId(callId)) return null
  const errorValue = block.get('is_error')
  if (block.has('is_error') && typeof errorValue !== 'boolean') return null
  const isError = errorValue === true
  if (!block.has('content')) return { callId, isError }

  const output = cloneJson(block.get('content'))
  return output === INVALID_JSON ? null : { callId, isError, output }
}

function parseUsage(value: unknown): {
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
} | null {
  const usage = record(value)
  if (!usage) return null
  const input = usage.get('input_tokens')
  const output = usage.get('output_tokens')
  const cacheRead = usage.has('cache_read_input_tokens') ? usage.get('cache_read_input_tokens') : 0
  const cacheCreate = usage.has('cache_creation_input_tokens') ? usage.get('cache_creation_input_tokens') : 0
  if (![input, output, cacheRead, cacheCreate].every(isTimestamp)) return null
  const inputTokens = (input as number) + (cacheRead as number) + (cacheCreate as number)
  const totalTokens = inputTokens + (output as number)
  if (!Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(totalTokens)) return null
  return {
    totalTokens,
    inputTokens,
    cachedInputTokens: cacheRead as number,
    outputTokens: output as number,
    reasoningTokens: 0,
  }
}

function base(
  id: string,
  kind: AgentPresentationItem['kind'],
  durability: 'persistent' | 'transient',
  envelope: Envelope,
  context: ParsedContext,
  itemId?: string,
) {
  return {
    schemaVersion: AGENT_PRESENTATION_SCHEMA_VERSION,
    projectionVersion: AGENT_PRESENTATION_PROJECTION_VERSION,
    id,
    kind,
    durability,
    timestamp: envelope.timestamp,
    source: sourceFor(envelope, context, itemId),
  }
}

function sourceFor(envelope: Envelope, context: ParsedContext, itemId?: string): AgentPresentationSource {
  return {
    runtime: 'claude-sdk',
    sessionId: context.sessionId,
    sequence: context.sourceRecordIndex + 1,
    ...(envelope.providerSessionId ? { providerSessionId: envelope.providerSessionId } : {}),
    ...(itemId ? { itemId } : {}),
    ...(envelope.eventId ? { eventId: envelope.eventId } : {}),
  }
}

function append(items: AgentPresentationItem[], candidate: unknown): void {
  if (isAgentPresentationItem(candidate)) items.push(candidate)
}

function contentId(
  context: ParsedContext,
  envelope: Envelope,
  kind: 'message' | 'reasoning',
  index: number,
  text: string,
): string {
  const correlation = envelope.eventId
    ?? fingerprint(`${context.sourceRecordIndex}\0${envelope.timestamp}\0${text}`)
  return presentationId(context.sessionId, kind, correlation, String(index))
}

function presentationId(sessionId: string, ...parts: string[]): string {
  return createAgentPresentationId(['claude-sdk', sessionId, ...parts])
}

function fingerprint(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32)
}

function toolCategory(name: string): AgentPresentationToolCategory {
  if (name === 'Bash' || name === 'REPL') return 'command'
  if (name === 'WebSearch' || name === 'WebFetch') return 'webSearch'
  if (name.startsWith('mcp__')) return 'mcp'
  return 'generic'
}

function cloneJson(
  value: unknown,
  ancestors = new Set<object>(),
  depth = 0,
  budget: JsonBudget = { remainingNodes: MAX_JSON_NODES },
): AgentPresentationJsonValue | typeof INVALID_JSON {
  if (depth > MAX_JSON_DEPTH || budget.remainingNodes <= 0) return INVALID_JSON
  budget.remainingNodes -= 1
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : INVALID_JSON
  if (isText(value)) return value
  if (typeof value !== 'object' || ancestors.has(value)) return INVALID_JSON

  const list = Array.isArray(value) ? array(value) : null
  const map = list === null && !Array.isArray(value) ? record(value) : null
  if (list === null && map === null) return INVALID_JSON
  ancestors.add(value)
  try {
    if (list) {
      const clone: AgentPresentationJsonValue[] = []
      for (const child of list) {
        const result = cloneJson(child, ancestors, depth + 1, budget)
        if (result === INVALID_JSON) return INVALID_JSON
        clone.push(result)
      }
      return clone
    }
    const clone: Record<string, AgentPresentationJsonValue> = Object.create(null)
    for (const [key, child] of map!) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return INVALID_JSON
      const result = cloneJson(child, ancestors, depth + 1, budget)
      if (result === INVALID_JSON) return INVALID_JSON
      Object.defineProperty(clone, key, { enumerable: true, value: result })
    }
    return clone
  } finally {
    ancestors.delete(value)
  }
}

function record(value: unknown): DataRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value) || nodeUtilTypes.isProxy(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    const descriptors = Object.getOwnPropertyDescriptors(value) as Record<string, PropertyDescriptor>
    const keys = Reflect.ownKeys(descriptors)
    if (keys.length > MAX_CONTAINER_SIZE || keys.some(key => typeof key !== 'string')) return null
    const result = new Map<string, unknown>()
    for (const key of keys) {
      if (typeof key !== 'string') return null
      const descriptor = descriptors[key]
      if (!descriptor?.enumerable || !('value' in descriptor)) return null
      result.set(key, descriptor.value)
    }
    return result
  } catch {
    return null
  }
}

function array(value: unknown): readonly unknown[] | null {
  if (!Array.isArray(value) || nodeUtilTypes.isProxy(value)) return null
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype || value.length > MAX_CONTAINER_SIZE) return null
    const descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<string, PropertyDescriptor>
    if (Reflect.ownKeys(descriptors).length !== value.length + 1) return null
    const result: unknown[] = []
    for (let index = 0; index < value.length; index += 1) {
      const descriptor = descriptors[String(index)]
      if (!descriptor?.enumerable || !('value' in descriptor)) return null
      result.push(descriptor.value)
    }
    return result
  } catch {
    return null
  }
}

function isId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 256
    && value === value.trim()
    && !/[\s\x00-\x1f\x7f]/u.test(value)
    && hasWellFormedUnicode(value)
}

function isToolName(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 256
    && value === value.trim()
    && !/[\x00-\x1f\x7f]/u.test(value)
    && hasWellFormedUnicode(value)
}

function isText(value: unknown): value is string {
  return typeof value === 'string'
    && value.length <= MAX_TEXT_LENGTH
    && hasWellFormedUnicode(value)
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isSourceRecordIndex(value: unknown): value is number {
  return isTimestamp(value) && Number.isSafeInteger(value + 1)
}

function hasWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index)
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (!Number.isInteger(next) || next < 0xdc00 || next > 0xdfff) return false
      index += 1
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false
    }
  }
  return true
}
