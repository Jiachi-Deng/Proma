import {
  isAgentPresentationItem,
  type AgentPresentationItem,
} from './agent-presentation'
import type { AgentRuntimeKind } from './agent-runtime'

export const HOST_AGENT_API_SCHEMA_VERSION = 1 as const
export const HOST_AGENT_SSE_EVENT_NAME = 'agent-runtime-event' as const

export const HOST_AGENT_API_ROUTES = {
  capabilities: { method: 'GET', path: '/v1/capabilities' },
  createSession: { method: 'POST', path: '/v1/sessions' },
  createTurn: { method: 'POST', path: '/v1/sessions/:id/turns' },
  sessionEvents: { method: 'GET', path: '/v1/sessions/:id/events' },
  interruptTurn: {
    method: 'POST',
    path: '/v1/sessions/:id/turns/:turnId/interrupt',
  },
  deleteSession: { method: 'DELETE', path: '/v1/sessions/:id' },
} as const

export const HOST_AGENT_API_HEADERS = {
  lastEventId: 'Last-Event-ID',
  idempotencyKey: 'Idempotency-Key',
} as const

export const HOST_AGENT_API_LIMITS = {
  maxIdLength: 256,
  maxModelIdLength: 256,
  maxWorkspaceRootLength: 4_096,
  maxMessageLength: 2 * 1024 * 1024,
  maxDeltaLength: 1024 * 1024,
  maxErrorMessageLength: 4_096,
  maxSequence: Number.MAX_SAFE_INTEGER,
  maxTimestamp: Number.MAX_SAFE_INTEGER,
  maxRuntimes: 8,
  maxModelsPerRuntime: 256,
  maxJsonDepth: 256,
  maxJsonNodes: 100_000,
  maxJsonContainerEntries: 50_000,
  maxJsonTextUnits: 8 * 1024 * 1024,
} as const

export const HOST_AGENT_RUNTIME_KINDS = [
  'claude-sdk',
  'codex-app-server',
] as const satisfies readonly AgentRuntimeKind[]

export const HOST_AGENT_SESSION_STATES = ['active', 'closed'] as const
export type HostAgentSessionState = typeof HOST_AGENT_SESSION_STATES[number]

export const HOST_AGENT_TURN_STATES = [
  'accepted',
  'running',
  'completed',
  'failed',
  'interrupted',
] as const
export type HostAgentTurnState = typeof HOST_AGENT_TURN_STATES[number]

export const HOST_AGENT_EVENT_TYPES = [
  'session.created',
  'turn.started',
  'message.delta',
  'reasoning.delta',
  'presentation.item',
  'turn.completed',
  'turn.failed',
  'turn.interrupted',
] as const
export type HostAgentEventType = typeof HOST_AGENT_EVENT_TYPES[number]

export const HOST_AGENT_ERROR_CODES = [
  'bad_request',
  'unauthorized',
  'forbidden',
  'not_found',
  'conflict',
  'idempotency_conflict',
  'payload_too_large',
  'rate_limited',
  'runtime_unavailable',
  'internal_error',
] as const
export type HostAgentErrorCode = typeof HOST_AGENT_ERROR_CODES[number]

export interface HostAgentRuntimeCapabilities {
  readonly messageDelta: boolean
  readonly reasoningDelta: boolean
  readonly presentationItems: boolean
  readonly interrupt: boolean
}

export interface HostAgentRuntimeDescriptor {
  readonly runtime: AgentRuntimeKind
  readonly modelIds: readonly string[]
  readonly capabilities: HostAgentRuntimeCapabilities
}

/** Response body for GET /v1/capabilities. */
export interface HostAgentCapabilitiesResponse {
  readonly schemaVersion: typeof HOST_AGENT_API_SCHEMA_VERSION
  readonly runtimes: readonly HostAgentRuntimeDescriptor[]
}

/** Request body for POST /v1/sessions. */
export interface HostAgentSessionCreateInput {
  readonly schemaVersion: typeof HOST_AGENT_API_SCHEMA_VERSION
  readonly runtime: AgentRuntimeKind
  readonly modelId: string
  readonly workspaceRoot: string
}

