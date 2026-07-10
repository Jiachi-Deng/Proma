import type { SDKMessage } from '@proma/shared'

const MAX_CONTAINER_SIZE = 50_000
const MAX_GRAPH_DEPTH = 256
const MAX_GRAPH_NODES = 100_000
const MAX_ID_LENGTH = 256
const MAX_PATH_LENGTH = 4_096
const MAX_TEXT_LENGTH = 2 * 1024 * 1024

// Keep this local to avoid coupling the Phase 5 boundary to renderer components.
// TaskCreate/TaskUpdate/TodoWrite feed TaskProgressCard; Agent/Task need the
// dedicated sub-agent transcript, metadata, and result treatment.
const SDK_ONLY_TASK_TOOL_NAMES = new Set([
  'Agent',
  'Task',
  'TaskCreate',
  'TaskUpdate',
  'TodoWrite',
])

const FILE_TOOL_NAMES = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
const RESULT_SUBTYPES = new Set([
  'success',
  'error',
  'error_max_turns',
  'error_max_budget_usd',
  'error_during_execution',
])

type DataRecord = Record<string, unknown>

/**
 * Returns true unless the complete SDK history can be rendered from the
 * current AgentPresentationItem contract without dropping SDK-only behavior.
 */
export function shouldFallbackToSDKHistory(messages: readonly SDKMessage[]): boolean {
  // Descriptor inspection rejects accessors before structuredClone is used.
  // structuredClone then gives the browser renderer a Node-free Proxy check.
  if (!isSafeCloneableDataGraph(messages) || !Array.isArray(messages)) return true
  if (messages.length === 0) return false

  for (const message of messages) {
    if (!isPlainRecord(message) || envelopeNeedsSDK(message)) return true

    switch (message.type) {
      case 'assistant':
        if (assistantNeedsSDK(message)) return true
        break
      case 'user':
        if (userNeedsSDK(message)) return true
        break
      case 'result':
        if (resultNeedsSDK(message)) return true
        break
      case 'tool_progress':
        if (toolProgressNeedsSDK(message)) return true
        break
      case 'system':
      default:
        // Includes compact/task/status notifications, prompt suggestions,
        // tool summaries, and future provider message kinds.
        return true
    }
  }

  return false
}

function envelopeNeedsSDK(message: DataRecord): boolean {
  if (hasOwn(message, '_createdAt') && !isNonNegativeSafeInteger(message._createdAt)) return true
  if (hasOwn(message, 'session_id') && !isIdentifier(message.session_id)) return true
  if (hasOwn(message, 'uuid') && !isIdentifier(message.uuid)) return true
  if (hasOwn(message, 'parent_tool_use_id')
    && message.parent_tool_use_id !== null
    && !isIdentifier(message.parent_tool_use_id)) {
    return true
  }
  return false
}

function assistantNeedsSDK(message: DataRecord): boolean {
  if (!hasOwn(message, 'parent_tool_use_id') || message.parent_tool_use_id !== null) return true
  if (hasOwn(message, 'error') && message.error !== undefined && message.error !== null) return true

  const envelope = message.message
  if (!isPlainRecord(envelope) || !isDenseArray(envelope.content)) return true

  for (const value of envelope.content) {
    if (!isPlainRecord(value)) return true

    switch (value.type) {
      case 'text':
        if (!hasExactKeys(value, ['type', 'text']) || !isPresentationText(value.text)) return true
        break
      case 'thinking':
        if (!hasExactKeys(value, ['type', 'thinking'], ['signature'])
          || !isPresentationText(value.thinking)
          || (hasOwn(value, 'signature') && typeof value.signature !== 'string')) {
          return true
        }
        break
      case 'tool_use':
        if (toolUseNeedsSDK(value)) return true
        break
      default:
        return true
    }
  }

  return false
}

function toolUseNeedsSDK(block: DataRecord): boolean {
  if (!hasExactKeys(block, ['type', 'id', 'name', 'input'])) return true
  if (!isIdentifier(block.id) || !isToolName(block.name)) return true
  if (SDK_ONLY_TASK_TOOL_NAMES.has(block.name)) return true
  if (!isPlainRecord(block.input) || !isPresentationJson(block.input)) return true

  if (FILE_TOOL_NAMES.has(block.name)) {
    const path = block.name === 'NotebookEdit'
      ? block.input.notebook_path
      : (block.input.file_path ?? block.input.filePath ?? block.input.path)
    if (!isPresentationPath(path)) return true
    if (hasOwn(block.input, 'unified_diff') && !isPresentationText(block.input.unified_diff)) return true
  }

  return false
}

function userNeedsSDK(message: DataRecord): boolean {
  if (!hasOwn(message, 'parent_tool_use_id') || message.parent_tool_use_id !== null) return true
  if (hasOwn(message, 'isSynthetic') && typeof message.isSynthetic !== 'boolean') return true
  if (message.isSynthetic === true) return true

  const envelope = message.message
  if (!isPlainRecord(envelope) || !isDenseArray(envelope.content)) return true

  for (const value of envelope.content) {
    if (!isPlainRecord(value)) return true

    if (value.type === 'text') {
      if (!hasExactKeys(value, ['type', 'text']) || !isPresentationText(value.text)) return true
      continue
    }

    if (value.type !== 'tool_result'
      || !hasExactKeys(value, ['type', 'tool_use_id'], ['content', 'is_error'])
      || !isIdentifier(value.tool_use_id)
      || (hasOwn(value, 'is_error') && typeof value.is_error !== 'boolean')) {
      return true
    }

    if (hasOwn(value, 'content')) {
      if (!isPresentationJson(value.content) || containsNonTextContentBlock(value.content)) return true
    }
  }

  return false
}

