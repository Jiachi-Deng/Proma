import { types as nodeUtilTypes } from 'node:util'
import {
  AGENT_PRESENTATION_PROJECTION_VERSION,
  AGENT_PRESENTATION_SCHEMA_VERSION,
  isAgentPresentationItem,
  type AgentPresentationFileChange,
  type AgentPresentationFileChangeItem,
  type AgentPresentationItem,
  type AgentPresentationItemBase,
  type AgentPresentationJsonValue,
  type AgentPresentationMessageItem,
  type AgentPresentationProgressState,
  type AgentPresentationReasoningItem,
  type AgentPresentationSource,
  type AgentPresentationStatusItem,
  type AgentPresentationTokenSnapshot,
  type AgentPresentationToolCategory,
  type AgentPresentationToolItem,
  type AgentPresentationUsageItem,
  type AgentRuntimeEvent,
} from '@proma/shared'
import { createAgentPresentationId } from './presentation-id'

const MAX_TRACKED_ITEMS = 256
const MAX_TRACKED_TURNS = 128
const MAX_TRACKED_RUNS = 64
const MAX_TEXT_LENGTH = 2 * 1024 * 1024
const MAX_PATH_LENGTH = 4_096
const MAX_JSON_DEPTH = 256
const MAX_JSON_NODES = 100_000
const MAX_CONTAINER_ENTRIES = 50_000

const JSON_INVALID = Symbol('invalid-json')

type DataRecord = ReadonlyMap<string, unknown>

interface RuntimeEventSnapshot {
  readonly schemaVersion: 1
  readonly eventId: string
  readonly runId: string
  readonly sequence: number
  readonly runtime: 'codex-app-server'
  readonly sessionId: string
  readonly providerSessionId?: string
  readonly turnId?: string
  readonly itemId?: string
  readonly type: string
  readonly timestamp: number
  readonly payload: unknown
}

interface JsonBudget {
  remainingNodes: number
}

interface TextItemState {
  readonly kind: 'message'
  readonly sequence: number
  readonly completed: boolean
  readonly text: string
}

interface ReasoningItemState {
  readonly kind: 'reasoning'
  readonly sequence: number
  readonly completed: boolean
  readonly summaryText: string
  readonly rawText: string
}

type ToolProviderType = 'commandExecution' | 'webSearch' | 'mcpToolCall'

interface ToolItemState {
  readonly kind: 'tool'
  readonly sequence: number
  readonly completed: boolean
  readonly providerType: ToolProviderType
  readonly category: AgentPresentationToolCategory
  readonly name: string
  readonly identity: string
  readonly input: AgentPresentationJsonValue
  readonly progressText: string
}

interface FileItemState {
  readonly kind: 'fileChange'
  readonly sequence: number
  readonly completed: boolean
  readonly changes: readonly AgentPresentationFileChange[]
}

type ItemState = TextItemState | ReasoningItemState | ToolItemState | FileItemState

interface StoredUsage {
  readonly sequence: number
  readonly total: AgentPresentationTokenSnapshot
  readonly last: AgentPresentationTokenSnapshot
  readonly modelContextWindow?: number
}

interface TurnState {
  readonly statusSequence?: number
  readonly completed: boolean
  readonly usage?: StoredUsage
}

interface RunState {
  readonly statusSequence?: number
  readonly terminal: boolean
  readonly userMessageSequence?: number
}

interface ParsedToolStart {
  readonly providerType: ToolProviderType
  readonly category: AgentPresentationToolCategory
  readonly name: string
  readonly identity: string
  readonly input: AgentPresentationJsonValue
}

interface ParsedToolCompletion {
  readonly state: AgentPresentationProgressState
  readonly output: AgentPresentationJsonValue
  readonly isError: boolean
}

const COMMAND_ITEM_KEYS = [
  'type',
  'id',
  'command',
  'cwd',
  'processId',
  'source',
  'status',
  'commandActions',
  'aggregatedOutput',
  'exitCode',
  'durationMs',
] as const

const MCP_ITEM_KEYS = [
  'type',
  'id',
  'server',
  'tool',
  'status',
  'arguments',
  'mcpAppResourceUri',
  'pluginId',
  'result',
  'error',
  'durationMs',
] as const

const TURN_KEYS = [
  'id',
  'items',
  'itemsView',
  'status',
  'error',
  'startedAt',
  'completedAt',
  'durationMs',
] as const

function snapshotRecord(value: unknown): DataRecord | null {
  try {
    if (
      typeof value !== 'object'
      || value === null
      || Array.isArray(value)
      || nodeUtilTypes.isProxy(value)
    ) return null

    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null

    const descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<
      PropertyKey,
      PropertyDescriptor | undefined
    >
    const keys = Reflect.ownKeys(descriptors)
    if (
      keys.length > MAX_CONTAINER_ENTRIES
      || keys.some(key => typeof key !== 'string')
    ) return null

    const snapshot = new Map<string, unknown>()
    for (const key of keys) {
      if (typeof key !== 'string') return null
      const descriptor = descriptors[key]
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null
      snapshot.set(key, descriptor.value)
    }
    return snapshot
  } catch {
    return null
  }
}

function snapshotArray(value: unknown): readonly unknown[] | null {
  try {
    if (
      !Array.isArray(value)
      || nodeUtilTypes.isProxy(value)
      || Object.getPrototypeOf(value) !== Array.prototype
    ) return null

    const descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<
      PropertyKey,
      PropertyDescriptor | undefined
    >
    const keys = Reflect.ownKeys(descriptors)
    if (keys.some(key => typeof key !== 'string')) return null

    const lengthDescriptor = descriptors.length
    const length = lengthDescriptor && 'value' in lengthDescriptor
      ? lengthDescriptor.value
      : undefined
    if (
      typeof length !== 'number'
      || !Number.isSafeInteger(length)
      || length < 0
      || length > MAX_CONTAINER_ENTRIES
      || keys.length !== length + 1
    ) return null

    const snapshot: unknown[] = []
    for (let index = 0; index < length; index += 1) {
      const descriptor = descriptors[String(index)]
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null
      snapshot.push(descriptor.value)
    }

    return keys.every(key => (
      key === 'length'
      || (typeof key === 'string'
        && /^\d+$/.test(key)
        && Number(key) < length
        && String(Number(key)) === key)
    ))
      ? snapshot
      : null
  } catch {
    return null
  }
}

function hasExactKeys(
  value: DataRecord,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional])
  return required.every(key => value.has(key))
    && value.size >= required.length
    && value.size <= required.length + optional.length
    && [...value.keys()].every(key => allowed.has(key))
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 256
    && value === value.trim()
    && !/[\s\u0000-\u001f\u007f]/u.test(value)
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TEXT_LENGTH
}

