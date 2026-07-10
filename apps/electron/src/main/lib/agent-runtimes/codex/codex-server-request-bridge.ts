import path from 'node:path'
import {
  parseAgentHostInteractionRequest,
  type AgentHostFileChange,
  type AgentHostInteraction,
  type AgentHostInteractionResponse,
  type AgentHostRequestedPermissionProfile,
} from '@proma/shared'
import {
  AgentHostInteractionClosedError,
  type AgentHostInteractionRequestContext,
  type AgentHostInteractionService,
} from '../../agent-host-interaction-service'
import type {
  AppServerRequest,
  AppServerRequestHandler,
  AppServerRequestId,
  AppServerRequestResponder,
} from './app-server-transport'
import type { ServerRequest } from './protocol/0.139.0'
import type {
  AdditionalFileSystemPermissions,
  CommandAction,
  CommandExecutionApprovalDecision,
  CommandExecutionRequestApprovalParams,
  CommandExecutionRequestApprovalResponse,
  FileChangeApprovalDecision,
  FileChangeRequestApprovalParams,
  FileChangeRequestApprovalResponse,
  FileSystemPath,
  FileSystemSpecialPath,
  GrantedPermissionProfile,
  NetworkApprovalContext,
  NetworkPolicyAmendment,
  PermissionsRequestApprovalParams,
  PermissionsRequestApprovalResponse,
  RequestPermissionProfile,
  ToolRequestUserInputParams,
  ToolRequestUserInputResponse,
} from './protocol/0.139.0/v2'

export interface CodexServerRequestResolutionInput {
  readonly profileId: string
  readonly threadId: string
  readonly turnId: string
  readonly itemId: string
}

export interface CodexServerRequestResolution {
  readonly sessionId: string
  readonly runId: string
  readonly providerSessionId: string
  /** Resolver 必须返回已 canonicalize 的 active run workspace root。 */
  readonly workspaceRoot: string
  /** 仅 fileChange approval 使用；resolver 已从对应 item/started 解析完成。 */
  readonly changes?: readonly AgentHostFileChange[]
}

export type CodexServerRequestResolver = (
  input: CodexServerRequestResolutionInput,
) => CodexServerRequestResolution | null | undefined | Promise<
  CodexServerRequestResolution | null | undefined
>

export interface CodexProviderRequestMapping {
  readonly profileId: string
  readonly providerRequestId: AppServerRequestId
  readonly threadId: string
  readonly turnId: string
  readonly itemId: string
  readonly hostRequestId: string
}

export interface CodexProviderRequestMappingLifecycle {
  /** Runs synchronously before the Host request is published to renderer code. */
  readonly mapped?: (mapping: CodexProviderRequestMapping) => void
  /** Runs exactly once before the provider response is written. */
  readonly settled?: (mapping: CodexProviderRequestMapping) => void
}

export interface CodexServerRequestBridgeOptions {
  readonly profileId: string
  readonly interactionService: AgentHostInteractionService
  readonly resolve: CodexServerRequestResolver
  readonly mappingLifecycle?: CodexProviderRequestMappingLifecycle
}

type SupportedMethod = Extract<
  ServerRequest,
  {
    method:
      | 'item/commandExecution/requestApproval'
      | 'item/fileChange/requestApproval'
      | 'item/permissions/requestApproval'
      | 'item/tool/requestUserInput'
  }
>['method']

interface Correlation {
  readonly threadId: string
  readonly turnId: string
  readonly itemId: string
}

interface PreparedInteraction {
  readonly context: AgentHostInteractionRequestContext
  readonly permissionGrant?: GrantedPermissionProfile
}

interface ProjectedPermissionProfile {
  readonly requested: AgentHostRequestedPermissionProfile
  readonly grant: GrantedPermissionProfile
}

type UnknownRecord = Record<string, unknown>

const SUPPORTED_METHODS = new Set<string>([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
] satisfies readonly SupportedMethod[])

const METHOD_NOT_FOUND = Object.freeze({
  code: -32601,
  message: 'Method not found',
})

const INVALID_PARAMS = Object.freeze({
  code: -32602,
  message: 'Invalid params',
})

const EMPTY_PERMISSION_RESPONSE = Object.freeze({
  permissions: Object.freeze({}),
  scope: 'turn' as const,
}) satisfies PermissionsRequestApprovalResponse

