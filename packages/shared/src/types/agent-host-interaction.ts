import type { AgentRuntimeKind } from './agent-runtime'

export const AGENT_HOST_INTERACTION_SCHEMA_VERSION = 1 as const

export const AGENT_HOST_INTERACTION_KINDS = [
  'command_execution',
  'file_change',
  'permissions',
  'user_input',
] as const

export type AgentHostInteractionKind = typeof AGENT_HOST_INTERACTION_KINDS[number]

export const AGENT_HOST_APPROVAL_ACTIONS = [
  'allow_once',
  'allow_session',
  'deny',
  'cancel',
] as const

export type AgentHostApprovalAction = typeof AGENT_HOST_APPROVAL_ACTIONS[number]

export type AgentHostApprovalInteractionKind = Exclude<
  AgentHostInteractionKind,
  'user_input'
>

export interface AgentHostCommandExecutionInteraction {
  readonly kind: 'command_execution'
  readonly command: string
  readonly cwd: string
  readonly reason: string | null
}

/** 0.139.0 add/delete/update/move changes normalized for the trusted Host UI. */
export type AgentHostFileChangeKind = 'create' | 'update' | 'delete' | 'rename'

export interface AgentHostFileContentChange {
  readonly kind: Exclude<AgentHostFileChangeKind, 'rename'>
  /** Absolute, normalized path resolved by the main-process bridge. */
  readonly path: string
  readonly unifiedDiff: string
}

export interface AgentHostFileRenameChange {
  readonly kind: 'rename'
  /** Absolute, normalized source path resolved from the provider item. */
  readonly path: string
  /** Absolute, normalized destination path resolved from move_path. */
  readonly destinationPath: string
  readonly unifiedDiff: string
}

export type AgentHostFileChange =
  | AgentHostFileContentChange
  | AgentHostFileRenameChange

export interface AgentHostFileChangeInteraction {
  readonly kind: 'file_change'
  readonly reason: string | null
  readonly grantRoot: string | null
  readonly changes: readonly AgentHostFileChange[]
}

export type AgentHostFileSystemPermissionAccess = 'read' | 'write'

export interface AgentHostRequestedNetworkPermission {
  readonly access: 'outbound'
}

export interface AgentHostRequestedFileSystemPermission {
  readonly path: string
  readonly access: AgentHostFileSystemPermissionAccess
}

/** A provider-independent, closed description of the additional access requested. */
export interface AgentHostRequestedPermissionProfile {
  readonly network: AgentHostRequestedNetworkPermission | null
  readonly fileSystem: readonly AgentHostRequestedFileSystemPermission[]
}

export interface AgentHostPermissionsInteraction {
  readonly kind: 'permissions'
  readonly cwd: string
  readonly reason: string | null
  readonly requestedPermissionProfile: AgentHostRequestedPermissionProfile
}

export interface AgentHostUserInputOption {
  readonly label: string
  readonly description: string
}

export interface AgentHostUserInputQuestion {
  readonly id: string
  readonly header: string
  readonly question: string
  readonly required: boolean
  readonly multiple: boolean
  readonly allowsOther: boolean
  readonly isSecret: boolean
  readonly options: readonly AgentHostUserInputOption[] | null
}

export interface AgentHostUserInputInteraction {
  readonly kind: 'user_input'
  readonly questions: readonly AgentHostUserInputQuestion[]
}

export type AgentHostInteraction =
  | AgentHostCommandExecutionInteraction
  | AgentHostFileChangeInteraction
  | AgentHostPermissionsInteraction
  | AgentHostUserInputInteraction

/** Renderer-safe request published by the trusted Host interaction broker. */
export interface AgentHostInteractionRequest {
  readonly schemaVersion: typeof AGENT_HOST_INTERACTION_SCHEMA_VERSION
  /** Proma-owned request ID. Provider request IDs stay in the main process. */
  readonly requestId: string
  readonly runtime: AgentRuntimeKind
  readonly sessionId: string
  readonly runId: string
  readonly providerSessionId: string
  readonly turnId: string
  readonly itemId: string
  readonly createdAt: number
  readonly interaction: AgentHostInteraction
}

interface AgentHostInteractionResponseIdentity {
  readonly requestId: string
  readonly sessionId: string
  readonly turnId: string
  readonly itemId: string
}

export interface AgentHostApprovalResponse extends AgentHostInteractionResponseIdentity {
  readonly type: 'approval'
  readonly interactionKind: AgentHostApprovalInteractionKind
  readonly action: AgentHostApprovalAction
}