/** Response body for session creation and trusted session state reads. */
export interface HostAgentSessionSnapshot {
  readonly schemaVersion: typeof HOST_AGENT_API_SCHEMA_VERSION
  readonly sessionId: string
  readonly runtime: AgentRuntimeKind
  readonly modelId: string
  readonly workspaceRoot: string
  readonly state: HostAgentSessionState
  readonly createdAt: number
}

/** Request body for POST /v1/sessions/:id/turns. Runtime binding is session-owned. */
export interface HostAgentTurnCreateInput {
  readonly schemaVersion: typeof HOST_AGENT_API_SCHEMA_VERSION
  readonly message: string
}

/** Response body for turn creation and interruption. */
export interface HostAgentTurnSnapshot {
  readonly schemaVersion: typeof HOST_AGENT_API_SCHEMA_VERSION
  readonly sessionId: string
  readonly turnId: string
  readonly state: HostAgentTurnState
  readonly createdAt: number
  readonly updatedAt: number
}

export interface HostAgentError {
  readonly code: HostAgentErrorCode
  readonly message: string
  readonly retryable: boolean
}

/** Closed JSON error body for every non-2xx HTTP response. */
export interface HostAgentErrorResponse {
  readonly schemaVersion: typeof HOST_AGENT_API_SCHEMA_VERSION
  readonly error: HostAgentError
}

interface HostAgentEventBase {
  readonly schemaVersion: typeof HOST_AGENT_API_SCHEMA_VERSION
  readonly eventId: string
  readonly sequence: number
  readonly timestamp: number
  readonly sessionId: string
  readonly type: HostAgentEventType
}

export interface HostAgentSessionCreatedEvent extends HostAgentEventBase {
  readonly type: 'session.created'
  readonly data: {
    readonly session: HostAgentSessionSnapshot
  }
}

interface HostAgentTurnEventBase extends HostAgentEventBase {
  readonly turnId: string
}

export interface HostAgentTurnStartedEvent extends HostAgentTurnEventBase {
  readonly type: 'turn.started'
  readonly data: {
    readonly turn: HostAgentTurnSnapshot
  }
}

export interface HostAgentMessageDeltaEvent extends HostAgentTurnEventBase {
  readonly type: 'message.delta'
  readonly data: {
    readonly delta: string
  }
}

export interface HostAgentReasoningDeltaEvent extends HostAgentTurnEventBase {
  readonly type: 'reasoning.delta'
  readonly data: {
    readonly delta: string
  }
}

export interface HostAgentPresentationItemEvent extends HostAgentTurnEventBase {
  readonly type: 'presentation.item'
  readonly data: {
    readonly item: AgentPresentationItem
  }
}

export interface HostAgentTurnCompletedEvent extends HostAgentTurnEventBase {
  readonly type: 'turn.completed'
  readonly data: {
    readonly turn: HostAgentTurnSnapshot
  }
}

export interface HostAgentTurnFailedEvent extends HostAgentTurnEventBase {
  readonly type: 'turn.failed'
  readonly data: {
    readonly turn: HostAgentTurnSnapshot
    readonly error: HostAgentError
  }
}

export interface HostAgentTurnInterruptedEvent extends HostAgentTurnEventBase {
  readonly type: 'turn.interrupted'
  readonly data: {
    readonly turn: HostAgentTurnSnapshot
  }
}

export type HostAgentEvent =
  | HostAgentSessionCreatedEvent
  | HostAgentTurnStartedEvent
  | HostAgentMessageDeltaEvent
  | HostAgentReasoningDeltaEvent
  | HostAgentPresentationItemEvent
  | HostAgentTurnCompletedEvent
  | HostAgentTurnFailedEvent
  | HostAgentTurnInterruptedEvent

type DataRecord = ReadonlyMap<string, unknown>

interface JsonValidationBudget {
  remainingNodes: number
  remainingTextUnits: number
}