const EMPTY_USER_INPUT_RESPONSE = Object.freeze({
  answers: Object.freeze({}),
}) satisfies ToolRequestUserInputResponse

const APPROVAL_DECISIONS = Object.freeze({
  allow_once: 'accept',
  allow_session: 'acceptForSession',
  deny: 'decline',
  cancel: 'cancel',
} as const)

const REQUIRED_CORRELATION_KEYS = ['threadId', 'turnId', 'itemId'] as const
const COMMAND_REQUIRED_KEYS = [...REQUIRED_CORRELATION_KEYS, 'startedAtMs'] as const
const COMMAND_OPTIONAL_KEYS = [
  'approvalId',
  'reason',
  'networkApprovalContext',
  'command',
  'cwd',
  'commandActions',
  'proposedExecpolicyAmendment',
  'proposedNetworkPolicyAmendments',
] as const
const FILE_OPTIONAL_KEYS = ['reason', 'grantRoot'] as const
const PERMISSIONS_REQUIRED_KEYS = [
  ...COMMAND_REQUIRED_KEYS,
  'environmentId',
  'cwd',
  'reason',
  'permissions',
] as const
const RESOLUTION_REQUIRED_KEYS = [
  'sessionId',
  'runId',
  'providerSessionId',
  'workspaceRoot',
] as const

/** Pure main-process adapter. Production transport wiring is intentionally external. */
export class CodexServerRequestBridge {
  private readonly profileId: string
  private readonly interactionService: AgentHostInteractionService
  private readonly resolve: CodexServerRequestResolver
  private readonly onProviderRequestMapped?: CodexProviderRequestMappingLifecycle['mapped']
  private readonly onProviderRequestSettled?: CodexProviderRequestMappingLifecycle['settled']

  constructor(options: CodexServerRequestBridgeOptions) {
    const mappingLifecycle = isPlainRecord(options)
      ? options.mappingLifecycle
      : undefined
    if (!isPlainRecord(options)
      || !isIdentifier(options.profileId)
      || !(options.interactionService instanceof Object)
      || typeof options.interactionService.request !== 'function'
      || typeof options.resolve !== 'function'
      || !isMappingLifecycle(mappingLifecycle)) {
      throw new TypeError('Codex server request bridge options are invalid')
    }

    this.profileId = options.profileId
    this.interactionService = options.interactionService
    this.resolve = options.resolve
    this.onProviderRequestMapped = mappingLifecycle?.mapped
    this.onProviderRequestSettled = mappingLifecycle?.settled
  }

  readonly handle: AppServerRequestHandler = async (
    request: AppServerRequest,
    responder: AppServerRequestResponder,
  ): Promise<void> => {
    try {
      const method = ownDataValue(request, 'method')
      if (typeof method !== 'string' || !SUPPORTED_METHODS.has(method)) {
        await safelyError(responder, METHOD_NOT_FOUND)
        return
      }

      const providerRequestId = ownDataValue(request, 'id')
      if (!isProviderRequestId(providerRequestId)) {
        await safelyError(responder, INVALID_PARAMS)
        return
      }

      const params = clonePlainRecord(ownDataValue(request, 'params'))
      if (!params) {
        await safelyError(responder, INVALID_PARAMS)
        return
      }

      const prepared = await this.prepare(method as SupportedMethod, params)
      if (!prepared) {
        await safelyError(responder, INVALID_PARAMS)
        return
      }

      await this.requestInteraction(
        method as SupportedMethod,
        prepared,
        providerRequestId,
        responder,
      )
    } catch {
      await safelyError(responder, INVALID_PARAMS)
    }
  }