export interface AgentHostUserInputSubmitResponse extends AgentHostInteractionResponseIdentity {
  readonly type: 'user_input'
  readonly action: 'submit'
  readonly answers: Readonly<Record<string, readonly string[]>>
}

export interface AgentHostUserInputCancelResponse extends AgentHostInteractionResponseIdentity {
  readonly type: 'user_input'
  readonly action: 'cancel'
}

export type AgentHostUserInputResponse =
  | AgentHostUserInputSubmitResponse
  | AgentHostUserInputCancelResponse

export type AgentHostInteractionResponse =
  | AgentHostApprovalResponse
  | AgentHostUserInputResponse

export const AGENT_HOST_INTERACTION_RESOLUTION_REASONS = [
  'responded',
  'provider_resolved',
  'turn_completed',
  'interrupted',
  'timed_out',
  'runtime_exited',
  'app_shutdown',
  'broker_disposed',
] as const

export type AgentHostInteractionResolutionReason =
  typeof AGENT_HOST_INTERACTION_RESOLUTION_REASONS[number]

const MAX_ID_LENGTH = 256
const MAX_PATH_LENGTH = 4_096
const MAX_COMMAND_LENGTH = 65_536
const MAX_REASON_LENGTH = 4_096
const MAX_HEADER_LENGTH = 256
const MAX_QUESTION_LENGTH = 4_096
const MAX_OPTION_LABEL_LENGTH = 512
const MAX_OPTION_DESCRIPTION_LENGTH = 2_048
const MAX_ANSWER_LENGTH = 8_192
const MAX_QUESTIONS = 32
const MAX_OPTIONS = 64
const MAX_ANSWERS = 64
const MAX_FILE_SYSTEM_PERMISSIONS = 256
const MAX_FILE_CHANGES = 128
const MAX_UNIFIED_DIFF_LENGTH = 1_048_576
const MAX_TOTAL_UNIFIED_DIFF_LENGTH = 4_194_304

const FORBIDDEN_RECORD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

type UnknownRecord = Record<string, unknown>

function isPlainRecord(value: unknown): value is UnknownRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false

  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasExactKeys(
  value: UnknownRecord,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[] = [],
): boolean {
  const ownKeys = Reflect.ownKeys(value)
  if (ownKeys.some((key) => typeof key !== 'string')) return false

  const allowedKeys = new Set([...requiredKeys, ...optionalKeys])
  return requiredKeys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
    && ownKeys.every((key) => typeof key === 'string' && allowedKeys.has(key))
}

function isDenseArray(value: unknown, maxLength: number, allowEmpty = true): value is unknown[] {
  if (!Array.isArray(value) || value.length > maxLength || (!allowEmpty && value.length === 0)) {
    return false
  }

  const ownKeys = Reflect.ownKeys(value)
  if (ownKeys.length !== value.length + 1 || !ownKeys.includes('length')) return false

  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) return false
  }

  return ownKeys.every((key) => (
    key === 'length'
    || (typeof key === 'string'
      && /^\d+$/.test(key)
      && Number(key) < value.length
      && String(Number(key)) === key)
  ))
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_ID_LENGTH
    && value === value.trim()
    && !/[\s\x00-\x1f\x7f]/u.test(value)
}

function isQuestionId(value: unknown): value is string {
  return isIdentifier(value) && !FORBIDDEN_RECORD_KEYS.has(value)
}

function isBoundedText(
  value: unknown,
  maxLength: number,
  allowEmpty = false,
): value is string {
  return typeof value === 'string'
    && value.length <= maxLength
    && (allowEmpty || value.length > 0)
    && (allowEmpty || value.trim().length > 0)
    && !value.includes('\0')
}

function isDisplayText(value: unknown, maxLength: number, allowEmpty = false): value is string {
  return isBoundedText(value, maxLength, allowEmpty) && value === value.trim()
}

function isNullableReason(value: unknown): value is string | null {
  return value === null || isDisplayText(value, MAX_REASON_LENGTH)
}

