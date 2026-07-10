import type { AgentRuntimeKind } from './agent-runtime'

export const AGENT_PRESENTATION_SCHEMA_VERSION = 1 as const
export const AGENT_PRESENTATION_PROJECTION_VERSION = 1 as const

export type AgentPresentationJsonValue =
  | null
  | boolean
  | number
  | string
  | readonly AgentPresentationJsonValue[]
  | { readonly [key: string]: AgentPresentationJsonValue }

export type AgentPresentationItemKind =
  | 'message'
  | 'reasoning'
  | 'tool'
  | 'fileChange'
  | 'approval'
  | 'usage'
  | 'status'

export type AgentPresentationDurability = 'persistent' | 'transient'

export interface AgentPresentationSource {
  readonly runtime: AgentRuntimeKind
  /** Proma-owned session ID. */
  readonly sessionId: string
  readonly runId?: string
  readonly providerSessionId?: string
  readonly turnId?: string
  readonly itemId?: string
  readonly eventId?: string
  readonly sequence?: number
}

export interface AgentPresentationItemBase {
  readonly schemaVersion: typeof AGENT_PRESENTATION_SCHEMA_VERSION
  readonly projectionVersion: typeof AGENT_PRESENTATION_PROJECTION_VERSION
  readonly id: string
  readonly kind: AgentPresentationItemKind
  readonly durability: AgentPresentationDurability
  readonly timestamp: number
  readonly source: AgentPresentationSource
}

export interface AgentPresentationMessageItem extends AgentPresentationItemBase {
  readonly kind: 'message'
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly state: 'streaming' | 'completed'
}

export interface AgentPresentationReasoningItem extends AgentPresentationItemBase {
  readonly kind: 'reasoning'
  readonly text: string
  readonly summary: boolean
  readonly state: 'streaming' | 'completed'
}

export type AgentPresentationToolCategory = 'command' | 'webSearch' | 'mcp' | 'generic'
export type AgentPresentationProgressState =
  | 'started'
  | 'progress'
  | 'completed'
  | 'failed'
  | 'declined'

export interface AgentPresentationToolItem extends AgentPresentationItemBase {
  readonly kind: 'tool'
  readonly callId: string
  readonly category: AgentPresentationToolCategory
  readonly name: string
  readonly state: AgentPresentationProgressState
  readonly input?: AgentPresentationJsonValue
  readonly output?: AgentPresentationJsonValue
  readonly progressText?: string
  readonly isError?: boolean
}

export type AgentPresentationFileOperation =
  | 'create'
  | 'update'
  | 'delete'
  | 'move'
  | 'unknown'

export interface AgentPresentationFileChange {
  readonly path: string
  readonly operation: AgentPresentationFileOperation
  readonly diff: string
  readonly movePath?: string
}

export interface AgentPresentationFileChangeItem extends AgentPresentationItemBase {
  readonly kind: 'fileChange'
  readonly callId: string
  readonly state: AgentPresentationProgressState
  readonly changes: readonly AgentPresentationFileChange[]
}

export type AgentPresentationApprovalKind =
  | 'command'
  | 'fileChange'
  | 'permission'
  | 'userInput'

export type AgentPresentationApprovalState =
  | 'pending'
  | 'approved'
  | 'denied'
  | 'canceled'
  | 'expired'

export interface AgentPresentationApprovalItem extends AgentPresentationItemBase {
  readonly kind: 'approval'
  readonly requestId: string
  readonly approvalKind: AgentPresentationApprovalKind
  readonly state: AgentPresentationApprovalState
  readonly title?: string
}

export interface AgentPresentationTokenSnapshot {
  readonly totalTokens: number
  readonly inputTokens: number
  readonly cachedInputTokens: number
  readonly outputTokens: number
  readonly reasoningTokens: number
}

export interface AgentPresentationUsageItem extends AgentPresentationItemBase {
  readonly kind: 'usage'
  readonly scope: 'turn' | 'run'
  readonly total: AgentPresentationTokenSnapshot
  readonly last?: AgentPresentationTokenSnapshot
  readonly modelContextWindow?: number
}