  private async prepare(
    method: SupportedMethod,
    params: UnknownRecord,
  ): Promise<PreparedInteraction | null> {
    const correlation = parseCorrelation(params)
    if (!correlation || !paramsMatchMethod(method, params)) return null

    let unresolved: CodexServerRequestResolution | null | undefined
    try {
      unresolved = await this.resolve({
        profileId: this.profileId,
        ...correlation,
      })
    } catch {
      return null
    }

    const resolution = cloneResolution(unresolved)
    if (!resolution
      || resolution.providerSessionId !== correlation.threadId
      || !isAbsoluteNormalizedPath(resolution.workspaceRoot)) {
      return null
    }

    let interaction: AgentHostInteraction
    let permissionGrant: GrantedPermissionProfile | undefined

    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const commandParams = params as unknown as CommandExecutionRequestApprovalParams
        if (typeof commandParams.command !== 'string'
          || typeof commandParams.cwd !== 'string'
          || !samePath(commandParams.cwd, resolution.workspaceRoot)) {
          return null
        }
        interaction = {
          kind: 'command_execution',
          command: commandParams.command,
          cwd: commandParams.cwd,
          reason: commandParams.reason ?? null,
        }
        break
      }
      case 'item/fileChange/requestApproval': {
        const fileParams = params as unknown as FileChangeRequestApprovalParams
        if (!resolution.changes || resolution.changes.length === 0) return null
        interaction = {
          kind: 'file_change',
          reason: fileParams.reason ?? null,
          grantRoot: fileParams.grantRoot ?? null,
          changes: resolution.changes,
        }
        break
      }
      case 'item/permissions/requestApproval': {
        const permissionParams = params as unknown as PermissionsRequestApprovalParams
        if (!samePath(permissionParams.cwd, resolution.workspaceRoot)) return null
        const projected = projectPermissionProfile(
          permissionParams.permissions,
          resolution.workspaceRoot,
        )
        if (!projected) return null
        permissionGrant = projected.grant
        interaction = {
          kind: 'permissions',
          cwd: permissionParams.cwd,
          reason: permissionParams.reason,
          requestedPermissionProfile: projected.requested,
        }
        break
      }
      case 'item/tool/requestUserInput': {
        const inputParams = params as unknown as ToolRequestUserInputParams
        interaction = {
          kind: 'user_input',
          questions: inputParams.questions.map(question => ({
            id: question.id,
            header: question.header,
            question: question.question,
            allowsOther: question.isOther,
            isSecret: question.isSecret,
            options: question.options?.map(option => ({
              label: option.label,
              description: option.description,
            })) ?? null,
          })),
        }
        break
      }
    }

    const validated = parseAgentHostInteractionRequest({
      schemaVersion: 1,
      requestId: 'codex-server-request-validation',
      runtime: 'codex-app-server',
      sessionId: resolution.sessionId,
      runId: resolution.runId,
      providerSessionId: resolution.providerSessionId,
      turnId: correlation.turnId,
      itemId: correlation.itemId,
      createdAt: 0,
      interaction,
    })
    if (!validated
      || !interactionPathsAreContained(validated.interaction, resolution.workspaceRoot)) {
      return null
    }

    return {
      context: {
        runtime: validated.runtime,
        sessionId: validated.sessionId,
        runId: validated.runId,
        providerSessionId: validated.providerSessionId,
        turnId: validated.turnId,
        itemId: validated.itemId,
        interaction: validated.interaction,
      },
      ...(permissionGrant === undefined ? {} : { permissionGrant }),
    }
  }

  private async requestInteraction(
    method: SupportedMethod,
    prepared: PreparedInteraction,
    providerRequestId: AppServerRequestId,
    responder: AppServerRequestResponder,
  ): Promise<void> {
    let mapping: CodexProviderRequestMapping | undefined
    let providerResult: unknown

    try {
      const needsMapping = this.onProviderRequestMapped !== undefined
        || this.onProviderRequestSettled !== undefined
      const response = await this.interactionService.request(
        prepared.context,
        needsMapping
          ? {
              onCreated: (hostRequestId) => {
                mapping = Object.freeze({
                  profileId: this.profileId,
                  providerRequestId,
                  threadId: prepared.context.providerSessionId,
                  turnId: prepared.context.turnId,
                  itemId: prepared.context.itemId,
                  hostRequestId,
                })
                const mapped = this.onProviderRequestMapped
                if (mapped) mapped(mapping)
              },
            }
          : undefined,
      )
      providerResult = this.projectProviderResult(method, prepared, response)
    } catch (error) {
      providerResult = brokerFailureResult(
        method,
        error instanceof AgentHostInteractionClosedError,
      )
    }

    if (mapping && !this.notifyProviderRequestSettled(mapping)) {
      providerResult = brokerFailureResult(method, false)
    }
    await safelyResult(responder, providerResult)
  }

  private projectProviderResult(
    method: SupportedMethod,
    prepared: PreparedInteraction,
    response: AgentHostInteractionResponse,
  ): unknown {
    if (method === 'item/tool/requestUserInput') {
      if (response.type !== 'user_input' || response.action !== 'submit') {
        return EMPTY_USER_INPUT_RESPONSE
      }

      const answers: ToolRequestUserInputResponse['answers'] = {}
      for (const [questionId, values] of Object.entries(response.answers)) {
        answers[questionId] = { answers: [...values] }
      }
      return { answers } satisfies ToolRequestUserInputResponse
    }

    if (response.type !== 'approval') return brokerFailureResult(method, false)

    if (method === 'item/permissions/requestApproval') {
      if ((response.action === 'allow_once' || response.action === 'allow_session')
        && prepared.permissionGrant) {
        return {
          permissions: prepared.permissionGrant,
          scope: response.action === 'allow_once' ? 'turn' : 'session',
        } satisfies PermissionsRequestApprovalResponse
      }
      return EMPTY_PERMISSION_RESPONSE
    }

    const decision = APPROVAL_DECISIONS[response.action]
    if (method === 'item/commandExecution/requestApproval') {
      return {
        decision: decision satisfies CommandExecutionApprovalDecision,
      } satisfies CommandExecutionRequestApprovalResponse
    }
    return {
      decision: decision satisfies FileChangeApprovalDecision,
    } satisfies FileChangeRequestApprovalResponse
  }

  private notifyProviderRequestSettled(mapping: CodexProviderRequestMapping): boolean {
    const settled = this.onProviderRequestSettled
    if (!settled) return true
    try {
      settled(mapping)
      return true
    } catch {
      // A stale private mapping must never turn into an approval or terminate transport.
      return false
    }
  }
}