function resultNeedsSDK(message: DataRecord): boolean {
  if (typeof message.subtype !== 'string' || !RESULT_SUBTYPES.has(message.subtype)) return true
  if (!isPlainRecord(message.usage)) return true

  const usage = message.usage
  const input = usage.input_tokens
  const output = usage.output_tokens
  const cacheRead = hasOwn(usage, 'cache_read_input_tokens') ? usage.cache_read_input_tokens : 0
  const cacheCreate = hasOwn(usage, 'cache_creation_input_tokens') ? usage.cache_creation_input_tokens : 0
  if (![input, output, cacheRead, cacheCreate].every(isNonNegativeSafeInteger)) return true
  if (!Number.isSafeInteger((input as number) + (cacheRead as number) + (cacheCreate as number))) return true
  if (!Number.isSafeInteger(
    (input as number) + (output as number) + (cacheRead as number) + (cacheCreate as number),
  )) return true

  // These fields are visible in the current SDK footer but are not represented
  // by AgentPresentationUsageItem yet.
  if (hasOwn(message, '_durationMs')
    || hasOwn(message, 'total_cost_usd')
    || hasOwn(message, 'modelUsage')) {
    return true
  }

  if (optionalArrayHasSDKOnlyContent(message, 'errors')) return true
  if (optionalStringHasSDKOnlyContent(message, 'terminal_reason')) return true
  if (optionalArrayHasSDKOnlyContent(message, 'background_tasks')) return true
  if (optionalArrayHasSDKOnlyContent(message, 'session_crons')) return true

  return false
}

function toolProgressNeedsSDK(message: DataRecord): boolean {
  if (!isIdentifier(message.tool_use_id) || !isToolName(message.tool_name)) return true
  if (!hasOwn(message, 'parent_tool_use_id') || message.parent_tool_use_id !== null) return true
  if (hasOwn(message, 'task_id')) return true

  if (hasOwn(message, 'elapsed_time_seconds')) {
    const elapsed = message.elapsed_time_seconds
    if (typeof elapsed !== 'number' || !Number.isFinite(elapsed) || elapsed < 0) return true
  }

  return false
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

  if (!inspect(value, 0)) return false
  try {
    structuredClone(value)
    return true
  } catch {
    return false
  }
}

function isPresentationJson(value: unknown, depth = 0): boolean {
  if (depth > MAX_GRAPH_DEPTH) return false
  if (value === null || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'string') return isPresentationText(value)
  if (Array.isArray(value)) return value.every(child => isPresentationJson(child, depth + 1))
  if (!isPlainRecord(value)) return false
  return Object.entries(value).every(([key, child]) => (
    !isUnsafeKey(key) && isPresentationJson(child, depth + 1)
  ))
}

function containsNonTextContentBlock(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsNonTextContentBlock)
  if (!isPlainRecord(value)) return false

  if (hasOwn(value, 'type')) {
    return value.type !== 'text'
      || !hasExactKeys(value, ['type', 'text'])
      || !isPresentationText(value.text)
  }

  return Object.values(value).some(containsNonTextContentBlock)
}

function isDenseArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value) || value.length > MAX_CONTAINER_SIZE) return false
  return Object.keys(value).length === value.length
}

function isPlainRecord(value: unknown): value is DataRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasExactKeys(
  value: DataRecord,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(value)
  const allowed = new Set([...required, ...optional])
  return required.every(key => hasOwn(value, key)) && keys.every(key => allowed.has(key))
}

function hasOwn(value: DataRecord, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function hasNonEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0
}

function optionalArrayHasSDKOnlyContent(message: DataRecord, key: string): boolean {
  if (!hasOwn(message, key)) return false
  const value = message[key]
  return !Array.isArray(value) || hasNonEmptyArray(value)
}

function optionalStringHasSDKOnlyContent(message: DataRecord, key: string): boolean {
  if (!hasOwn(message, key)) return false
  const value = message[key]
  return typeof value !== 'string' || value.length > 0
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_ID_LENGTH
    && value === value.trim()
    && !/[\s\x00-\x1f\x7f]/u.test(value)
    && hasWellFormedUnicode(value)
}

function isToolName(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_ID_LENGTH
    && value === value.trim()
    && !/[\x00-\x1f\x7f]/u.test(value)
    && hasWellFormedUnicode(value)
}

function isPresentationText(value: unknown): value is string {
  return typeof value === 'string'
    && value.length <= MAX_TEXT_LENGTH
    && hasWellFormedUnicode(value)
}

function isPresentationPath(value: unknown): value is string {
  if (typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_PATH_LENGTH
    || value !== value.trim()
    || /[\x00-\x1f\x7f]/u.test(value)) {
    return false
  }

  const normalized = value.replace(/\\/g, '/')
  if (/^[A-Za-z]:/.test(normalized) && !/^[A-Za-z]:\//.test(normalized)) return false

  let remainder = normalized
  if (normalized.startsWith('//')) {
    const segments = normalized.slice(2).split('/')
    return segments.length >= 2 && segments.every(isValidPathSegment)
  }
  if (/^[A-Za-z]:\//.test(normalized)) remainder = normalized.slice(3)
  else if (normalized.startsWith('/')) remainder = normalized.slice(1)

  if (remainder.length === 0) return normalized === '/' || /^[A-Za-z]:\/$/.test(normalized)
  return remainder.split('/').every(isValidPathSegment)
}

function isValidPathSegment(segment: string): boolean {
  return segment.length > 0 && segment !== '.' && segment !== '..'
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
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