export interface AgentPresentationStatusItem extends AgentPresentationItemBase {
  readonly kind: 'status'
  readonly scope: 'run' | 'turn'
  readonly state: 'started' | 'completed' | 'failed' | 'interrupted' | 'stopped'
  readonly message?: string
}

export type AgentPresentationItem =
  | AgentPresentationMessageItem
  | AgentPresentationReasoningItem
  | AgentPresentationToolItem
  | AgentPresentationFileChangeItem
  | AgentPresentationApprovalItem
  | AgentPresentationUsageItem
  | AgentPresentationStatusItem

const MAX_ID_LENGTH = 256
const MAX_PATH_LENGTH = 4_096
const MAX_TEXT_LENGTH = 2 * 1024 * 1024
const MAX_JSON_DEPTH = 256
const MAX_JSON_NODES = 100_000
const MAX_JSON_CONTAINER_ENTRIES = 50_000
const MAX_PRESENTATION_TEXT_UNITS = 8 * 1024 * 1024

type DataRecord = ReadonlyMap<string, unknown>

function snapshotRecord(value: unknown): DataRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null

  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return null

  const descriptors = Object.getOwnPropertyDescriptors(value) as Record<
    string,
    PropertyDescriptor | undefined
  >
  const keys = Reflect.ownKeys(descriptors)
  if (keys.length > MAX_JSON_CONTAINER_ENTRIES
    || keys.some(key => typeof key !== 'string')) return null

  const snapshot = new Map<string, unknown>()
  for (const key of keys) {
    if (typeof key !== 'string') return null
    const descriptor = descriptors[key]
    if (!descriptor || !('value' in descriptor) || descriptor.enumerable !== true) return null
    snapshot.set(key, descriptor.value)
  }
  return snapshot
}