function brokerFailureResult(method: SupportedMethod, closed: boolean): unknown {
  if (method === 'item/tool/requestUserInput') return EMPTY_USER_INPUT_RESPONSE
  if (method === 'item/permissions/requestApproval') return EMPTY_PERMISSION_RESPONSE
  return { decision: closed ? 'cancel' : 'decline' }
}

function isMappingLifecycle(
  value: unknown,
): value is CodexProviderRequestMappingLifecycle | undefined {
  if (value === undefined) return true
  return isPlainRecord(value)
    && hasExactKeys(value, [], ['mapped', 'settled'])
    && (!hasOwn(value, 'mapped')
      || value.mapped === undefined
      || typeof value.mapped === 'function')
    && (!hasOwn(value, 'settled')
      || value.settled === undefined
      || typeof value.settled === 'function')
}

function isProviderRequestId(value: unknown): value is AppServerRequestId {
  return typeof value === 'string'
    || (typeof value === 'number' && Number.isSafeInteger(value))
}

function paramsMatchMethod(method: SupportedMethod, params: UnknownRecord): boolean {
  switch (method) {
    case 'item/commandExecution/requestApproval':
      return hasExactKeys(params, COMMAND_REQUIRED_KEYS, COMMAND_OPTIONAL_KEYS)
        && isStartedAt(params.startedAtMs)
        && isOptionalNullableString(params, 'approvalId')
        && isOptionalNullableString(params, 'reason')
        && isOptionalNullableNetworkApprovalContext(params, 'networkApprovalContext')
        && isOptionalNullableString(params, 'command')
        && isOptionalNullableString(params, 'cwd')
        && isOptionalNullableCommandActions(params, 'commandActions')
        && isOptionalNullableStringArray(params, 'proposedExecpolicyAmendment')
        && isOptionalNullableNetworkPolicyAmendments(
          params,
          'proposedNetworkPolicyAmendments',
        )
    case 'item/fileChange/requestApproval':
      return hasExactKeys(params, COMMAND_REQUIRED_KEYS, FILE_OPTIONAL_KEYS)
        && isStartedAt(params.startedAtMs)
        && isOptionalNullableString(params, 'reason')
        && isOptionalNullableString(params, 'grantRoot')
    case 'item/permissions/requestApproval':
      return hasExactKeys(params, PERMISSIONS_REQUIRED_KEYS)
        && isStartedAt(params.startedAtMs)
        && isNullableString(params.environmentId)
        && typeof params.cwd === 'string'
        && isNullableString(params.reason)
        && isPlainRecord(params.permissions)
    case 'item/tool/requestUserInput':
      return hasExactKeys(params, [...REQUIRED_CORRELATION_KEYS, 'questions'])
        && isDenseArray(params.questions)
        && params.questions.every(isUserInputQuestion)
  }
}

