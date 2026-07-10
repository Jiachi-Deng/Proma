import type { AgentEventUsage, SDKMessage } from '@proma/shared'
import { groupIntoTurns } from '@proma/session-core'

const MAX_HISTORY_MESSAGES = 50_000
const MAX_COMPLETED_TURNS = 10_000
const MAX_CONTAINER_SIZE = 50_000
const MAX_GRAPH_DEPTH = 256
const MAX_GRAPH_NODES = 100_000
const MAX_ID_LENGTH = 256
const MAX_MODEL_USAGE_ENTRIES = 256
const MAX_COST_USD = Number.MAX_SAFE_INTEGER

const RESULT_SUBTYPES = new Set([
  'success',
  'error',
  'error_max_turns',
  'error_max_budget_usd',
  'error_during_execution',
])

const MODEL_USAGE_INTEGER_FIELDS = new Set([
  'inputTokens',
  'outputTokens',
  'cacheReadInputTokens',
  'cacheCreationInputTokens',
  'webSearchRequests',
  'contextWindow',
  'maxOutputTokens',
])
const MODEL_USAGE_NUMBER_FIELDS = new Set(['costUSD'])

type DataRecord = Record<string, unknown>

export interface ClaudePresentationSDKFooter {
  readonly durationMs?: number
  readonly usage: Readonly<AgentEventUsage>
}

export type ClaudePresentationSDKFooterFailureReason =
  | 'unsafe-history'
  | 'history-limit-exceeded'
  | 'unassociated-result'
  | 'non-terminal-result'
  | 'duplicate-result'
  | 'missing-mainline-assistant-id'
  | 'duplicate-assistant-id'
  | 'session-mismatch'
  | 'malformed-result'

export type ClaudePresentationSDKFooterIndex =
  | {
      readonly status: 'ready'
      readonly byAssistantEventId: Readonly<Record<string, ClaudePresentationSDKFooter>>
    }
  | {
      readonly status: 'invalid'
      readonly reason: ClaudePresentationSDKFooterFailureReason
      readonly byAssistantEventId: Readonly<Record<string, never>>
    }

const EMPTY_FOOTER_INDEX = Object.freeze(Object.create(null)) as Readonly<Record<string, never>>

/**
 * Builds the read-only SDK footer compatibility index used by the Claude
 * Presentation renderer. Result records are accepted only when their turn
 * association is unambiguous; an invalid record rejects the complete index.
 */
export function extractClaudePresentationSDKFooters(
  messages: readonly SDKMessage[],
): ClaudePresentationSDKFooterIndex {
  const cloned = cloneSafeHistory(messages)
  if (!cloned) return invalid('unsafe-history')
  if (cloned.length > MAX_HISTORY_MESSAGES) return invalid('history-limit-exceeded')

  let groups: ReturnType<typeof groupIntoTurns>
  try {
    groups = groupIntoTurns(cloned)
  } catch {
    return invalid('unsafe-history')
  }

  const allResults = cloned.filter(isResultRecord)
  const associatedResults = new Set<SDKMessage>()
  const assistantIds = new Set<string>()
  const footers: Record<string, ClaudePresentationSDKFooter> = Object.create(null)
  let completedTurns = 0

  for (const group of groups) {
    if (group.type !== 'assistant-turn') continue

    const resultEntries = group.turnMessages
      .map((message, index) => ({ message, index }))
      .filter((entry) => isResultRecord(entry.message))
    if (resultEntries.length === 0) continue
    if (resultEntries.length !== 1) return invalid('duplicate-result')

    const resultEntry = resultEntries[0]!
    if (resultEntry.index !== group.turnMessages.length - 1) return invalid('non-terminal-result')
    associatedResults.add(resultEntry.message)

    const mainlineAssistants = group.assistantMessages.filter(message => message.parent_tool_use_id === null)
    const lastMainlineAssistant = mainlineAssistants.at(-1)
    if (!lastMainlineAssistant || !isIndexKey(lastMainlineAssistant.uuid)) {
      return invalid('missing-mainline-assistant-id')
    }

    const assistantEventId = lastMainlineAssistant.uuid
    if (assistantIds.has(assistantEventId)) return invalid('duplicate-assistant-id')
    assistantIds.add(assistantEventId)

    if (!hasConsistentSession(group.turnMessages)) return invalid('session-mismatch')

    const footer = parseResultFooter(resultEntry.message)
    if (!footer) return invalid('malformed-result')

    completedTurns += 1
    if (completedTurns > MAX_COMPLETED_TURNS) return invalid('history-limit-exceeded')
    footers[assistantEventId] = footer
  }

  if (associatedResults.size !== allResults.length) return invalid('unassociated-result')

  return Object.freeze({
    status: 'ready',
    byAssistantEventId: Object.freeze(footers),
  })
}