function snapshotArray(value: unknown): readonly unknown[] | null {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null

  const descriptors = Object.getOwnPropertyDescriptors(value) as Record<
    string,
    PropertyDescriptor | undefined
  >
  const keys = Reflect.ownKeys(descriptors)
  if (keys.some(key => typeof key !== 'string')) return null

  const lengthDescriptor = descriptors.length
  if (!lengthDescriptor
    || !Object.prototype.hasOwnProperty.call(lengthDescriptor, 'value')) {
    return null
  }
  const length = lengthDescriptor.value
  if (typeof length !== 'number'
    || !Number.isSafeInteger(length)
    || length < 0
    || length > MAX_JSON_CONTAINER_ENTRIES
    || keys.length !== length + 1) return null

  const snapshot: unknown[] = []
  for (let index = 0; index < length; index += 1) {
    const descriptor = descriptors[String(index)]
    if (!descriptor || !('value' in descriptor) || descriptor.enumerable !== true) return null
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

function hasOptionalField(
  value: DataRecord,
  key: string,
  validator: (field: unknown) => boolean,
): boolean {
  return !value.has(key) || validator(value.get(key))
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_ID_LENGTH
    && value === value.trim()
    && !/[\s\x00-\x1f\x7f]/u.test(value)
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_TEXT_LENGTH
}

function isNonEmptyText(value: unknown): value is string {
  return isText(value) && value.length > 0 && value === value.trim()
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isRuntime(value: unknown): value is AgentRuntimeKind {
  return value === 'claude-sdk' || value === 'codex-app-server'
}

function isPath(value: unknown): value is string {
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

interface JsonValidationBudget {
  remainingNodes: number
}

interface PresentationValidationBudget {
  remainingNodes: number
  remainingTextUnits: number
}

function isBoundedPresentationData(
  value: unknown,
  ancestors = new Set<object>(),
  depth = 0,
  budget: PresentationValidationBudget = {
    remainingNodes: MAX_JSON_NODES,
    remainingTextUnits: MAX_PRESENTATION_TEXT_UNITS,
  },
): boolean {
  if (depth > MAX_JSON_DEPTH || budget.remainingNodes <= 0) return false
  budget.remainingNodes -= 1

  if (value === null || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'string') {
    if (value.length > budget.remainingTextUnits) return false
    budget.remainingTextUnits -= value.length
    return true
  }
  if (typeof value !== 'object' || ancestors.has(value)) return false

  const array = Array.isArray(value) ? snapshotArray(value) : null
  const record = array === null && !Array.isArray(value) ? snapshotRecord(value) : null
  if (array === null && record === null) return false

  ancestors.add(value)
  try {
    if (array) {
      return array.every(child => isBoundedPresentationData(
        child,
        ancestors,
        depth + 1,
        budget,
      ))
    }
    for (const [key, child] of record!) {
      if (key.length > budget.remainingTextUnits) return false
      budget.remainingTextUnits -= key.length
      if (!isBoundedPresentationData(child, ancestors, depth + 1, budget)) return false
    }
    return true
  } finally {
    ancestors.delete(value)
  }
}

function isJsonValue(
  value: unknown,
  ancestors = new Set<object>(),
  depth = 0,
  budget: JsonValidationBudget = { remainingNodes: MAX_JSON_NODES },
): value is AgentPresentationJsonValue {
  if (depth > MAX_JSON_DEPTH || budget.remainingNodes <= 0) return false
  budget.remainingNodes -= 1

  if (value === null || typeof value === 'boolean') return true
  if (typeof value === 'string') return isText(value)
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'object') return false
  if (ancestors.has(value)) return false

  const array = Array.isArray(value) ? snapshotArray(value) : null
  const record = array === null && !Array.isArray(value) ? snapshotRecord(value) : null
  if (array === null && record === null) return false

  ancestors.add(value)
  try {
    const children = array ?? [...record!.values()]
    return children.every(child => isJsonValue(child, ancestors, depth + 1, budget))
  } finally {
    ancestors.delete(value)
  }
}

function isSource(value: unknown): value is AgentPresentationSource {
  const source = snapshotRecord(value)
  if (!source || !hasExactKeys(source, ['runtime', 'sessionId'], [
    'runId',
    'providerSessionId',
    'turnId',
    'itemId',
    'eventId',
    'sequence',
  ])) return false

  return isRuntime(source.get('runtime'))
    && isIdentifier(source.get('sessionId'))
    && ['runId', 'providerSessionId', 'turnId', 'itemId', 'eventId']
      .every(key => hasOptionalField(source, key, isIdentifier))
    && hasOptionalField(source, 'sequence', isPositiveSafeInteger)
}

const BASE_KEYS = [
  'schemaVersion',
  'projectionVersion',
  'id',
  'kind',
  'durability',
  'timestamp',
  'source',
] as const

function hasValidBase(value: DataRecord): boolean {
  return value.get('schemaVersion') === AGENT_PRESENTATION_SCHEMA_VERSION
    && value.get('projectionVersion') === AGENT_PRESENTATION_PROJECTION_VERSION
    && isIdentifier(value.get('id'))
    && (value.get('durability') === 'persistent' || value.get('durability') === 'transient')
    && isNonNegativeSafeInteger(value.get('timestamp'))
    && isSource(value.get('source'))
}

function hasCommonItemKeys(
  value: DataRecord,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  return hasExactKeys(value, [...BASE_KEYS, ...required], optional) && hasValidBase(value)
}

function isProgressState(value: unknown): value is AgentPresentationProgressState {
  return value === 'started'
    || value === 'progress'
    || value === 'completed'
    || value === 'failed'
    || value === 'declined'
}

function isFileChange(value: unknown): value is AgentPresentationFileChange {
  const change = snapshotRecord(value)
  if (!change || !hasExactKeys(change, ['path', 'operation', 'diff'], ['movePath'])) return false

  const operation = change.get('operation')
  return isPath(change.get('path'))
    && (operation === 'create'
      || operation === 'update'
      || operation === 'delete'
      || operation === 'move'
      || operation === 'unknown')
    && isText(change.get('diff'))
    && hasOptionalField(change, 'movePath', isPath)
}

function isFileChanges(value: unknown): value is readonly AgentPresentationFileChange[] {
  const changes = snapshotArray(value)
  return changes !== null && changes.every(isFileChange)
}

function isTokenSnapshot(value: unknown): value is AgentPresentationTokenSnapshot {
  const snapshot = snapshotRecord(value)
  if (!snapshot || !hasExactKeys(snapshot, [
    'totalTokens',
    'inputTokens',
    'cachedInputTokens',
    'outputTokens',
    'reasoningTokens',
  ])) return false

  return [...snapshot.values()].every(isNonNegativeSafeInteger)
}

function hasValidVariant(value: DataRecord): boolean {
  switch (value.get('kind')) {
    case 'message':
      return hasCommonItemKeys(value, ['role', 'text', 'state'])
        && (value.get('role') === 'user' || value.get('role') === 'assistant')
        && isText(value.get('text'))
        && (value.get('state') === 'streaming' || value.get('state') === 'completed')
    case 'reasoning':
      return hasCommonItemKeys(value, ['text', 'summary', 'state'])
        && isText(value.get('text'))
        && typeof value.get('summary') === 'boolean'
        && (value.get('state') === 'streaming' || value.get('state') === 'completed')
    case 'tool': {
      if (!hasCommonItemKeys(value, ['callId', 'category', 'name', 'state'], [
        'input',
        'output',
        'progressText',
        'isError',
      ])) return false
      const category = value.get('category')
      return isIdentifier(value.get('callId'))
        && (category === 'command' || category === 'webSearch' || category === 'mcp' || category === 'generic')
        && isNonEmptyText(value.get('name'))
        && isProgressState(value.get('state'))
        && hasOptionalField(value, 'input', isJsonValue)
        && hasOptionalField(value, 'output', isJsonValue)
        && hasOptionalField(value, 'progressText', isText)
        && hasOptionalField(value, 'isError', field => typeof field === 'boolean')
    }
    case 'fileChange':
      return hasCommonItemKeys(value, ['callId', 'state', 'changes'])
        && isIdentifier(value.get('callId'))
        && isProgressState(value.get('state'))
        && isFileChanges(value.get('changes'))
    case 'approval': {
      if (!hasCommonItemKeys(value, ['requestId', 'approvalKind', 'state'], ['title'])) return false
      const approvalKind = value.get('approvalKind')
      const state = value.get('state')
      return isIdentifier(value.get('requestId'))
        && (approvalKind === 'command'
          || approvalKind === 'fileChange'
          || approvalKind === 'permission'
          || approvalKind === 'userInput')
        && (state === 'pending'
          || state === 'approved'
          || state === 'denied'
          || state === 'canceled'
          || state === 'expired')
        && hasOptionalField(value, 'title', isNonEmptyText)
    }
    case 'usage':
      return hasCommonItemKeys(value, ['scope', 'total'], ['last', 'modelContextWindow'])
        && (value.get('scope') === 'turn' || value.get('scope') === 'run')
        && isTokenSnapshot(value.get('total'))
        && hasOptionalField(value, 'last', isTokenSnapshot)
        && hasOptionalField(value, 'modelContextWindow', isNonNegativeSafeInteger)
    case 'status': {
      if (!hasCommonItemKeys(value, ['scope', 'state'], ['message'])) return false
      const state = value.get('state')
      return (value.get('scope') === 'run' || value.get('scope') === 'turn')
        && (state === 'started'
          || state === 'completed'
          || state === 'failed'
          || state === 'interrupted'
          || state === 'stopped')
        && hasOptionalField(value, 'message', isText)
    }
    default:
      return false
  }
}

/**
 * Fail-closed guard for renderer-safe presentation items.
 *
 * Descriptor snapshots reject accessors without reading them. Only after the
 * full tree is known to contain data properties do we structured-clone it;
 * the structured clone algorithm rejects Proxy objects without invoking `get`.
 */
export function isAgentPresentationItem(value: unknown): value is AgentPresentationItem {
  try {
    if (!isBoundedPresentationData(value)) return false
    const item = snapshotRecord(value)
    if (!item || !hasValidVariant(item)) return false
    structuredClone(value)
    return true
  } catch {
    return false
  }
}