function parseCorrelation(params: UnknownRecord): Correlation | null {
  const threadId = params.threadId
  const turnId = params.turnId
  const itemId = params.itemId
  return isIdentifier(threadId) && isIdentifier(turnId) && isIdentifier(itemId)
    ? { threadId, turnId, itemId }
    : null
}

function cloneResolution(value: unknown): CodexServerRequestResolution | null {
  const record = clonePlainRecord(value)
  if (!record
    || !hasExactKeys(record, RESOLUTION_REQUIRED_KEYS, ['changes'])
    || !isIdentifier(record.sessionId)
    || !isIdentifier(record.runId)
    || !isIdentifier(record.providerSessionId)
    || typeof record.workspaceRoot !== 'string'
    || (hasOwn(record, 'changes') && !isDenseArray(record.changes))) {
    return null
  }
  return record as unknown as CodexServerRequestResolution
}

function projectPermissionProfile(
  value: RequestPermissionProfile,
  workspaceRoot: string,
): ProjectedPermissionProfile | null {
  if (!isPlainRecord(value)
    || !hasExactKeys(value, ['network', 'fileSystem'])) {
    return null
  }

  let requestedNetwork: AgentHostRequestedPermissionProfile['network'] = null
  let requestedFileSystem: AgentHostRequestedPermissionProfile['fileSystem'] = []
  const grant: GrantedPermissionProfile = {}

  if (value.network !== null) {
    if (!isPlainRecord(value.network)
      || !hasExactKeys(value.network, ['enabled'])
      || (value.network.enabled !== true
        && value.network.enabled !== false
        && value.network.enabled !== null)) {
      return null
    }
    if (value.network.enabled === true) {
      requestedNetwork = { access: 'outbound' }
      grant.network = { enabled: true }
    }
  }

  if (value.fileSystem !== null) {
    const projected = projectFileSystemPermissions(value.fileSystem, workspaceRoot)
    if (!projected) return null
    requestedFileSystem = projected.requested
    if (projected.hasPositivePermission) grant.fileSystem = projected.grant
  }

  return requestedNetwork !== null || requestedFileSystem.length > 0
    ? {
      requested: {
        network: requestedNetwork,
        fileSystem: requestedFileSystem,
      },
      grant,
    }
    : null
}

function projectFileSystemPermissions(
  value: AdditionalFileSystemPermissions,
  workspaceRoot: string,
): {
  requested: AgentHostRequestedPermissionProfile['fileSystem']
  grant: AdditionalFileSystemPermissions
  hasPositivePermission: boolean
} | null {
  if (!isPlainRecord(value)
    || !hasExactKeys(value, ['read', 'write'], ['globScanMaxDepth', 'entries'])
    || !isNullableStringArray(value.read)
    || !isNullableStringArray(value.write)
    || (hasOwn(value, 'globScanMaxDepth')
      && (!Number.isSafeInteger(value.globScanMaxDepth) || Number(value.globScanMaxDepth) < 0))
    || (hasOwn(value, 'entries') && !isDenseArray(value.entries))) {
    return null
  }

  const requested: Array<{ path: string; access: 'read' | 'write' }> = []
  const seen = new Set<string>()
  const add = (candidate: string, access: 'read' | 'write'): boolean => {
    if (!isPathContained(candidate, workspaceRoot)) return false
    const key = `${access}\0${pathKey(candidate)}`
    if (!seen.has(key)) {
      seen.add(key)
      requested.push({ path: candidate, access })
    }
    return true
  }

  for (const candidate of value.read ?? []) {
    if (!add(candidate, 'read')) return null
  }
  for (const candidate of value.write ?? []) {
    if (!add(candidate, 'write')) return null
  }

  if (value.entries) {
    for (const entry of value.entries) {
      if (!isPlainRecord(entry)
        || !hasExactKeys(entry, ['path', 'access'])
        || (entry.access !== 'read' && entry.access !== 'write' && entry.access !== 'deny')
        || !isFileSystemPath(entry.path)) {
        return null
      }
      if (entry.access === 'deny') continue
      if (entry.path.type !== 'path' || !add(entry.path.path, entry.access)) return null
    }
  }

  return {
    requested,
    grant: structuredClone(value),
    hasPositivePermission: requested.length > 0,
  }
}