function isNonEmptyText(value: unknown, maxLength = MAX_TEXT_LENGTH): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= maxLength
    && value.trim().length > 0
    && !value.includes('\u0000')
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isNullableText(value: unknown): value is string | null {
  return value === null || isText(value)
}

function isNullableInteger(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value))
}

function isNullableNonNegativeInteger(value: unknown): value is number | null {
  return value === null || isNonNegativeInteger(value)
}

function isPath(value: unknown): value is string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_PATH_LENGTH
    || value !== value.trim()
    || /[\u0000-\u001f\u007f]/u.test(value)
  ) return false

  const normalized = value.replace(/\\/g, '/')
  if (/^[A-Za-z]:/.test(normalized) && !/^[A-Za-z]:\//.test(normalized)) return false

  let remainder = normalized
  if (normalized.startsWith('//')) {
    const uncSegments = normalized.slice(2).split('/')
    return uncSegments.length >= 2
      && uncSegments.every(segment => segment.length > 0 && segment !== '.' && segment !== '..')
  }
  if (/^[A-Za-z]:\//.test(normalized)) remainder = normalized.slice(3)
  else if (normalized.startsWith('/')) remainder = normalized.slice(1)

  if (remainder.length === 0) return normalized === '/' || /^[A-Za-z]:\/$/.test(normalized)
  return remainder.split('/').every(segment => (
    segment.length > 0 && segment !== '.' && segment !== '..'
  ))
}

function cloneJsonValue(
  value: unknown,
  ancestors = new Set<object>(),
  depth = 0,
  budget: JsonBudget = { remainingNodes: MAX_JSON_NODES },
): AgentPresentationJsonValue | typeof JSON_INVALID {
  if (depth > MAX_JSON_DEPTH || budget.remainingNodes <= 0) return JSON_INVALID
  budget.remainingNodes -= 1

  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'string') return isText(value) ? value : JSON_INVALID
  if (typeof value === 'number') return Number.isFinite(value) ? value : JSON_INVALID
  if (typeof value !== 'object' || ancestors.has(value)) return JSON_INVALID

  const array = Array.isArray(value) ? snapshotArray(value) : null
  const record = array === null && !Array.isArray(value) ? snapshotRecord(value) : null
  if (array === null && record === null) return JSON_INVALID

  ancestors.add(value)
  try {
    if (array) {
      const result: AgentPresentationJsonValue[] = []
      for (const entry of array) {
        const cloned = cloneJsonValue(entry, ancestors, depth + 1, budget)
        if (cloned === JSON_INVALID) return JSON_INVALID
        result.push(cloned)
      }
      return result
    }

    const result: Record<string, AgentPresentationJsonValue> = {}
    for (const key of [...record!.keys()].sort()) {
      if (!isText(key)) return JSON_INVALID
      const cloned = cloneJsonValue(record!.get(key), ancestors, depth + 1, budget)
      if (cloned === JSON_INVALID) return JSON_INVALID
      Object.defineProperty(result, key, {
        value: cloned,
        enumerable: true,
        configurable: true,
        writable: true,
      })
    }
    return result
  } finally {
    ancestors.delete(value)
  }
}

function isSafeJson(value: unknown): boolean {
  return cloneJsonValue(value) !== JSON_INVALID
}

function snapshotRuntimeEvent(value: unknown): RuntimeEventSnapshot | undefined {
  const event = snapshotRecord(value)
  if (!event || !hasExactKeys(event, [
    'schemaVersion',
    'eventId',
    'runId',
    'sequence',
    'runtime',
    'sessionId',
    'type',
    'timestamp',
    'payload',
  ], [
    'providerSessionId',
    'turnId',
    'itemId',
  ])) return undefined

  if (
    event.get('schemaVersion') !== 1
    || event.get('runtime') !== 'codex-app-server'
    || !isIdentifier(event.get('eventId'))
    || !isIdentifier(event.get('runId'))
    || !isPositiveInteger(event.get('sequence'))
    || !isIdentifier(event.get('sessionId'))
    || !isIdentifier(event.get('type'))
    || !isNonNegativeInteger(event.get('timestamp'))
  ) return undefined

  for (const key of ['providerSessionId', 'turnId', 'itemId']) {
    if (event.has(key) && !isIdentifier(event.get(key))) return undefined
  }

  return {
    schemaVersion: 1,
    eventId: event.get('eventId') as string,
    runId: event.get('runId') as string,
    sequence: event.get('sequence') as number,
    runtime: 'codex-app-server',
    sessionId: event.get('sessionId') as string,
    ...(event.has('providerSessionId')
      ? { providerSessionId: event.get('providerSessionId') as string }
      : {}),
    ...(event.has('turnId') ? { turnId: event.get('turnId') as string } : {}),
    ...(event.has('itemId') ? { itemId: event.get('itemId') as string } : {}),
    type: event.get('type') as string,
    timestamp: event.get('timestamp') as number,
    payload: event.get('payload'),
  }
}

function providerParams(
  event: RuntimeEventSnapshot,
  expectedMethod: string,
): DataRecord | undefined {
  const payload = snapshotRecord(event.payload)
  if (
    !payload
    || !hasExactKeys(payload, ['method', 'params'])
    || payload.get('method') !== expectedMethod
  ) return undefined
  return snapshotRecord(payload.get('params')) ?? undefined
}

function isCorrelatedThread(
  event: RuntimeEventSnapshot,
  params: DataRecord,
): boolean {
  const threadId = params.get('threadId')
  return isIdentifier(threadId) && event.providerSessionId === threadId
}

function isCorrelatedTurn(
  event: RuntimeEventSnapshot,
  params: DataRecord,
  turnId: unknown = params.get('turnId'),
): turnId is string {
  return isCorrelatedThread(event, params)
    && isIdentifier(turnId)
    && event.turnId === turnId
    && event.itemId === undefined
}

function isCorrelatedItem(
  event: RuntimeEventSnapshot,
  params: DataRecord,
  itemId: unknown = params.get('itemId'),
): itemId is string {
  return isCorrelatedThread(event, params)
    && isIdentifier(params.get('turnId'))
    && event.turnId === params.get('turnId')
    && isIdentifier(itemId)
    && event.itemId === itemId
}

function sourceFrom(event: RuntimeEventSnapshot): AgentPresentationSource {
  return {
    runtime: event.runtime,
    sessionId: event.sessionId,
    runId: event.runId,
    ...(event.providerSessionId === undefined
      ? {}
      : { providerSessionId: event.providerSessionId }),
    ...(event.turnId === undefined ? {} : { turnId: event.turnId }),
    ...(event.itemId === undefined ? {} : { itemId: event.itemId }),
    eventId: event.eventId,
    sequence: event.sequence,
  }
}