function snapshotRecord(value: unknown): DataRecord | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null

  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return null

  const descriptors = Object.getOwnPropertyDescriptors(value) as Record<
    string,
    PropertyDescriptor | undefined
  >
  const keys = Reflect.ownKeys(descriptors)
  if (keys.length > HOST_AGENT_API_LIMITS.maxJsonContainerEntries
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
  if (!lengthDescriptor || !('value' in lengthDescriptor)) return null
  const length = lengthDescriptor.value
  if (typeof length !== 'number'
    || !Number.isSafeInteger(length)
    || length < 0
    || length > HOST_AGENT_API_LIMITS.maxJsonContainerEntries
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

function isBoundedJsonData(
  value: unknown,
  ancestors = new Set<object>(),
  depth = 0,
  budget: JsonValidationBudget = {
    remainingNodes: HOST_AGENT_API_LIMITS.maxJsonNodes,
    remainingTextUnits: HOST_AGENT_API_LIMITS.maxJsonTextUnits,
  },
): boolean {
  if (depth > HOST_AGENT_API_LIMITS.maxJsonDepth || budget.remainingNodes <= 0) return false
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
      return array.every(child => isBoundedJsonData(child, ancestors, depth + 1, budget))
    }

    for (const [key, child] of record!) {
      if (key.length > budget.remainingTextUnits) return false
      budget.remainingTextUnits -= key.length
      if (!isBoundedJsonData(child, ancestors, depth + 1, budget)) return false
    }
    return true
  } finally {
    ancestors.delete(value)
  }
}

function hasExactKeys(
  value: DataRecord,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional])
  return value.size >= required.length
    && value.size <= required.length + optional.length
    && required.every(key => value.has(key))
    && [...value.keys()].every(key => allowed.has(key))
}

function isRuntime(value: unknown): value is AgentRuntimeKind {
  return value === 'claude-sdk' || value === 'codex-app-server'
}

function isPathIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= HOST_AGENT_API_LIMITS.maxIdLength
    && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
}

function isModelId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= HOST_AGENT_API_LIMITS.maxModelIdLength
    && value === value.trim()
    && !/[\s\x00-\x1f\x7f]/u.test(value)
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 0
    && value <= HOST_AGENT_API_LIMITS.maxTimestamp
}

function isPositiveSequence(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value > 0
    && value <= HOST_AGENT_API_LIMITS.maxSequence
}

function isBoundedText(
  value: unknown,
  maxLength: number,
  allowEmpty = false,
): value is string {
  return typeof value === 'string'
    && value.length <= maxLength
    && !value.includes('\0')
    && (allowEmpty || value.trim().length > 0)
}

function isDisplayText(value: unknown, maxLength: number): value is string {
  return isBoundedText(value, maxLength) && value === value.trim()
}

function isAbsoluteNormalizedPath(value: unknown): value is string {
  if (typeof value !== 'string'
    || value.length === 0
    || value.length > HOST_AGENT_API_LIMITS.maxWorkspaceRootLength
    || value !== value.trim()
    || /[\x00-\x1f\x7f]/u.test(value)) {
    return false
  }

  const normalized = value.replace(/\\/g, '/')
  let remainder: string

  if (/^[A-Za-z]:\//.test(normalized)) {
    remainder = normalized.slice(3)
  } else if (normalized.startsWith('//')) {
    const segments = normalized.slice(2).split('/')
    if (segments.length < 2 || !segments[0] || !segments[1]) return false
    remainder = segments.slice(2).join('/')
  } else if (normalized.startsWith('/')) {
    remainder = normalized.slice(1)
  } else {
    return false
  }

  if (remainder.length === 0) return true
  return remainder.split('/').every(segment => (
    segment.length > 0 && segment !== '.' && segment !== '..'
  ))
}

function isCapabilities(value: unknown): value is HostAgentRuntimeCapabilities {
  const record = snapshotRecord(value)
  return record !== null
    && hasExactKeys(record, [
      'messageDelta',
      'reasoningDelta',
      'presentationItems',
      'interrupt',
    ])
    && [...record.values()].every(field => typeof field === 'boolean')
}