function parseResultFooter(message: SDKMessage): ClaudePresentationSDKFooter | null {
  if (!isPlainRecord(message)
    || message.type !== 'result'
    || typeof message.subtype !== 'string'
    || !RESULT_SUBTYPES.has(message.subtype)
    || !isPlainRecord(message.usage)) {
    return null
  }
  if (hasOwn(message, 'parent_tool_use_id') && message.parent_tool_use_id !== null) return null

  const usageRecord = message.usage
  const input = usageRecord.input_tokens
  const output = usageRecord.output_tokens
  const hasCacheRead = hasOwn(usageRecord, 'cache_read_input_tokens')
  const hasCacheCreation = hasOwn(usageRecord, 'cache_creation_input_tokens')
  const cacheRead = hasCacheRead ? usageRecord.cache_read_input_tokens : 0
  const cacheCreation = hasCacheCreation ? usageRecord.cache_creation_input_tokens : 0
  if (![input, output, cacheRead, cacheCreation].every(isNonNegativeSafeInteger)) return null

  const inputTokens = (input as number) + (cacheRead as number) + (cacheCreation as number)
  const totalTokens = inputTokens + (output as number)
  if (!Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(totalTokens)) return null

  const durationMs = hasOwn(message, '_durationMs') ? message._durationMs : undefined
  if (durationMs !== undefined && !isNonNegativeSafeInteger(durationMs)) return null

  const totalCostUsd = hasOwn(message, 'total_cost_usd') ? message.total_cost_usd : undefined
  if (totalCostUsd !== undefined && !isNonNegativeCost(totalCostUsd)) return null

  const modelUsage = parseModelUsage(message.modelUsage, hasOwn(message, 'modelUsage'))
  if (!modelUsage.valid) return null

  const usage: AgentEventUsage = {
    inputTokens,
    outputTokens: output as number,
    ...(hasCacheRead ? { cacheReadTokens: cacheRead as number } : {}),
    ...(hasCacheCreation ? { cacheCreationTokens: cacheCreation as number } : {}),
    ...(totalCostUsd !== undefined ? { costUsd: totalCostUsd } : {}),
    ...(modelUsage.contextWindow !== undefined ? { contextWindow: modelUsage.contextWindow } : {}),
  }

  return Object.freeze({
    ...(durationMs !== undefined ? { durationMs } : {}),
    usage: Object.freeze(usage),
  })
}

function parseModelUsage(
  value: unknown,
  present: boolean,
): { readonly valid: boolean; readonly contextWindow?: number } {
  if (!present) return { valid: true }
  if (!isPlainRecord(value)) return { valid: false }

  const entries = Object.entries(value)
  if (entries.length > MAX_MODEL_USAGE_ENTRIES) return { valid: false }

  let contextWindow: number | undefined
  for (const [modelId, rawInfo] of entries) {
    if (!isIdentifier(modelId) || isUnsafeKey(modelId) || !isPlainRecord(rawInfo)) {
      return { valid: false }
    }

    for (const [key, rawValue] of Object.entries(rawInfo)) {
      if (MODEL_USAGE_INTEGER_FIELDS.has(key)) {
        if (!isNonNegativeSafeInteger(rawValue)) return { valid: false }
        if ((key === 'contextWindow' || key === 'maxOutputTokens') && rawValue === 0) {
          return { valid: false }
        }
        if (key === 'contextWindow' && (contextWindow === undefined || rawValue > contextWindow)) {
          contextWindow = rawValue
        }
        continue
      }

      if (MODEL_USAGE_NUMBER_FIELDS.has(key)) {
        if (!isNonNegativeCost(rawValue)) return { valid: false }
        continue
      }

      return { valid: false }
    }
  }

  return contextWindow === undefined
    ? { valid: true }
    : { valid: true, contextWindow }
}