function interactionPathsAreContained(
  interaction: AgentHostInteraction,
  workspaceRoot: string,
): boolean {
  switch (interaction.kind) {
    case 'command_execution':
      return samePath(interaction.cwd, workspaceRoot)
    case 'file_change':
      return (interaction.grantRoot === null
        || isPathContained(interaction.grantRoot, workspaceRoot))
        && interaction.changes.every(change => isPathContained(change.path, workspaceRoot)
          && (change.kind !== 'rename'
            || isPathContained(change.destinationPath, workspaceRoot)))
    case 'permissions':
      return samePath(interaction.cwd, workspaceRoot)
        && interaction.requestedPermissionProfile.fileSystem.every(permission =>
          isPathContained(permission.path, workspaceRoot))
    case 'user_input':
      return true
  }
}

function isFileSystemPath(value: unknown): value is FileSystemPath {
  if (!isPlainRecord(value) || typeof value.type !== 'string') return false
  if (value.type === 'path') {
    return hasExactKeys(value, ['type', 'path']) && typeof value.path === 'string'
  }
  if (value.type === 'glob_pattern') {
    return hasExactKeys(value, ['type', 'pattern']) && typeof value.pattern === 'string'
  }
  return value.type === 'special'
    && hasExactKeys(value, ['type', 'value'])
    && isFileSystemSpecialPath(value.value)
}

function isFileSystemSpecialPath(value: unknown): value is FileSystemSpecialPath {
  if (!isPlainRecord(value) || typeof value.kind !== 'string') return false
  switch (value.kind) {
    case 'root':
    case 'minimal':
    case 'tmpdir':
    case 'slash_tmp':
      return hasExactKeys(value, ['kind'])
    case 'project_roots':
      return hasExactKeys(value, ['kind', 'subpath']) && isNullableString(value.subpath)
    case 'unknown':
      return hasExactKeys(value, ['kind', 'path', 'subpath'])
        && typeof value.path === 'string'
        && isNullableString(value.subpath)
    default:
      return false
  }
}

function isUserInputQuestion(value: unknown): boolean {
  if (!isPlainRecord(value)
    || !hasExactKeys(value, [
      'id',
      'header',
      'question',
      'isOther',
      'isSecret',
      'options',
    ])
    || typeof value.id !== 'string'
    || typeof value.header !== 'string'
    || typeof value.question !== 'string'
    || typeof value.isOther !== 'boolean'
    || typeof value.isSecret !== 'boolean') {
    return false
  }
  return value.options === null
    || (isDenseArray(value.options)
      && value.options.every(option => isPlainRecord(option)
        && hasExactKeys(option, ['label', 'description'])
        && typeof option.label === 'string'
        && typeof option.description === 'string'))
}

function isAbsoluteNormalizedPath(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 4_096
    && value === value.trim()
    && !/[\x00-\x1f\x7f]/u.test(value)
    && path.isAbsolute(value)
    && path.resolve(value) === value
}

function samePath(left: string, right: string): boolean {
  return isAbsoluteNormalizedPath(left)
    && isAbsoluteNormalizedPath(right)
    && path.relative(right, left) === ''
}

function isPathContained(candidate: string, root: string): boolean {
  if (!isAbsoluteNormalizedPath(candidate) || !isAbsoluteNormalizedPath(root)) return false
  const relative = path.relative(root, candidate)
  return relative === ''
    || (relative !== '..'
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative))
}