function isStringArray(
  value: unknown,
  maxLength: number,
  itemValidator: (item: unknown) => item is string,
  allowEmpty: boolean,
): value is readonly string[] {
  const array = snapshotArray(value)
  if (!array || array.length > maxLength || (!allowEmpty && array.length === 0)) return false

  const unique = new Set<string>()
  for (const item of array) {
    if (!itemValidator(item) || unique.has(item)) return false
    unique.add(item)
  }
  return true
}

function isRuntimeDescriptor(value: unknown): value is HostAgentRuntimeDescriptor {
  const record = snapshotRecord(value)
  return record !== null
    && hasExactKeys(record, ['runtime', 'modelIds', 'capabilities'])
    && isRuntime(record.get('runtime'))
    && isStringArray(
      record.get('modelIds'),
      HOST_AGENT_API_LIMITS.maxModelsPerRuntime,
      isModelId,
      false,
    )
    && isCapabilities(record.get('capabilities'))
}

function isCapabilitiesResponseShape(value: unknown): value is HostAgentCapabilitiesResponse {
  const record = snapshotRecord(value)
  if (!record || !hasExactKeys(record, ['schemaVersion', 'runtimes'])) return false
  if (record.get('schemaVersion') !== HOST_AGENT_API_SCHEMA_VERSION) return false

  const runtimes = snapshotArray(record.get('runtimes'))
  if (!runtimes || runtimes.length > HOST_AGENT_API_LIMITS.maxRuntimes) return false

  const kinds = new Set<AgentRuntimeKind>()
  for (const runtime of runtimes) {
    if (!isRuntimeDescriptor(runtime)) return false
    const descriptor = snapshotRecord(runtime)
    const kind = descriptor?.get('runtime')
    if (!isRuntime(kind) || kinds.has(kind)) return false
    kinds.add(kind)
  }
  return true
}

function isSessionCreateInputShape(value: unknown): value is HostAgentSessionCreateInput {
  const record = snapshotRecord(value)
  return record !== null
    && hasExactKeys(record, ['schemaVersion', 'runtime', 'modelId', 'workspaceRoot'])
    && record.get('schemaVersion') === HOST_AGENT_API_SCHEMA_VERSION
    && isRuntime(record.get('runtime'))
    && isModelId(record.get('modelId'))
    && isAbsoluteNormalizedPath(record.get('workspaceRoot'))
}

function isSessionSnapshotShape(value: unknown): value is HostAgentSessionSnapshot {
  const record = snapshotRecord(value)
  return record !== null
    && hasExactKeys(record, [
      'schemaVersion',
      'sessionId',
      'runtime',
      'modelId',
      'workspaceRoot',
      'state',
      'createdAt',
    ])
    && record.get('schemaVersion') === HOST_AGENT_API_SCHEMA_VERSION
    && isPathIdentifier(record.get('sessionId'))
    && isRuntime(record.get('runtime'))
    && isModelId(record.get('modelId'))
    && isAbsoluteNormalizedPath(record.get('workspaceRoot'))
    && (record.get('state') === 'active' || record.get('state') === 'closed')
    && isTimestamp(record.get('createdAt'))
}

function isTurnCreateInputShape(value: unknown): value is HostAgentTurnCreateInput {
  const record = snapshotRecord(value)
  return record !== null
    && hasExactKeys(record, ['schemaVersion', 'message'])
    && record.get('schemaVersion') === HOST_AGENT_API_SCHEMA_VERSION
    && isBoundedText(record.get('message'), HOST_AGENT_API_LIMITS.maxMessageLength)
}

function isTurnSnapshotShape(value: unknown): value is HostAgentTurnSnapshot {
  const record = snapshotRecord(value)
  if (!record || !hasExactKeys(record, [
    'schemaVersion',
    'sessionId',
    'turnId',
    'state',
    'createdAt',
    'updatedAt',
  ])) return false

  const createdAt = record.get('createdAt')
  const updatedAt = record.get('updatedAt')
  const state = record.get('state')
  return record.get('schemaVersion') === HOST_AGENT_API_SCHEMA_VERSION
    && isPathIdentifier(record.get('sessionId'))
    && isPathIdentifier(record.get('turnId'))
    && (state === 'accepted'
      || state === 'running'
      || state === 'completed'
      || state === 'failed'
      || state === 'interrupted')
    && isTimestamp(createdAt)
    && isTimestamp(updatedAt)
    && updatedAt >= createdAt
}