function hasConsistentSession(messages: readonly SDKMessage[]): boolean {
  let sessionId: string | undefined
  for (const message of messages) {
    if (!isPlainRecord(message) || !hasOwn(message, 'session_id')) continue
    if (!isIdentifier(message.session_id)) return false
    if (sessionId !== undefined && sessionId !== message.session_id) return false
    sessionId = message.session_id
  }
  return true
}

function cloneSafeHistory(messages: readonly SDKMessage[]): SDKMessage[] | null {
  if (!isSafeCloneableDataGraph(messages)) return null
  try {
    const clone: unknown = structuredClone(messages)
    return Array.isArray(clone) ? clone as SDKMessage[] : null
  } catch {
    return null
  }
}

function isSafeCloneableDataGraph(value: unknown): boolean {
  const visiting = new Set<object>()
  const visited = new Set<object>()
  const budget = { remaining: MAX_GRAPH_NODES }

  const inspect = (current: unknown, depth: number): boolean => {
    if (depth > MAX_GRAPH_DEPTH || budget.remaining <= 0) return false
    budget.remaining -= 1

    if (current === null || current === undefined) return true
    if (typeof current === 'string' || typeof current === 'boolean') return true
    if (typeof current === 'number') return Number.isFinite(current)
    if (typeof current !== 'object') return false
    if (visiting.has(current)) return false
    if (visited.has(current)) return true

    visiting.add(current)
    try {
      const array = Array.isArray(current)
      const prototype = Object.getPrototypeOf(current)
      if (array ? prototype !== Array.prototype : (prototype !== Object.prototype && prototype !== null)) {
        return false
      }

      const descriptors = Object.getOwnPropertyDescriptors(current)
      const keys = Reflect.ownKeys(descriptors)
      if (keys.length > MAX_CONTAINER_SIZE || keys.some(key => typeof key !== 'string')) return false

      if (array) {
        const lengthDescriptor = Reflect.get(descriptors, 'length') as PropertyDescriptor | undefined
        const length = lengthDescriptor && 'value' in lengthDescriptor ? lengthDescriptor.value : undefined
        if (!Number.isSafeInteger(length) || length < 0 || length > MAX_CONTAINER_SIZE) return false
        if (keys.length !== length + 1) return false

        for (let index = 0; index < length; index += 1) {
          const descriptor = Reflect.get(descriptors, String(index)) as PropertyDescriptor | undefined
          if (!descriptor?.enumerable || !('value' in descriptor) || !inspect(descriptor.value, depth + 1)) {
            return false
          }
        }
      } else {
        for (const key of keys) {
          if (typeof key !== 'string' || isUnsafeKey(key)) return false
          const descriptor = Reflect.get(descriptors, key) as PropertyDescriptor | undefined
          if (!descriptor?.enumerable || !('value' in descriptor) || !inspect(descriptor.value, depth + 1)) {
            return false
          }
        }
      }
    } catch {
      return false
    } finally {
      visiting.delete(current)
    }

    visited.add(current)
    return true
  }

  return inspect(value, 0)
}

function isResultRecord(message: SDKMessage): boolean {
  return isPlainRecord(message) && message.type === 'result'
}

function isPlainRecord(value: unknown): value is DataRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasOwn(value: DataRecord, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_ID_LENGTH
    && value === value.trim()
    && !/[\s\x00-\x1f\x7f]/u.test(value)
    && hasWellFormedUnicode(value)
}

function isIndexKey(value: unknown): value is string {
  return isIdentifier(value) && !isUnsafeKey(value)
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isNonNegativeCost(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isFinite(value)
    && value >= 0
    && value <= MAX_COST_USD
}

function isUnsafeKey(key: string): boolean {
  return key === '__proto__' || key === 'constructor' || key === 'prototype'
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

function invalid(reason: ClaudePresentationSDKFooterFailureReason): ClaudePresentationSDKFooterIndex {
  return Object.freeze({
    status: 'invalid',
    reason,
    byAssistantEventId: EMPTY_FOOTER_INDEX,
  })
}