function itemBase(
  event: RuntimeEventSnapshot,
  id: string,
  kind: AgentPresentationItem['kind'],
  durability: AgentPresentationItem['durability'],
): AgentPresentationItemBase {
  return {
    schemaVersion: AGENT_PRESENTATION_SCHEMA_VERSION,
    projectionVersion: AGENT_PRESENTATION_PROJECTION_VERSION,
    id,
    kind,
    durability,
    timestamp: event.timestamp,
    source: sourceFrom(event),
  }
}

function verified(items: readonly AgentPresentationItem[]): AgentPresentationItem[] {
  return items.every(isAgentPresentationItem) ? [...items] : []
}

function setBounded<Key, Value>(
  map: Map<Key, Value>,
  key: Key,
  value: Value,
  limit: number,
): void {
  if (!map.has(key) && map.size >= limit) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

function safeStringArray(
  value: unknown,
  separatorLength = 0,
): readonly string[] | undefined {
  const array = snapshotArray(value)
  if (!array || !isNonNegativeInteger(separatorLength)) return undefined

  let remainingText = MAX_TEXT_LENGTH
  for (let index = 0; index < array.length; index += 1) {
    const part = array[index]
    if (!isText(part)) return undefined
    const separatorBudget = index === 0 ? 0 : separatorLength
    if (
      separatorBudget > remainingText
      || part.length > remainingText - separatorBudget
    ) return undefined
    remainingText -= separatorBudget + part.length
  }
  return array as readonly string[]
}

function joinText(parts: readonly string[]): string | undefined {
  const bounded = safeStringArray(parts, 2)
  return bounded && bounded.length > 0 ? bounded.join('\n\n') : undefined
}

function nullableStringArray(value: unknown): AgentPresentationJsonValue | typeof JSON_INVALID {
  if (value === null) return null
  const parts = safeStringArray(value)
  return parts ? [...parts] : JSON_INVALID
}

function webSearchAction(value: unknown): AgentPresentationJsonValue | typeof JSON_INVALID {
  if (value === null) return null
  const action = snapshotRecord(value)
  if (!action) return JSON_INVALID

  switch (action.get('type')) {
    case 'search': {
      if (!hasExactKeys(action, ['type', 'query', 'queries'])) return JSON_INVALID
      const query = action.get('query')
      const queries = nullableStringArray(action.get('queries'))
      if ((query !== null && !isText(query)) || queries === JSON_INVALID) return JSON_INVALID
      return { type: 'search', query: query as string | null, queries }
    }
    case 'openPage': {
      if (!hasExactKeys(action, ['type', 'url'])) return JSON_INVALID
      const url = action.get('url')
      return url === null || isText(url)
        ? { type: 'openPage', url: url as string | null }
        : JSON_INVALID
    }
    case 'findInPage': {
      if (!hasExactKeys(action, ['type', 'url', 'pattern'])) return JSON_INVALID
      const url = action.get('url')
      const pattern = action.get('pattern')
      return (url === null || isText(url)) && (pattern === null || isText(pattern))
        ? { type: 'findInPage', url: url as string | null, pattern: pattern as string | null }
        : JSON_INVALID
    }
    case 'other':
      return hasExactKeys(action, ['type']) ? { type: 'other' } : JSON_INVALID
    default:
      return JSON_INVALID
  }
}

function validateCommandOptionalFields(item: DataRecord): boolean {
  return (!item.has('processId') || isNullableText(item.get('processId')))
    && (!item.has('source') || isSafeJson(item.get('source')))
    && (!item.has('commandActions') || snapshotArray(item.get('commandActions')) !== null
      && isSafeJson(item.get('commandActions')))
    && (!item.has('aggregatedOutput') || isNullableText(item.get('aggregatedOutput')))
    && (!item.has('exitCode') || isNullableInteger(item.get('exitCode')))
    && (!item.has('durationMs') || isNullableNonNegativeInteger(item.get('durationMs')))
}

function validateMcpOptionalFields(item: DataRecord): boolean {
  return (!item.has('mcpAppResourceUri') || isText(item.get('mcpAppResourceUri')))
    && (!item.has('pluginId') || isNullableText(item.get('pluginId')))
    && (!item.has('result') || isSafeJson(item.get('result')))
    && (!item.has('error') || isSafeJson(item.get('error')))
    && (!item.has('durationMs') || isNullableNonNegativeInteger(item.get('durationMs')))
}

function parseToolStart(rawItem: unknown): ParsedToolStart | undefined {
  const item = snapshotRecord(rawItem)
  if (!item || cloneJsonValue(rawItem) === JSON_INVALID) return undefined

  if (item.get('type') === 'commandExecution') {
    if (
      !hasExactKeys(item, ['type', 'id', 'command', 'cwd', 'status'], COMMAND_ITEM_KEYS)
      || !isIdentifier(item.get('id'))
      || !isNonEmptyText(item.get('command'))
      || !isNonEmptyText(item.get('cwd'), MAX_PATH_LENGTH)
      || item.get('status') !== 'inProgress'
      || !validateCommandOptionalFields(item)
    ) return undefined

    return {
      providerType: 'commandExecution',
      category: 'command',
      name: 'Bash',
      identity: 'commandExecution',
      input: {
        command: item.get('command') as string,
        cwd: item.get('cwd') as string,
      },
    }
  }

  if (item.get('type') === 'webSearch') {
    if (
      !hasExactKeys(item, ['type', 'id', 'query', 'action'])
      || !isIdentifier(item.get('id'))
      || !isNonEmptyText(item.get('query'))
      || webSearchAction(item.get('action')) === JSON_INVALID
    ) return undefined
    const query = item.get('query') as string
    return {
      providerType: 'webSearch',
      category: 'webSearch',
      name: 'WebSearch',
      identity: query,
      input: { query },
    }
  }

  if (item.get('type') !== 'mcpToolCall') return undefined
  if (
    !hasExactKeys(item, ['type', 'id', 'server', 'tool', 'status', 'arguments'], MCP_ITEM_KEYS)
    || !isIdentifier(item.get('id'))
    || !isIdentifier(item.get('server'))
    || !isIdentifier(item.get('tool'))
    || item.get('status') !== 'inProgress'
    || !validateMcpOptionalFields(item)
  ) return undefined

  const input = cloneJsonValue(item.get('arguments'))
  if (input === JSON_INVALID) return undefined
  const server = item.get('server') as string
  const tool = item.get('tool') as string
  return {
    providerType: 'mcpToolCall',
    category: 'mcp',
    name: server + '.' + tool,
    identity: server + '\u0000' + tool,
    input,
  }
}

function parseToolCompletion(
  rawItem: unknown,
  started: ToolItemState,
): ParsedToolCompletion | undefined {
  const item = snapshotRecord(rawItem)
  if (!item || cloneJsonValue(rawItem) === JSON_INVALID) return undefined
  if (!isIdentifier(item.get('id')) || item.get('type') !== started.providerType) return undefined

  if (started.providerType === 'commandExecution') {
    if (
      !hasExactKeys(
        item,
        ['type', 'id', 'status', 'aggregatedOutput', 'exitCode'],
        COMMAND_ITEM_KEYS,
      )
      || !validateCommandOptionalFields(item)
    ) return undefined
    const status = item.get('status')
    if (status !== 'completed' && status !== 'failed' && status !== 'declined') return undefined
    const aggregatedOutput = item.get('aggregatedOutput')
    const exitCode = item.get('exitCode')
    if (!isNullableText(aggregatedOutput) || !isNullableInteger(exitCode)) return undefined
    const outputText = aggregatedOutput ?? started.progressText
    return {
      state: status,
      output: {
        status,
        aggregatedOutput: outputText,
        exitCode,
      },
      isError: status !== 'completed' || (exitCode !== null && exitCode !== 0),
    }
  }

  if (started.providerType === 'webSearch') {
    if (!hasExactKeys(item, ['type', 'id', 'query', 'action'])) return undefined
    const query = item.get('query')
    const action = webSearchAction(item.get('action'))
    if (!isNonEmptyText(query) || query !== started.identity || action === JSON_INVALID) {
      return undefined
    }
    return {
      state: 'completed',
      output: { query, action },
      isError: false,
    }
  }

  if (
    !hasExactKeys(
      item,
      ['type', 'id', 'server', 'tool', 'status', 'result', 'error'],
      MCP_ITEM_KEYS,
    )
    || !validateMcpOptionalFields(item)
  ) return undefined
  const server = item.get('server')
  const tool = item.get('tool')
  const status = item.get('status')
  if (
    !isIdentifier(server)
    || !isIdentifier(tool)
    || server + '\u0000' + tool !== started.identity
    || (status !== 'completed' && status !== 'failed')
  ) return undefined

  const result = cloneJsonValue(item.get('result'))
  const error = cloneJsonValue(item.get('error'))
  if (result === JSON_INVALID || error === JSON_INVALID) return undefined
  if (error !== null) {
    const errorRecord = snapshotRecord(item.get('error'))
    if (
      !errorRecord
      || !hasExactKeys(errorRecord, ['message'])
      || !isNonEmptyText(errorRecord.get('message'))
    ) return undefined
  }
  return {
    state: status,
    output: { result, error },
    isError: status === 'failed' || error !== null,
  }
}

function fileChanges(value: unknown): readonly AgentPresentationFileChange[] | undefined {
  const rawChanges = snapshotArray(value)
  if (!rawChanges) return undefined

  const changes: AgentPresentationFileChange[] = []
  let textBudget = MAX_TEXT_LENGTH
  for (const rawChange of rawChanges) {
    const change = snapshotRecord(rawChange)
    const kind = change && snapshotRecord(change.get('kind'))
    if (
      !change
      || !kind
      || !hasExactKeys(change, ['path', 'kind', 'diff'])
      || !isPath(change.get('path'))
      || !isText(change.get('diff'))
    ) return undefined
    const path = change.get('path') as string
    const diff = change.get('diff') as string
    textBudget -= path.length + diff.length
    if (textBudget < 0) return undefined

    if (kind.get('type') === 'add' || kind.get('type') === 'delete') {
      if (!hasExactKeys(kind, ['type'])) return undefined
      changes.push({
        path,
        operation: kind.get('type') === 'add' ? 'create' : 'delete',
        diff,
      })
      continue
    }
    if (
      kind.get('type') !== 'update'
      || !hasExactKeys(kind, ['type', 'move_path'])
    ) return undefined
    const movePath = kind.get('move_path')
    if (movePath !== null && !isPath(movePath)) return undefined
    changes.push(movePath === null
      ? { path, operation: 'update', diff }
      : { path, operation: 'move', diff, movePath })
  }
  return changes
}

function tokenSnapshot(value: unknown): AgentPresentationTokenSnapshot | undefined {
  const snapshot = snapshotRecord(value)
  if (!snapshot || !hasExactKeys(snapshot, [
    'totalTokens',
    'inputTokens',
    'cachedInputTokens',
    'outputTokens',
    'reasoningOutputTokens',
  ])) return undefined
  const values = [...snapshot.values()]
  if (!values.every(isNonNegativeInteger)) return undefined
  if ((snapshot.get('cachedInputTokens') as number) > (snapshot.get('inputTokens') as number)) {
    return undefined
  }
  return {
    totalTokens: snapshot.get('totalTokens') as number,
    inputTokens: snapshot.get('inputTokens') as number,
    cachedInputTokens: snapshot.get('cachedInputTokens') as number,
    outputTokens: snapshot.get('outputTokens') as number,
    reasoningTokens: snapshot.get('reasoningOutputTokens') as number,
  }
}

function usage(value: unknown): Omit<StoredUsage, 'sequence'> | undefined {
  const snapshot = snapshotRecord(value)
  if (!snapshot || !hasExactKeys(snapshot, ['total', 'last', 'modelContextWindow'])) {
    return undefined
  }
  const total = tokenSnapshot(snapshot.get('total'))
  const last = tokenSnapshot(snapshot.get('last'))
  const modelContextWindow = snapshot.get('modelContextWindow')
  if (
    !total
    || !last
    || (modelContextWindow !== null && !isNonNegativeInteger(modelContextWindow))
  ) return undefined
  return {
    total,
    last,
    ...(modelContextWindow === null
      ? {}
      : { modelContextWindow: modelContextWindow as number }),
  }
}

function validateTurn(turn: DataRecord, expectedStatus: string): boolean {
  if (
    !hasExactKeys(turn, ['id', 'status'], TURN_KEYS)
    || !isIdentifier(turn.get('id'))
    || turn.get('status') !== expectedStatus
  ) return false
  if (
    turn.has('items')
    && (snapshotArray(turn.get('items')) === null || !isSafeJson(turn.get('items')))
  ) return false
  if (
    turn.has('itemsView')
    && turn.get('itemsView') !== 'notLoaded'
    && turn.get('itemsView') !== 'summary'
    && turn.get('itemsView') !== 'full'
  ) return false
  for (const key of ['startedAt', 'completedAt', 'durationMs']) {
    if (turn.has(key) && !isNullableNonNegativeInteger(turn.get(key))) return false
  }
  if (!turn.has('error')) return true
  const error = turn.get('error')
  if (error === null) return true
  const record = snapshotRecord(error)
  return !!record
    && hasExactKeys(record, ['message'], ['codexErrorInfo', 'additionalDetails'])
    && isNonEmptyText(record.get('message'))
    && (!record.has('codexErrorInfo') || isSafeJson(record.get('codexErrorInfo')))
    && (!record.has('additionalDetails') || isNullableText(record.get('additionalDetails')))
}

function turnErrorMessage(turn: DataRecord): string | undefined {
  const error = snapshotRecord(turn.get('error'))
  if (!error) return undefined
  const messages = [error.get('message'), error.get('additionalDetails')]
    .filter((entry): entry is string => isNonEmptyText(entry))
  const message = [...new Set(messages)].join('\n')
  return message.length > 0 && message.length <= MAX_TEXT_LENGTH ? message : undefined
}

/** Stateful, bounded projection from canonical Codex runtime facts to renderer-safe items. */
export class CodexPresentationProjector {
  private readonly items = new Map<string, ItemState>()
  private readonly turns = new Map<string, TurnState>()
  private readonly runs = new Map<string, RunState>()

  project(event: AgentRuntimeEvent): AgentPresentationItem[] {
    try {
      const snapshot = snapshotRuntimeEvent(event)
      if (!snapshot || snapshot.type === 'provider.unknown') return []

      switch (snapshot.type) {
        case 'run.started':
        case 'run.completed':
        case 'run.stopped':
        case 'run.failed':
          return this.projectRunStatus(snapshot)
        case 'user.message':
          return this.projectUserMessage(snapshot)
        case 'turn.started':
          return this.projectTurnStarted(snapshot)
        case 'turn.completed':
          return this.projectTurnCompleted(snapshot)
        case 'message.delta':
          return this.projectMessageDelta(snapshot)
        case 'reasoning.delta':
          return this.projectReasoningDelta(snapshot, false)
        case 'reasoning.summary.delta':
          return this.projectReasoningDelta(snapshot, true)
        case 'item.started':
          return this.projectStartedItem(snapshot)
        case 'item.completed':
          return this.projectCompletedItem(snapshot)
        case 'command.output.delta':
          return this.projectCommandProgress(snapshot)
        case 'tool.progress':
          return this.projectMcpProgress(snapshot)
        case 'file_change.patch.updated':
          return this.projectFileProgress(snapshot)
        case 'usage.updated':
          return this.projectUsage(snapshot)
        default:
          return []
      }
    } catch {
      return []
    }
  }

  reset(): void {
    this.items.clear()
    this.turns.clear()
    this.runs.clear()
  }

  hasState(): boolean {
    return this.items.size > 0 || this.turns.size > 0 || this.runs.size > 0
  }

  private projectRunStatus(event: RuntimeEventSnapshot): AgentPresentationItem[] {
    const payload = snapshotRecord(event.payload)
    if (!payload) return []

    const expectedState = event.type.slice('run.'.length)
    const requiresError = event.type === 'run.failed'
    if (
      !hasExactKeys(payload, requiresError ? ['status', 'error'] : ['status'])
      || payload.get('status') !== expectedState
      || (requiresError && !isNonEmptyText(payload.get('error')))
      || event.itemId !== undefined
    ) return []

    const key = this.runKey(event)
    const previous = this.runs.get(key)
    const terminal = event.type !== 'run.started'
    if (
      previous?.terminal
      || (previous?.statusSequence !== undefined && event.sequence <= previous.statusSequence)
      || (event.type === 'run.started' && previous?.statusSequence !== undefined)
    ) return []

    const state = event.type === 'run.started'
      ? 'started'
      : event.type === 'run.completed'
        ? 'completed'
        : event.type === 'run.stopped'
          ? 'stopped'
          : 'failed'
    const item: AgentPresentationStatusItem = {
      ...itemBase(event, this.runPresentationId(event, 'status'), 'status',
        terminal ? 'persistent' : 'transient'),
      kind: 'status',
      scope: 'run',
      state,
      ...(event.type === 'run.failed' ? { message: payload.get('error') as string } : {}),
    }
    const result = verified([item])
    if (result.length === 0) return []

    setBounded(this.runs, key, {
      ...previous,
      statusSequence: event.sequence,
      terminal,
    }, MAX_TRACKED_RUNS)
    return result
  }

  private projectUserMessage(event: RuntimeEventSnapshot): AgentPresentationItem[] {
    const params = providerParams(event, 'proma/userMessage')
    if (
      !params
      || !hasExactKeys(params, ['threadId', 'text'])
      || !isCorrelatedThread(event, params)
      || event.turnId !== undefined
      || event.itemId !== undefined
      || !isNonEmptyText(params.get('text'))
    ) return []

    const key = this.runKey(event)
    const previous = this.runs.get(key)
    if (previous?.terminal || previous?.userMessageSequence !== undefined) return []

    const item: AgentPresentationMessageItem = {
      ...itemBase(event, this.runPresentationId(event, 'user-message'), 'message', 'persistent'),
      kind: 'message',
      role: 'user',
      text: params.get('text') as string,
      state: 'completed',
    }
    const result = verified([item])
    if (result.length === 0) return []
    setBounded(this.runs, key, {
      ...previous,
      terminal: false,
      userMessageSequence: event.sequence,
    }, MAX_TRACKED_RUNS)
    return result
  }

  private projectTurnStarted(event: RuntimeEventSnapshot): AgentPresentationItem[] {
    const params = providerParams(event, 'turn/started')
    const turn = params && snapshotRecord(params.get('turn'))
    if (
      !params
      || !turn
      || !hasExactKeys(params, ['threadId', 'turn'])
      || !validateTurn(turn, 'inProgress')
      || !isCorrelatedTurn(event, params, turn.get('id'))
      || this.isRunTerminal(event)
    ) return []

    const key = this.turnKey(event, turn.get('id') as string)
    const previous = this.turns.get(key)
    if (
      previous?.completed
      || previous?.usage
      || previous?.statusSequence !== undefined
    ) return []

    const item: AgentPresentationStatusItem = {
      ...itemBase(event, this.turnPresentationId(event, turn.get('id') as string, 'status'),
        'status', 'transient'),
      kind: 'status',
      scope: 'turn',
      state: 'started',
    }
    const result = verified([item])
    if (result.length === 0) return []
    setBounded(this.turns, key, {
      statusSequence: event.sequence,
      completed: false,
    }, MAX_TRACKED_TURNS)
    return result
  }

  private projectTurnCompleted(event: RuntimeEventSnapshot): AgentPresentationItem[] {
    const params = providerParams(event, 'turn/completed')
    const turn = params && snapshotRecord(params.get('turn'))
    if (
      !params
      || !turn
      || !hasExactKeys(params, ['threadId', 'turn'])
      || !isCorrelatedThread(event, params)
      || !isIdentifier(turn.get('id'))
      || event.turnId !== turn.get('id')
      || event.itemId !== undefined
      || this.isRunTerminal(event)
    ) return []

    const providerStatus = turn.get('status')
    if (
      providerStatus !== 'completed'
      && providerStatus !== 'failed'
      && providerStatus !== 'interrupted'
    ) return []
    if (!validateTurn(turn, providerStatus)) return []

    const turnId = turn.get('id') as string
    const key = this.turnKey(event, turnId)
    const previous = this.turns.get(key)
    const lastSequence = Math.max(
      previous?.statusSequence ?? 0,
      previous?.usage?.sequence ?? 0,
    )
    if (previous?.completed || event.sequence <= lastSequence) return []

    const projected: AgentPresentationItem[] = []
    if (previous?.usage) {
      projected.push(this.usageItem(event, turnId, previous.usage, 'persistent'))
    }
    projected.push({
      ...itemBase(event, this.turnPresentationId(event, turnId, 'status'),
        'status', 'persistent'),
      kind: 'status',
      scope: 'turn',
      state: providerStatus,
      ...(providerStatus === 'completed'
        ? {}
        : { message: turnErrorMessage(turn) ?? providerStatus }),
    } satisfies AgentPresentationStatusItem)

    const result = verified(projected)
    if (result.length !== projected.length) return []
    setBounded(this.turns, key, {
      ...previous,
      statusSequence: event.sequence,
      completed: true,
    }, MAX_TRACKED_TURNS)
    return result
  }

  private projectMessageDelta(event: RuntimeEventSnapshot): AgentPresentationItem[] {
    const params = providerParams(event, 'item/agentMessage/delta')
    if (
      !params
      || !hasExactKeys(params, ['threadId', 'turnId', 'itemId', 'delta'])
      || !isCorrelatedItem(event, params)
      || !isText(params.get('delta'))
      || (params.get('delta') as string).length === 0
      || !this.canProjectItem(event)
    ) return []

    const itemId = event.itemId!
    const key = this.itemKey(event, itemId)
    const previous = this.items.get(key)
    if (
      previous
      && (previous.kind !== 'message'
        || previous.completed
        || event.sequence <= previous.sequence)
    ) return []
    const text = (previous?.kind === 'message' ? previous.text : '')
      + (params.get('delta') as string)
    if (text.length > MAX_TEXT_LENGTH) return []

    const item: AgentPresentationMessageItem = {
      ...itemBase(event, this.itemPresentationId(event, itemId, 'message'),
        'message', 'transient'),
      kind: 'message',
      role: 'assistant',
      text,
      state: 'streaming',
    }
    const result = verified([item])
    if (result.length === 0) return []
    setBounded(this.items, key, {
      kind: 'message',
      sequence: event.sequence,
      completed: false,
      text,
    }, MAX_TRACKED_ITEMS)
    return result
  }

  private projectReasoningDelta(
    event: RuntimeEventSnapshot,
    summary: boolean,
  ): AgentPresentationItem[] {
    const method = summary
      ? 'item/reasoning/summaryTextDelta'
      : 'item/reasoning/textDelta'
    const indexKey = summary ? 'summaryIndex' : 'contentIndex'
    const params = providerParams(event, method)
    if (
      !params
      || !hasExactKeys(
        params,
        ['threadId', 'turnId', 'itemId', 'delta'],
        [indexKey],
      )
      || (params.has(indexKey) && !isNonNegativeInteger(params.get(indexKey)))
      || !isCorrelatedItem(event, params)
      || !isText(params.get('delta'))
      || (params.get('delta') as string).length === 0
      || !this.canProjectItem(event)
    ) return []

    const itemId = event.itemId!
    const key = this.itemKey(event, itemId)
    const previous = this.items.get(key)
    if (
      previous
      && (previous.kind !== 'reasoning'
        || previous.completed
        || event.sequence <= previous.sequence)
    ) return []
    const priorSummary = previous?.kind === 'reasoning' ? previous.summaryText : ''
    const priorRaw = previous?.kind === 'reasoning' ? previous.rawText : ''
    const text = (summary ? priorSummary : priorRaw) + (params.get('delta') as string)
    if (text.length > MAX_TEXT_LENGTH) return []

    const item: AgentPresentationReasoningItem = {
      ...itemBase(event, this.itemPresentationId(event, itemId, 'reasoning'),
        'reasoning', 'transient'),
      kind: 'reasoning',
      text,
      summary,
      state: 'streaming',
    }
    const result = verified([item])
    if (result.length === 0) return []
    setBounded(this.items, key, {
      kind: 'reasoning',
      sequence: event.sequence,
      completed: false,
      summaryText: summary ? text : priorSummary,
      rawText: summary ? priorRaw : text,
    }, MAX_TRACKED_ITEMS)
    return result
  }

  private projectStartedItem(event: RuntimeEventSnapshot): AgentPresentationItem[] {
    const params = providerParams(event, 'item/started')
    const item = params && snapshotRecord(params.get('item'))
    const itemId = item?.get('id')
    if (
      !params
      || !item
      || !hasExactKeys(params, ['threadId', 'turnId', 'item', 'startedAtMs'])
      || !isNonNegativeInteger(params.get('startedAtMs'))
      || !isCorrelatedItem(event, params, itemId)
      || !this.canProjectItem(event)
    ) return []

    const key = this.itemKey(event, itemId)
    if (this.items.has(key)) return []

    if (item.get('type') === 'fileChange') {
      if (
        !hasExactKeys(item, ['type', 'id', 'changes', 'status'])
        || item.get('status') !== 'inProgress'
      ) return []
      const changes = fileChanges(item.get('changes'))
      if (!changes) return []
      const projected: AgentPresentationFileChangeItem = {
        ...itemBase(event, this.itemPresentationId(event, itemId, 'fileChange'),
          'fileChange', 'transient'),
        kind: 'fileChange',
        callId: itemId,
        state: 'started',
        changes,
      }
      const result = verified([projected])
      if (result.length === 0) return []
      setBounded(this.items, key, {
        kind: 'fileChange',
        sequence: event.sequence,
        completed: false,
        changes,
      }, MAX_TRACKED_ITEMS)
      return result
    }

    const tool = parseToolStart(params.get('item'))
    if (!tool) return []
    const projected: AgentPresentationToolItem = {
      ...itemBase(event, this.itemPresentationId(event, itemId, 'tool'),
        'tool', 'transient'),
      kind: 'tool',
      callId: itemId,
      category: tool.category,
      name: tool.name,
      state: 'started',
      input: tool.input,
    }
    const result = verified([projected])
    if (result.length === 0) return []
    setBounded(this.items, key, {
      kind: 'tool',
      sequence: event.sequence,
      completed: false,
      ...tool,
      progressText: '',
    }, MAX_TRACKED_ITEMS)
    return result
  }

  private projectCommandProgress(event: RuntimeEventSnapshot): AgentPresentationItem[] {
    const params = providerParams(event, 'item/commandExecution/outputDelta')
    if (
      !params
      || !hasExactKeys(params, ['threadId', 'turnId', 'itemId', 'delta'])
      || !isCorrelatedItem(event, params)
      || !isText(params.get('delta'))
      || (params.get('delta') as string).length === 0
      || !this.canProjectItem(event)
    ) return []

    const itemId = event.itemId!
    const key = this.itemKey(event, itemId)
    const previous = this.items.get(key)
    if (
      previous?.kind !== 'tool'
      || previous.providerType !== 'commandExecution'
      || previous.completed
      || event.sequence <= previous.sequence
    ) return []
    const progressText = previous.progressText + (params.get('delta') as string)
    if (progressText.length > MAX_TEXT_LENGTH) return []

    return this.emitToolProgress(event, itemId, key, previous, progressText)
  }

  private projectMcpProgress(event: RuntimeEventSnapshot): AgentPresentationItem[] {
    const params = providerParams(event, 'item/mcpToolCall/progress')
    if (
      !params
      || !hasExactKeys(params, ['threadId', 'turnId', 'itemId', 'message'])
      || !isCorrelatedItem(event, params)
      || !isNonEmptyText(params.get('message'))
      || !this.canProjectItem(event)
    ) return []

    const itemId = event.itemId!
    const key = this.itemKey(event, itemId)
    const previous = this.items.get(key)
    if (
      previous?.kind !== 'tool'
      || previous.providerType !== 'mcpToolCall'
      || previous.completed
      || event.sequence <= previous.sequence
    ) return []
    return this.emitToolProgress(
      event,
      itemId,
      key,
      previous,
      params.get('message') as string,
    )
  }

  private emitToolProgress(
    event: RuntimeEventSnapshot,
    itemId: string,
    key: string,
    previous: ToolItemState,
    progressText: string,
  ): AgentPresentationItem[] {
    const item: AgentPresentationToolItem = {
      ...itemBase(event, this.itemPresentationId(event, itemId, 'tool'),
        'tool', 'transient'),
      kind: 'tool',
      callId: itemId,
      category: previous.category,
      name: previous.name,
      state: 'progress',
      input: previous.input,
      progressText,
    }
    const result = verified([item])
    if (result.length === 0) return []
    setBounded(this.items, key, {
      ...previous,
      sequence: event.sequence,
      progressText,
    }, MAX_TRACKED_ITEMS)
    return result
  }

  private projectFileProgress(event: RuntimeEventSnapshot): AgentPresentationItem[] {
    const params = providerParams(event, 'item/fileChange/patchUpdated')
    if (
      !params
      || !hasExactKeys(params, ['threadId', 'turnId', 'itemId', 'changes'])
      || !isCorrelatedItem(event, params)
      || !this.canProjectItem(event)
    ) return []
    const changes = fileChanges(params.get('changes'))
    if (!changes) return []

    const itemId = event.itemId!
    const key = this.itemKey(event, itemId)
    const previous = this.items.get(key)
    if (
      previous?.kind !== 'fileChange'
      || previous.completed
      || event.sequence <= previous.sequence
    ) return []

    const item: AgentPresentationFileChangeItem = {
      ...itemBase(event, this.itemPresentationId(event, itemId, 'fileChange'),
        'fileChange', 'transient'),
      kind: 'fileChange',
      callId: itemId,
      state: 'progress',
      changes,
    }
    const result = verified([item])
    if (result.length === 0) return []
    setBounded(this.items, key, {
      kind: 'fileChange',
      sequence: event.sequence,
      completed: false,
      changes,
    }, MAX_TRACKED_ITEMS)
    return result
  }

  private projectCompletedItem(event: RuntimeEventSnapshot): AgentPresentationItem[] {
    const params = providerParams(event, 'item/completed')
    const item = params && snapshotRecord(params.get('item'))
    const itemId = item?.get('id')
    if (
      !params
      || !item
      || !hasExactKeys(params, ['threadId', 'turnId', 'item', 'completedAtMs'])
      || !isNonNegativeInteger(params.get('completedAtMs'))
      || !isCorrelatedItem(event, params, itemId)
      || !this.canProjectItem(event)
    ) return []

    const key = this.itemKey(event, itemId)
    const previous = this.items.get(key)
    if (previous && (previous.completed || event.sequence <= previous.sequence)) return []

    if (item.get('type') === 'agentMessage') {
      return this.completeMessage(event, itemId, key, item, previous)
    }
    if (item.get('type') === 'reasoning') {
      return this.completeReasoning(event, itemId, key, item, previous)
    }
    if (item.get('type') === 'fileChange') {
      return this.completeFileChange(event, itemId, key, item, previous)
    }
    return this.completeTool(event, itemId, key, params.get('item'), previous)
  }

  private completeMessage(
    event: RuntimeEventSnapshot,
    itemId: string,
    key: string,
    item: DataRecord,
    previous: ItemState | undefined,
  ): AgentPresentationItem[] {
    if (
      !hasExactKeys(item, ['type', 'id'], ['text', 'phase', 'memoryCitation'])
      || (item.has('text') && !isText(item.get('text')))
      || (item.has('phase') && !isSafeJson(item.get('phase')))
      || (item.has('memoryCitation') && !isSafeJson(item.get('memoryCitation')))
      || (previous && previous.kind !== 'message')
    ) return []
    const providerText = item.get('text')
    const text = typeof providerText === 'string' && providerText.length > 0
      ? providerText
      : previous?.kind === 'message' ? previous.text : undefined
    if (!text || text.length > MAX_TEXT_LENGTH) return []

    const projected: AgentPresentationMessageItem = {
      ...itemBase(event, this.itemPresentationId(event, itemId, 'message'),
        'message', 'persistent'),
      kind: 'message',
      role: 'assistant',
      text,
      state: 'completed',
    }
    const result = verified([projected])
    if (result.length === 0) return []
    setBounded(this.items, key, {
      kind: 'message',
      sequence: event.sequence,
      completed: true,
      text,
    }, MAX_TRACKED_ITEMS)
    return result
  }

  private completeReasoning(
    event: RuntimeEventSnapshot,
    itemId: string,
    key: string,
    item: DataRecord,
    previous: ItemState | undefined,
  ): AgentPresentationItem[] {
    if (
      !hasExactKeys(item, ['type', 'id'], ['summary', 'content'])
      || (previous && previous.kind !== 'reasoning')
    ) return []
    const summaries = item.has('summary') ? safeStringArray(item.get('summary'), 2) : []
    const content = item.has('content') ? safeStringArray(item.get('content'), 2) : []
    if (!summaries || !content) return []

    const providerSummary = joinText(summaries)
    const providerRaw = joinText(content)
    const bufferedSummary = previous?.kind === 'reasoning' && previous.summaryText.length > 0
      ? previous.summaryText
      : undefined
    const bufferedRaw = previous?.kind === 'reasoning' && previous.rawText.length > 0
      ? previous.rawText
      : undefined
    const text = providerSummary ?? providerRaw ?? bufferedSummary ?? bufferedRaw
    if (!text) return []
    const summary = providerSummary !== undefined
      || (providerRaw === undefined && bufferedSummary !== undefined)

    const projected: AgentPresentationReasoningItem = {
      ...itemBase(event, this.itemPresentationId(event, itemId, 'reasoning'),
        'reasoning', 'persistent'),
      kind: 'reasoning',
      text,
      summary,
      state: 'completed',
    }
    const result = verified([projected])
    if (result.length === 0) return []
    setBounded(this.items, key, {
      kind: 'reasoning',
      sequence: event.sequence,
      completed: true,
      summaryText: summary ? text : '',
      rawText: summary ? '' : text,
    }, MAX_TRACKED_ITEMS)
    return result
  }

  private completeTool(
    event: RuntimeEventSnapshot,
    itemId: string,
    key: string,
    rawItem: unknown,
    previous: ItemState | undefined,
  ): AgentPresentationItem[] {
    if (previous?.kind !== 'tool') return []
    const completion = parseToolCompletion(rawItem, previous)
    if (!completion) return []

    const projected: AgentPresentationToolItem = {
      ...itemBase(event, this.itemPresentationId(event, itemId, 'tool'),
        'tool', 'persistent'),
      kind: 'tool',
      callId: itemId,
      category: previous.category,
      name: previous.name,
      state: completion.state,
      input: previous.input,
      output: completion.output,
      isError: completion.isError,
    }
    const result = verified([projected])
    if (result.length === 0) return []
    setBounded(this.items, key, {
      ...previous,
      sequence: event.sequence,
      completed: true,
    }, MAX_TRACKED_ITEMS)
    return result
  }

  private completeFileChange(
    event: RuntimeEventSnapshot,
    itemId: string,
    key: string,
    item: DataRecord,
    previous: ItemState | undefined,
  ): AgentPresentationItem[] {
    if (
      previous?.kind !== 'fileChange'
      || !hasExactKeys(item, ['type', 'id', 'changes', 'status'])
    ) return []
    const status = item.get('status')
    if (status !== 'completed' && status !== 'failed' && status !== 'declined') return []
    const providerChanges = fileChanges(item.get('changes'))
    if (!providerChanges) return []
    const changes = providerChanges.length > 0 ? providerChanges : previous.changes

    const projected: AgentPresentationFileChangeItem = {
      ...itemBase(event, this.itemPresentationId(event, itemId, 'fileChange'),
        'fileChange', 'persistent'),
      kind: 'fileChange',
      callId: itemId,
      state: status,
      changes,
    }
    const result = verified([projected])
    if (result.length === 0) return []
    setBounded(this.items, key, {
      kind: 'fileChange',
      sequence: event.sequence,
      completed: true,
      changes,
    }, MAX_TRACKED_ITEMS)
    return result
  }

  private projectUsage(event: RuntimeEventSnapshot): AgentPresentationItem[] {
    const params = providerParams(event, 'thread/tokenUsage/updated')
    if (
      !params
      || !hasExactKeys(params, ['threadId', 'turnId', 'tokenUsage'])
      || !isCorrelatedTurn(event, params)
      || this.isRunTerminal(event)
    ) return []
    const parsed = usage(params.get('tokenUsage'))
    if (!parsed) return []

    const turnId = event.turnId!
    const key = this.turnKey(event, turnId)
    const previous = this.turns.get(key)
    const lastSequence = Math.max(
      previous?.statusSequence ?? 0,
      previous?.usage?.sequence ?? 0,
    )
    if (previous?.completed || event.sequence <= lastSequence) return []

    const stored: StoredUsage = { sequence: event.sequence, ...parsed }
    const item = this.usageItem(event, turnId, stored, 'transient')
    const result = verified([item])
    if (result.length === 0) return []
    setBounded(this.turns, key, {
      ...previous,
      completed: false,
      usage: stored,
    }, MAX_TRACKED_TURNS)
    return result
  }

  private usageItem(
    event: RuntimeEventSnapshot,
    turnId: string,
    usageSnapshot: StoredUsage,
    durability: 'transient' | 'persistent',
  ): AgentPresentationUsageItem {
    return {
      ...itemBase(event, this.turnPresentationId(event, turnId, 'usage'),
        'usage', durability),
      kind: 'usage',
      scope: 'turn',
      total: usageSnapshot.total,
      last: usageSnapshot.last,
      ...(usageSnapshot.modelContextWindow === undefined
        ? {}
        : { modelContextWindow: usageSnapshot.modelContextWindow }),
    }
  }

  private canProjectItem(event: RuntimeEventSnapshot): boolean {
    if (this.isRunTerminal(event) || !event.turnId) return false
    return !this.turns.get(this.turnKey(event, event.turnId))?.completed
  }

  private isRunTerminal(event: RuntimeEventSnapshot): boolean {
    return this.runs.get(this.runKey(event))?.terminal === true
  }

  private runKey(event: RuntimeEventSnapshot): string {
    return JSON.stringify([event.sessionId, event.runId])
  }

  private turnKey(event: RuntimeEventSnapshot, turnId: string): string {
    return JSON.stringify([event.sessionId, event.runId, turnId])
  }

  private itemKey(event: RuntimeEventSnapshot, itemId: string): string {
    return JSON.stringify([event.sessionId, event.runId, itemId])
  }

  private runPresentationId(event: RuntimeEventSnapshot, kind: string): string {
    return createAgentPresentationId([
      event.runtime,
      event.sessionId,
      event.runId,
      'run',
      kind,
    ])
  }

  private turnPresentationId(
    event: RuntimeEventSnapshot,
    turnId: string,
    kind: string,
  ): string {
    return createAgentPresentationId([
      event.runtime,
      event.sessionId,
      event.runId,
      'turn',
      turnId,
      kind,
    ])
  }

  private itemPresentationId(
    event: RuntimeEventSnapshot,
    itemId: string,
    kind: string,
  ): string {
    return createAgentPresentationId([
      event.runtime,
      event.sessionId,
      event.runId,
      'item',
      itemId,
      kind,
    ])
  }
}