function isError(value: unknown): value is HostAgentError {
  const record = snapshotRecord(value)
  return record !== null
    && hasExactKeys(record, ['code', 'message', 'retryable'])
    && HOST_AGENT_ERROR_CODES.some(code => code === record.get('code'))
    && isDisplayText(record.get('message'), HOST_AGENT_API_LIMITS.maxErrorMessageLength)
    && typeof record.get('retryable') === 'boolean'
}

function isErrorResponseShape(value: unknown): value is HostAgentErrorResponse {
  const record = snapshotRecord(value)
  return record !== null
    && hasExactKeys(record, ['schemaVersion', 'error'])
    && record.get('schemaVersion') === HOST_AGENT_API_SCHEMA_VERSION
    && isError(record.get('error'))
}

const EVENT_BASE_KEYS = [
  'schemaVersion',
  'eventId',
  'sequence',
  'timestamp',
  'sessionId',
  'type',
] as const

function hasEventBase(record: DataRecord): boolean {
  return record.get('schemaVersion') === HOST_AGENT_API_SCHEMA_VERSION
    && isPathIdentifier(record.get('eventId'))
    && isPositiveSequence(record.get('sequence'))
    && isTimestamp(record.get('timestamp'))
    && isPathIdentifier(record.get('sessionId'))
}

function matchesTurn(
  value: unknown,
  event: DataRecord,
  expectedState: HostAgentTurnState,
): boolean {
  if (!isTurnSnapshotShape(value)) return false
  const turn = snapshotRecord(value)
  return turn !== null
    && turn.get('sessionId') === event.get('sessionId')
    && turn.get('turnId') === event.get('turnId')
    && turn.get('state') === expectedState
    && (turn.get('updatedAt') as number) <= (event.get('timestamp') as number)
}

function isTurnData(
  value: unknown,
  event: DataRecord,
  expectedState: HostAgentTurnState,
): boolean {
  const data = snapshotRecord(value)
  if (!data || !hasExactKeys(data, ['turn'])) return false
  const turn = data.get('turn')
  return matchesTurn(turn, event, expectedState)
}

function isEventShape(value: unknown): value is HostAgentEvent {
  const record = snapshotRecord(value)
  if (!record || !hasEventBase(record)) return false

  const type = record.get('type')
  if (type === 'session.created') {
    if (!hasExactKeys(record, [...EVENT_BASE_KEYS, 'data'])) return false
    const data = snapshotRecord(record.get('data'))
    if (!data || !hasExactKeys(data, ['session'])) return false
    const session = data.get('session')
    if (!isSessionSnapshotShape(session)) return false
    const sessionRecord = snapshotRecord(session)
    return sessionRecord !== null
      && sessionRecord.get('sessionId') === record.get('sessionId')
      && sessionRecord.get('state') === 'active'
      && (sessionRecord.get('createdAt') as number) <= (record.get('timestamp') as number)
  }

  if (!hasExactKeys(record, [...EVENT_BASE_KEYS, 'turnId', 'data'])
    || !isPathIdentifier(record.get('turnId'))) return false

  switch (type) {
    case 'turn.started':
      return isTurnData(record.get('data'), record, 'running')
    case 'message.delta':
    case 'reasoning.delta': {
      const data = snapshotRecord(record.get('data'))
      return data !== null
        && hasExactKeys(data, ['delta'])
        && isBoundedText(data.get('delta'), HOST_AGENT_API_LIMITS.maxDeltaLength)
    }
    case 'presentation.item': {
      const data = snapshotRecord(record.get('data'))
      if (!data || !hasExactKeys(data, ['item'])) return false
      const item = data.get('item')
      if (!isAgentPresentationItem(item)) return false

      const itemRecord = snapshotRecord(item)
      const source = snapshotRecord(itemRecord?.get('source'))
      return source !== null
        && !source.has('providerSessionId')
        && source.get('sessionId') === record.get('sessionId')
        && source.get('turnId') === record.get('turnId')
    }
    case 'turn.completed':
      return isTurnData(record.get('data'), record, 'completed')
    case 'turn.failed': {
      const data = snapshotRecord(record.get('data'))
      if (!data || !hasExactKeys(data, ['turn', 'error'])) return false
      const turn = data.get('turn')
      return matchesTurn(turn, record, 'failed')
        && isError(data.get('error'))
    }
    case 'turn.interrupted':
      return isTurnData(record.get('data'), record, 'interrupted')
    default:
      return false
  }
}