function isAbsoluteNormalizedPath(value: unknown): value is string {
  if (typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_PATH_LENGTH
    || value !== value.trim()
    || /[\x00-\x1f\x7f]/u.test(value)) {
    return false
  }

  const normalizedSeparators = value.replace(/\\/g, '/')
  let remainder: string

  if (/^[A-Za-z]:\//.test(normalizedSeparators)) {
    remainder = normalizedSeparators.slice(3)
  } else if (normalizedSeparators.startsWith('//')) {
    const uncSegments = normalizedSeparators.slice(2).split('/')
    if (uncSegments.length < 2 || uncSegments[0]?.length === 0 || uncSegments[1]?.length === 0) {
      return false
    }
    remainder = uncSegments.slice(2).join('/')
  } else if (normalizedSeparators.startsWith('/')) {
    remainder = normalizedSeparators.slice(1)
  } else {
    return false
  }

  if (remainder.length === 0) return true

  const segments = remainder.split('/')
  return segments.every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

function normalizedPathKey(path: string): string {
  const normalizedSeparators = path.replace(/\\/g, '/')
  return /^[A-Za-z]:\//.test(normalizedSeparators)
    || normalizedSeparators.startsWith('//')
    ? normalizedSeparators.toLowerCase()
    : normalizedSeparators
}

function isRuntime(value: unknown): value is AgentRuntimeKind {
  return value === 'claude-sdk' || value === 'codex-app-server'
}

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isUserInputOption(value: unknown): value is AgentHostUserInputOption {
  if (!isPlainRecord(value)
    || !hasExactKeys(value, ['label', 'description'])) {
    return false
  }

  return isDisplayText(value.label, MAX_OPTION_LABEL_LENGTH)
    && isDisplayText(value.description, MAX_OPTION_DESCRIPTION_LENGTH, true)
}

function isUserInputQuestion(value: unknown): value is AgentHostUserInputQuestion {
  if (!isPlainRecord(value)
    || !hasExactKeys(value, [
      'id',
      'header',
      'question',
      'required',
      'multiple',
      'allowsOther',
      'isSecret',
      'options',
    ])) {
    return false
  }

  if (!isQuestionId(value.id)
    || !isDisplayText(value.header, MAX_HEADER_LENGTH)
    || !isDisplayText(value.question, MAX_QUESTION_LENGTH)
    || typeof value.required !== 'boolean'
    || typeof value.multiple !== 'boolean'
    || typeof value.allowsOther !== 'boolean'
    || typeof value.isSecret !== 'boolean') {
    return false
  }

  if (value.options === null) return value.multiple === false
  if (value.isSecret || !isDenseArray(value.options, MAX_OPTIONS, false)) return false

  const labels = new Set<string>()
  for (const option of value.options) {
    if (!isUserInputOption(option) || labels.has(option.label)) return false
    labels.add(option.label)
  }

  return true
}

function isRequestedPermissionProfile(
  value: unknown,
): value is AgentHostRequestedPermissionProfile {
  if (!isPlainRecord(value) || !hasExactKeys(value, ['network', 'fileSystem'])) return false

  if (value.network !== null) {
    if (!isPlainRecord(value.network)
      || !hasExactKeys(value.network, ['access'])
      || value.network.access !== 'outbound') {
      return false
    }
  }

  if (!isDenseArray(value.fileSystem, MAX_FILE_SYSTEM_PERMISSIONS)) return false

  const fileSystemPermissions = new Set<string>()
  for (const permission of value.fileSystem) {
    if (!isPlainRecord(permission)
      || !hasExactKeys(permission, ['path', 'access'])
      || !isAbsoluteNormalizedPath(permission.path)
      || (permission.access !== 'read' && permission.access !== 'write')) {
      return false
    }

    const key = `${permission.access}\0${permission.path}`
    if (fileSystemPermissions.has(key)) return false
    fileSystemPermissions.add(key)
  }

  return value.network !== null || value.fileSystem.length > 0
}

function isFileChange(value: unknown): value is AgentHostFileChange {
  if (!isPlainRecord(value) || typeof value.kind !== 'string') return false

  if (value.kind === 'rename') {
    return hasExactKeys(value, ['kind', 'path', 'destinationPath', 'unifiedDiff'])
      && isAbsoluteNormalizedPath(value.path)
      && isAbsoluteNormalizedPath(value.destinationPath)
      && normalizedPathKey(value.path) !== normalizedPathKey(value.destinationPath)
      && isBoundedText(value.unifiedDiff, MAX_UNIFIED_DIFF_LENGTH, true)
  }

  return (value.kind === 'create' || value.kind === 'update' || value.kind === 'delete')
    && hasExactKeys(value, ['kind', 'path', 'unifiedDiff'])
    && isAbsoluteNormalizedPath(value.path)
    && isBoundedText(value.unifiedDiff, MAX_UNIFIED_DIFF_LENGTH, true)
}

function isFileChangeList(value: unknown): value is readonly AgentHostFileChange[] {
  if (!isDenseArray(value, MAX_FILE_CHANGES, false)) return false

  const changedPaths = new Set<string>()
  let totalUnifiedDiffLength = 0

  for (const change of value) {
    if (!isFileChange(change)) return false

    totalUnifiedDiffLength += change.unifiedDiff.length
    if (totalUnifiedDiffLength > MAX_TOTAL_UNIFIED_DIFF_LENGTH) return false

    const paths = change.kind === 'rename'
      ? [change.path, change.destinationPath]
      : [change.path]

    for (const path of paths) {
      const key = normalizedPathKey(path)
      if (changedPaths.has(key)) return false
      changedPaths.add(key)
    }
  }

  return true
}

function isInteraction(value: unknown): value is AgentHostInteraction {
  if (!isPlainRecord(value) || typeof value.kind !== 'string') return false

  switch (value.kind) {
    case 'command_execution':
      return hasExactKeys(value, ['kind', 'command', 'cwd', 'reason'])
        && isBoundedText(value.command, MAX_COMMAND_LENGTH)
        && isAbsoluteNormalizedPath(value.cwd)
        && isNullableReason(value.reason)
    case 'file_change':
      return hasExactKeys(value, ['kind', 'reason', 'grantRoot', 'changes'])
        && isNullableReason(value.reason)
        && (value.grantRoot === null || isAbsoluteNormalizedPath(value.grantRoot))
        && isFileChangeList(value.changes)
    case 'permissions':
      return hasExactKeys(value, [
        'kind',
        'cwd',
        'reason',
        'requestedPermissionProfile',
      ])
        && isAbsoluteNormalizedPath(value.cwd)
        && isNullableReason(value.reason)
        && isRequestedPermissionProfile(value.requestedPermissionProfile)
    case 'user_input': {
      if (!hasExactKeys(value, ['kind', 'questions'])
        || !isDenseArray(value.questions, MAX_QUESTIONS, false)) {
        return false
      }

      const questionIds = new Set<string>()
      for (const question of value.questions) {
        if (!isUserInputQuestion(question) || questionIds.has(question.id)) return false
        questionIds.add(question.id)
      }

      return true
    }
    default:
      return false
  }
}

function isRequestShape(value: unknown): value is AgentHostInteractionRequest {
  if (!isPlainRecord(value)
    || !hasExactKeys(value, [
      'schemaVersion',
      'requestId',
      'runtime',
      'sessionId',
      'runId',
      'providerSessionId',
      'turnId',
      'itemId',
      'createdAt',
      'interaction',
    ])) {
    return false
  }

  return value.schemaVersion === AGENT_HOST_INTERACTION_SCHEMA_VERSION
    && isIdentifier(value.requestId)
    && isRuntime(value.runtime)
    && isIdentifier(value.sessionId)
    && isIdentifier(value.runId)
    && isIdentifier(value.providerSessionId)
    && isIdentifier(value.turnId)
    && isIdentifier(value.itemId)
    && isTimestamp(value.createdAt)
    && isInteraction(value.interaction)
}

function isAnswerMap(value: unknown): value is Readonly<Record<string, readonly string[]>> {
  if (!isPlainRecord(value)) return false

  const questionIds = Reflect.ownKeys(value)
  if (questionIds.length > MAX_QUESTIONS
    || questionIds.some((key) => typeof key !== 'string' || !isQuestionId(key))) {
    return false
  }

  for (const questionId of questionIds) {
    if (typeof questionId !== 'string') return false

    const answers = value[questionId]
    if (!isDenseArray(answers, MAX_ANSWERS, false)) return false

    const uniqueAnswers = new Set<string>()
    for (const answer of answers) {
      if (!isBoundedText(answer, MAX_ANSWER_LENGTH) || uniqueAnswers.has(answer)) return false
      uniqueAnswers.add(answer)
    }
  }

  return true
}

function hasResponseIdentity(value: UnknownRecord): boolean {
  return isIdentifier(value.requestId)
    && isIdentifier(value.sessionId)
    && isIdentifier(value.turnId)
    && isIdentifier(value.itemId)
}

function isResponseShape(value: unknown): value is AgentHostInteractionResponse {
  if (!isPlainRecord(value) || typeof value.type !== 'string') return false

  if (value.type === 'approval') {
    return hasExactKeys(value, [
      'type',
      'interactionKind',
      'action',
      'requestId',
      'sessionId',
      'turnId',
      'itemId',
    ])
      && hasResponseIdentity(value)
      && (value.interactionKind === 'command_execution'
        || value.interactionKind === 'file_change'
        || value.interactionKind === 'permissions')
      && (value.action === 'allow_once'
        || value.action === 'allow_session'
        || value.action === 'deny'
        || value.action === 'cancel')
  }

  if (value.type !== 'user_input' || typeof value.action !== 'string') return false

  if (value.action === 'cancel') {
    return hasExactKeys(value, [
      'type',
      'action',
      'requestId',
      'sessionId',
      'turnId',
      'itemId',
    ]) && hasResponseIdentity(value)
  }

  if (value.action === 'submit') {
    return hasExactKeys(value, [
      'type',
      'action',
      'requestId',
      'sessionId',
      'turnId',
      'itemId',
      'answers',
    ])
      && hasResponseIdentity(value)
      && isAnswerMap(value.answers)
  }

  return false
}

function answersMatchQuestions(
  answers: Readonly<Record<string, readonly string[]>>,
  questions: readonly AgentHostUserInputQuestion[],
): boolean {
  const answerIds = Object.keys(answers)
  const questionsById = new Map(questions.map((question) => [question.id, question]))

  if (answerIds.some((answerId) => !questionsById.has(answerId))) return false

  for (const question of questions) {
    if (!Object.prototype.hasOwnProperty.call(answers, question.id)) {
      if (question.required) return false
      continue
    }

    const questionAnswers = answers[question.id]
    if (!questionAnswers) return false

    if (question.isSecret || question.options === null) {
      if (questionAnswers.length !== 1) return false
      continue
    }

    if (!question.multiple && questionAnswers.length !== 1) return false

    const optionLabels = new Set(question.options.map((option) => option.label))
    if (!question.allowsOther
      && questionAnswers.some((answer) => !optionLabels.has(answer))) {
      return false
    }
  }

  return true
}

/** Strict shape guard. It does not perform pending-request correlation. */
export function isAgentHostInteractionRequest(
  value: unknown,
): value is AgentHostInteractionRequest {
  try {
    return isRequestShape(value)
  } catch {
    return false
  }
}

export function parseAgentHostInteractionRequest(
  value: unknown,
): AgentHostInteractionRequest | null {
  return isAgentHostInteractionRequest(value) ? value : null
}

/** Strict response shape guard. Main IPC should use the correlated parser below. */
export function isAgentHostInteractionResponse(
  value: unknown,
): value is AgentHostInteractionResponse {
  try {
    return isResponseShape(value)
  } catch {
    return false
  }
}

export function agentHostInteractionResponseMatchesRequest(
  response: AgentHostInteractionResponse,
  request: AgentHostInteractionRequest,
): boolean {
  if (response.requestId !== request.requestId
    || response.sessionId !== request.sessionId
    || response.turnId !== request.turnId
    || response.itemId !== request.itemId) {
    return false
  }

  if (response.type === 'approval') {
    return request.interaction.kind !== 'user_input'
      && response.interactionKind === request.interaction.kind
  }

  return request.interaction.kind === 'user_input'
}

/**
 * Fail-closed parser for renderer IPC input.
 *
 * It checks the four Proma correlation identifiers, approval kind, and the
 * pending question schema. Validation returns only null on failure so secret
 * answers are never included in diagnostics or error messages.
 */
export function parseAgentHostInteractionResponse(
  value: unknown,
  request: AgentHostInteractionRequest,
): AgentHostInteractionResponse | null {
  try {
    if (!isRequestShape(request) || !isResponseShape(value)) return null
    if (!agentHostInteractionResponseMatchesRequest(value, request)) return null

    if (value.type === 'user_input'
      && value.action === 'submit'
      && request.interaction.kind === 'user_input'
      && !answersMatchQuestions(value.answers, request.interaction.questions)) {
      return null
    }

    return value
  } catch {
    return null
  }
}

export function isAgentHostInteractionResponseForRequest(
  value: unknown,
  request: AgentHostInteractionRequest,
): value is AgentHostInteractionResponse {
  return parseAgentHostInteractionResponse(value, request) !== null
}