function pathKey(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

function isStartedAt(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 256
    && value === value.trim()
    && !/[\s\x00-\x1f\x7f]/u.test(value)
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isOptionalNullableString(value: UnknownRecord, key: string): boolean {
  return !hasOwn(value, key) || isNullableString(value[key])
}

function isOptionalNullableNetworkApprovalContext(
  value: UnknownRecord,
  key: string,
): boolean {
  if (!hasOwn(value, key) || value[key] === null) return true
  return isNetworkApprovalContext(value[key])
}

function isNetworkApprovalContext(value: unknown): value is NetworkApprovalContext {
  return isPlainRecord(value)
    && hasExactKeys(value, ['host', 'protocol'])
    && typeof value.host === 'string'
    && (value.protocol === 'http'
      || value.protocol === 'https'
      || value.protocol === 'socks5Tcp'
      || value.protocol === 'socks5Udp')
}

function isOptionalNullableCommandActions(value: UnknownRecord, key: string): boolean {
  if (!hasOwn(value, key) || value[key] === null) return true
  return isDenseArray(value[key]) && value[key].every(isCommandAction)
}

function isCommandAction(value: unknown): value is CommandAction {
  if (!isPlainRecord(value) || typeof value.type !== 'string') return false
  switch (value.type) {
    case 'read':
      return hasExactKeys(value, ['type', 'command', 'name', 'path'])
        && typeof value.command === 'string'
        && typeof value.name === 'string'
        && isAbsoluteNormalizedPath(value.path)
    case 'listFiles':
      return hasExactKeys(value, ['type', 'command', 'path'])
        && typeof value.command === 'string'
        && isNullableString(value.path)
    case 'search':
      return hasExactKeys(value, ['type', 'command', 'query', 'path'])
        && typeof value.command === 'string'
        && isNullableString(value.query)
        && isNullableString(value.path)
    case 'unknown':
      return hasExactKeys(value, ['type', 'command']) && typeof value.command === 'string'
    default:
      return false
  }
}

function isOptionalNullableNetworkPolicyAmendments(
  value: UnknownRecord,
  key: string,
): boolean {
  if (!hasOwn(value, key) || value[key] === null) return true
  return isDenseArray(value[key]) && value[key].every(isNetworkPolicyAmendment)
}

function isNetworkPolicyAmendment(value: unknown): value is NetworkPolicyAmendment {
  return isPlainRecord(value)
    && hasExactKeys(value, ['host', 'action'])
    && typeof value.host === 'string'
    && (value.action === 'allow' || value.action === 'deny')
}

function isOptionalNullableStringArray(value: UnknownRecord, key: string): boolean {
  return !hasOwn(value, key) || isNullableStringArray(value[key])
}

function isNullableStringArray(value: unknown): value is string[] | null {
  return value === null
    || (isDenseArray(value) && value.every(item => typeof item === 'string'))
}

function isDenseArray(value: unknown): value is unknown[] {
  if (!Array.isArray(value)) return false
  const keys = Reflect.ownKeys(value)
  if (keys.length !== value.length + 1 || !keys.includes('length')) return false
  for (let index = 0; index < value.length; index += 1) {
    if (!hasOwn(value, index)) return false
  }
  return keys.every(key => key === 'length'
    || (typeof key === 'string'
      && /^\d+$/.test(key)
      && Number(key) < value.length
      && String(Number(key)) === key))
}

function isPlainRecord(value: unknown): value is UnknownRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasExactKeys(
  value: UnknownRecord,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Reflect.ownKeys(value)
  if (keys.some(key => typeof key !== 'string')) return false
  const allowed = new Set([...required, ...optional])
  return required.every(key => hasOwn(value, key))
    && keys.every(key => typeof key === 'string' && allowed.has(key))
}

function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function ownDataValue(value: unknown, key: string): unknown {
  try {
    if (typeof value !== 'object' || value === null) return undefined
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return descriptor && 'value' in descriptor ? descriptor.value : undefined
  } catch {
    return undefined
  }
}

function clonePlainRecord(value: unknown): UnknownRecord | null {
  try {
    const cloned = structuredClone(value)
    return isPlainRecord(cloned) ? cloned : null
  } catch {
    return null
  }
}

async function safelyResult(
  responder: AppServerRequestResponder,
  value: unknown,
): Promise<void> {
  try {
    await responder.result(value)
  } catch {
    // Responder 已 claim 或 transport 已关闭时，不能反向终止 transport。
  }
}

async function safelyError(
  responder: AppServerRequestResponder,
  error: { readonly code: number; readonly message: string },
): Promise<void> {
  try {
    await responder.error(error)
  } catch {
    // 同上；每个 provider request 至多由 responder 自己持有一次结果。
  }
}