function isClosedJsonContract<T>(
  value: unknown,
  shapeGuard: (candidate: unknown) => candidate is T,
): value is T {
  try {
    if (!isBoundedJsonData(value) || !shapeGuard(value)) return false
    structuredClone(value)
    return true
  } catch {
    return false
  }
}

export function isHostAgentCapabilitiesResponse(
  value: unknown,
): value is HostAgentCapabilitiesResponse {
  return isClosedJsonContract(value, isCapabilitiesResponseShape)
}

export function parseHostAgentCapabilitiesResponse(
  value: unknown,
): HostAgentCapabilitiesResponse | null {
  return isHostAgentCapabilitiesResponse(value) ? value : null
}

export function isHostAgentSessionCreateInput(
  value: unknown,
): value is HostAgentSessionCreateInput {
  return isClosedJsonContract(value, isSessionCreateInputShape)
}

export function parseHostAgentSessionCreateInput(
  value: unknown,
): HostAgentSessionCreateInput | null {
  return isHostAgentSessionCreateInput(value) ? value : null
}

export function isHostAgentSessionSnapshot(value: unknown): value is HostAgentSessionSnapshot {
  return isClosedJsonContract(value, isSessionSnapshotShape)
}

export function parseHostAgentSessionSnapshot(
  value: unknown,
): HostAgentSessionSnapshot | null {
  return isHostAgentSessionSnapshot(value) ? value : null
}

export function isHostAgentTurnCreateInput(value: unknown): value is HostAgentTurnCreateInput {
  return isClosedJsonContract(value, isTurnCreateInputShape)
}

export function parseHostAgentTurnCreateInput(
  value: unknown,
): HostAgentTurnCreateInput | null {
  return isHostAgentTurnCreateInput(value) ? value : null
}

export function isHostAgentTurnSnapshot(value: unknown): value is HostAgentTurnSnapshot {
  return isClosedJsonContract(value, isTurnSnapshotShape)
}

export function parseHostAgentTurnSnapshot(value: unknown): HostAgentTurnSnapshot | null {
  return isHostAgentTurnSnapshot(value) ? value : null
}

export function isHostAgentEvent(value: unknown): value is HostAgentEvent {
  return isClosedJsonContract(value, isEventShape)
}

export function parseHostAgentEvent(value: unknown): HostAgentEvent | null {
  return isHostAgentEvent(value) ? value : null
}

export function isHostAgentErrorResponse(value: unknown): value is HostAgentErrorResponse {
  return isClosedJsonContract(value, isErrorResponseShape)
}

export function parseHostAgentErrorResponse(value: unknown): HostAgentErrorResponse | null {
  return isHostAgentErrorResponse(value) ? value : null
}

/** Route-safe validator for the :id and :turnId HTTP path parameters. */
export function isHostAgentPathId(value: unknown): value is string {
  try {
    return isPathIdentifier(value)
  } catch {
    return false
  }
}

export function parseHostAgentPathId(value: unknown): string | null {
  return isHostAgentPathId(value) ? value : null
}

/** Strict SSE replay cursor parser for the Last-Event-ID header. */
export function isHostAgentLastEventId(value: unknown): value is string {
  return isHostAgentPathId(value)
}

export function parseHostAgentLastEventId(value: unknown): string | null {
  return isHostAgentLastEventId(value) ? value : null
}

/** Strict request deduplication key parser for the Idempotency-Key header. */
export function isHostAgentIdempotencyKey(value: unknown): value is string {
  return isHostAgentPathId(value)
}

export function parseHostAgentIdempotencyKey(value: unknown): string | null {
  return isHostAgentIdempotencyKey(value) ? value : null
}
