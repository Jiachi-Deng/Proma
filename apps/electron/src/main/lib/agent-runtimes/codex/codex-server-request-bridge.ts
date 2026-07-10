import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { types as nodeUtilTypes } from 'node:util'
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
  McpServerElicitationRequestResponse,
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
  readonly createSyntheticItemId?: () => string
}

type SupportedMethod = Extract<
  ServerRequest,
  {
    method:
      | 'item/commandExecution/requestApproval'
      | 'item/fileChange/requestApproval'
      | 'item/permissions/requestApproval'
      | 'item/tool/requestUserInput'
      | 'mcpServer/elicitation/request'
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
  readonly elicitationFields?: readonly ElicitationField[]
}

interface PreparedMcpForm {
  readonly correlation: Correlation
  readonly interaction: Extract<AgentHostInteraction, { readonly kind: 'user_input' }>
  readonly fields: readonly ElicitationField[]
}

type McpPreparation =
  | { readonly kind: 'cancel' }
  | { readonly kind: 'form'; readonly form: PreparedMcpForm }
  | { readonly kind: 'invalid' }

interface ElicitationOption {
  readonly label: string
  readonly description: string
  readonly value: string
}

interface ElicitationFieldBase {
  readonly id: string
  readonly header: string
  readonly question: string
  readonly required: boolean
  readonly multiple: boolean
}

interface ElicitationStringField extends ElicitationFieldBase {
  readonly kind: 'string'
  readonly minLength: number
  readonly maxLength: number
  readonly multiple: false
}

interface ElicitationNumberField extends ElicitationFieldBase {
  readonly kind: 'number' | 'integer'
  readonly minimum?: number
  readonly maximum?: number
  readonly multiple: false
}

interface ElicitationBooleanField extends ElicitationFieldBase {
  readonly kind: 'boolean'
  readonly multiple: false
}

interface ElicitationEnumField extends ElicitationFieldBase {
  readonly kind: 'enum'
  readonly options: readonly ElicitationOption[]
  readonly minItems: number
  readonly maxItems: number
}

type ElicitationField =
  | ElicitationStringField
  | ElicitationNumberField
  | ElicitationBooleanField
  | ElicitationEnumField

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
  'mcpServer/elicitation/request',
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

const MCP_ELICITATION_CANCEL_RESPONSE = Object.freeze({
  action: 'cancel' as const,
  content: null,
  _meta: null,
}) satisfies McpServerElicitationRequestResponse

const MCP_ELICITATION_DECLINE_RESPONSE = Object.freeze({
  action: 'decline' as const,
  content: null,
  _meta: null,
}) satisfies McpServerElicitationRequestResponse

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

const MCP_FORM_REQUIRED_KEYS = [
  'threadId',
  'turnId',
  'serverName',
  'mode',
  '_meta',
  'message',
  'requestedSchema',
] as const

const MAX_ELICITATION_FIELDS = 32
const MAX_ELICITATION_OPTIONS = 64
const MAX_ELICITATION_HEADER_LENGTH = 256
const MAX_ELICITATION_MESSAGE_LENGTH = 4_096
const MAX_ELICITATION_OPTION_LABEL_LENGTH = 512
const MAX_ELICITATION_OPTION_DESCRIPTION_LENGTH = 2_048
const MAX_ELICITATION_VALUE_LENGTH = 8_192
const MAX_ELICITATION_SCHEMA_URI_LENGTH = 512
const MAX_SAFE_CLONE_DEPTH = 32
const MAX_SAFE_CLONE_NODES = 8_192
const FORBIDDEN_FORM_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const SYNTHETIC_ITEM_ID_PATTERN = /^mcp-elicitation-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
const JSON_NUMBER_PATTERN = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/u

/** Pure main-process adapter. Production transport wiring is intentionally external. */
export class CodexServerRequestBridge {
  private readonly profileId: string
  private readonly interactionService: AgentHostInteractionService
  private readonly resolve: CodexServerRequestResolver
  private readonly onProviderRequestMapped?: CodexProviderRequestMappingLifecycle['mapped']
  private readonly onProviderRequestSettled?: CodexProviderRequestMappingLifecycle['settled']
  private readonly createSyntheticItemId: () => string

  constructor(options: CodexServerRequestBridgeOptions) {
    const mappingLifecycle = isPlainRecord(options)
      ? options.mappingLifecycle
      : undefined
    const createSyntheticItemId = isPlainRecord(options)
      ? options.createSyntheticItemId ?? defaultCreateSyntheticItemId
      : undefined
    if (!isPlainRecord(options)
      || !isIdentifier(options.profileId)
      || !(options.interactionService instanceof Object)
      || typeof options.interactionService.request !== 'function'
      || typeof options.resolve !== 'function'
      || !isMappingLifecycle(mappingLifecycle)
      || typeof createSyntheticItemId !== 'function') {
      throw new TypeError('Codex server request bridge options are invalid')
    }

    this.profileId = options.profileId
    this.interactionService = options.interactionService
    this.resolve = options.resolve
    this.onProviderRequestMapped = mappingLifecycle?.mapped
    this.onProviderRequestSettled = mappingLifecycle?.settled
    this.createSyntheticItemId = createSyntheticItemId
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

      let mcpForm: PreparedMcpForm | undefined
      if (method === 'mcpServer/elicitation/request') {
        const mcpPreparation = prepareMcpRequest(params, this.createSyntheticItemId)
        if (mcpPreparation.kind === 'cancel') {
          await safelyResult(responder, MCP_ELICITATION_CANCEL_RESPONSE)
          return
        }
        if (mcpPreparation.kind === 'invalid') {
          await safelyError(responder, INVALID_PARAMS)
          return
        }
        mcpForm = mcpPreparation.form
      }

      const prepared = await this.prepare(method as SupportedMethod, params, mcpForm)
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
    mcpForm?: PreparedMcpForm,
  ): Promise<PreparedInteraction | null> {
    const correlation = mcpForm?.correlation ?? parseCorrelation(params)
    if (!correlation || (!mcpForm && !paramsMatchMethod(method, params))) return null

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
            required: true,
            multiple: question.options !== null,
            options: question.options?.map(option => ({
              label: option.label,
              description: option.description,
            })) ?? null,
          })),
        }
        break
      }
      case 'mcpServer/elicitation/request': {
        if (!mcpForm) return null
        interaction = mcpForm.interaction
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
      ...(mcpForm === undefined ? {} : { elicitationFields: mcpForm.fields }),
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
    if (method === 'mcpServer/elicitation/request') {
      if (response.type !== 'user_input' || response.action !== 'submit') {
        return MCP_ELICITATION_CANCEL_RESPONSE
      }
      if (!prepared.elicitationFields) return MCP_ELICITATION_DECLINE_RESPONSE

      const content = projectMcpElicitationContent(
        prepared.elicitationFields,
        response.answers,
      )
      return content === null
        ? MCP_ELICITATION_DECLINE_RESPONSE
        : {
            action: 'accept',
            content,
            _meta: null,
          } satisfies McpServerElicitationRequestResponse
    }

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

function defaultCreateSyntheticItemId(): string {
  return `mcp-elicitation-${randomUUID()}`
}

function prepareMcpRequest(
  params: UnknownRecord,
  createSyntheticItemId: () => string,
): McpPreparation {
  // URL elicitations cannot be rendered safely by the current trusted Host UI.
  // A standalone elicitation also cannot satisfy the active-turn correlation contract.
  if (params.mode === 'url' || params.turnId === null) return { kind: 'cancel' }

  if (!hasExactKeys(params, MCP_FORM_REQUIRED_KEYS)
    || params.mode !== 'form'
    || !isIdentifier(params.threadId)
    || !isIdentifier(params.turnId)
    || !isDisplayText(params.serverName, MAX_ELICITATION_HEADER_LENGTH)
    || !isDisplayText(params.message, MAX_ELICITATION_MESSAGE_LENGTH)
    || !isBoundedJsonValue(params._meta)) {
    return { kind: 'invalid' }
  }

  const fields = compileMcpElicitationSchema(params.requestedSchema, params.message)
  if (!fields) return { kind: 'invalid' }

  let itemId: string
  try {
    itemId = createSyntheticItemId()
  } catch {
    return { kind: 'invalid' }
  }
  if (!SYNTHETIC_ITEM_ID_PATTERN.test(itemId)) return { kind: 'invalid' }

  const questions = fields.map(field => ({
    id: field.id,
    header: field.header,
    question: field.question,
    allowsOther: false,
    isSecret: false,
    required: field.required,
    multiple: field.multiple,
    options: elicitationQuestionOptions(field),
  }))

  return {
    kind: 'form',
    form: {
      correlation: {
        threadId: params.threadId,
        turnId: params.turnId,
        itemId,
      },
      interaction: {
        kind: 'user_input',
        questions,
      },
      fields,
    },
  }
}

function compileMcpElicitationSchema(
  value: unknown,
  message: string,
): readonly ElicitationField[] | null {
  if (!isPlainRecord(value)
    || !hasExactKeys(value, ['type', 'properties'], ['$schema', 'required'])
    || value.type !== 'object'
    || (hasOwn(value, '$schema')
      && !isBoundedText(value.$schema, MAX_ELICITATION_SCHEMA_URI_LENGTH, true))
    || !isPlainRecord(value.properties)) {
    return null
  }

  const propertyKeys = Reflect.ownKeys(value.properties)
  if (propertyKeys.length === 0
    || propertyKeys.length > MAX_ELICITATION_FIELDS
    || propertyKeys.some(key => typeof key !== 'string' || !isFormFieldId(key))) {
    return null
  }

  const required = new Set<string>()
  if (hasOwn(value, 'required')) {
    if (!isDenseArray(value.required)
      || value.required.length > MAX_ELICITATION_FIELDS) {
      return null
    }
    for (const fieldId of value.required) {
      if (!isFormFieldId(fieldId)
        || !hasOwn(value.properties, fieldId)
        || required.has(fieldId)) {
        return null
      }
      required.add(fieldId)
    }
  }

  const fields: ElicitationField[] = []
  for (const fieldId of propertyKeys) {
    if (typeof fieldId !== 'string') return null
    const field = compileMcpElicitationField(
      fieldId,
      value.properties[fieldId],
      required.has(fieldId),
      message,
    )
    if (!field) return null
    fields.push(Object.freeze(field))
  }
  return Object.freeze(fields)
}

function compileMcpElicitationField(
  id: string,
  value: unknown,
  required: boolean,
  message: string,
): ElicitationField | null {
  if (!isPlainRecord(value) || typeof value.type !== 'string') return null

  const display = compileElicitationDisplay(value, id, message)
  if (!display) return null
  const base = { id, ...display, required }

  if (value.type === 'string') {
    if (hasOwn(value, 'oneOf')) return compileSingleSelectField(value, base, 'oneOf')
    if (hasOwn(value, 'enum')) return compileSingleSelectField(value, base, 'enum')
    if (!hasExactKeys(
      value,
      ['type'],
      ['title', 'description', 'minLength', 'maxLength', 'format', 'default'],
    ) || hasOwn(value, 'format')) {
      return null
    }

    const minLength = hasOwn(value, 'minLength') ? value.minLength : 0
    const maxLength = hasOwn(value, 'maxLength')
      ? value.maxLength
      : MAX_ELICITATION_VALUE_LENGTH
    if (!isBoundedLength(minLength)
      || !isBoundedLength(maxLength)
      || minLength > maxLength
      || (required && maxLength === 0)
      || (hasOwn(value, 'default')
        && (!isBoundedText(value.default, MAX_ELICITATION_VALUE_LENGTH, true)
          || value.default.length < minLength
          || value.default.length > maxLength))) {
      return null
    }
    return {
      ...base,
      kind: 'string',
      multiple: false,
      minLength,
      maxLength,
    }
  }

  if (value.type === 'number' || value.type === 'integer') {
    if (!hasExactKeys(
      value,
      ['type'],
      ['title', 'description', 'minimum', 'maximum', 'default'],
    )) {
      return null
    }
    const minimum = hasOwn(value, 'minimum') ? value.minimum : undefined
    const maximum = hasOwn(value, 'maximum') ? value.maximum : undefined
    const defaultValue = hasOwn(value, 'default') ? value.default : undefined
    if ((minimum !== undefined && !isFiniteNumber(minimum))
      || (maximum !== undefined && !isFiniteNumber(maximum))
      || (minimum !== undefined && maximum !== undefined && minimum > maximum)
      || (value.type === 'integer'
        && !integerRangeHasSafeValue(minimum, maximum))
      || (defaultValue !== undefined
        && (!isFiniteNumber(defaultValue)
          || (value.type === 'integer' && !Number.isSafeInteger(defaultValue))
          || (minimum !== undefined && defaultValue < minimum)
          || (maximum !== undefined && defaultValue > maximum)))) {
      return null
    }
    return {
      ...base,
      kind: value.type,
      multiple: false,
      ...(minimum === undefined ? {} : { minimum }),
      ...(maximum === undefined ? {} : { maximum }),
    }
  }

  if (value.type === 'boolean') {
    if (!hasExactKeys(value, ['type'], ['title', 'description', 'default'])
      || (hasOwn(value, 'default') && typeof value.default !== 'boolean')) {
      return null
    }
    return { ...base, kind: 'boolean', multiple: false }
  }

  if (value.type === 'array') return compileMultiSelectField(value, base)
  return null
}

function compileElicitationDisplay(
  value: UnknownRecord,
  fallbackHeader: string,
  message: string,
): { readonly header: string; readonly question: string } | null {
  const title = hasOwn(value, 'title') ? value.title : undefined
  const description = hasOwn(value, 'description') ? value.description : undefined
  if ((title !== undefined && !isDisplayText(title, MAX_ELICITATION_HEADER_LENGTH))
    || (description !== undefined
      && !isDisplayText(description, MAX_ELICITATION_OPTION_DESCRIPTION_LENGTH))) {
    return null
  }

  const question = description === undefined ? message : `${message}\n\n${description}`
  if (!isDisplayText(question, MAX_ELICITATION_MESSAGE_LENGTH)) return null
  return {
    header: title ?? fallbackHeader,
    question,
  }
}

function compileSingleSelectField(
  value: UnknownRecord,
  base: Omit<ElicitationFieldBase, 'multiple'>,
  shape: 'enum' | 'oneOf',
): ElicitationEnumField | null {
  let options: readonly ElicitationOption[] | null
  if (shape === 'oneOf') {
    if (!hasExactKeys(
      value,
      ['type', 'oneOf'],
      ['title', 'description', 'default'],
    )) return null
    options = compileTitledOptions(value.oneOf)
  } else {
    if (!hasExactKeys(
      value,
      ['type', 'enum'],
      ['title', 'description', 'enumNames', 'default'],
    )) return null
    options = compileUntitledOptions(value.enum, value.enumNames)
  }
  if (!options) return null

  if (hasOwn(value, 'default')
    && (!isBoundedText(value.default, MAX_ELICITATION_VALUE_LENGTH, true)
      || !options.some(option => option.value === value.default))) {
    return null
  }
  return {
    ...base,
    kind: 'enum',
    multiple: false,
    options,
    minItems: 1,
    maxItems: 1,
  }
}

function compileMultiSelectField(
  value: UnknownRecord,
  base: Omit<ElicitationFieldBase, 'multiple'>,
): ElicitationEnumField | null {
  if (!hasExactKeys(
    value,
    ['type', 'items'],
    ['title', 'description', 'minItems', 'maxItems', 'default'],
  ) || !isPlainRecord(value.items)) {
    return null
  }

  let options: readonly ElicitationOption[] | null = null
  if (hasExactKeys(value.items, ['type', 'enum']) && value.items.type === 'string') {
    options = compileUntitledOptions(value.items.enum)
  } else if (hasExactKeys(value.items, ['anyOf'])) {
    options = compileTitledOptions(value.items.anyOf)
  }
  if (!options) return null

  const minItems = hasOwn(value, 'minItems') ? value.minItems : 0
  const maxItems = hasOwn(value, 'maxItems') ? value.maxItems : options.length
  if (!isBoundedOptionCount(minItems)
    || !isBoundedOptionCount(maxItems)
    || minItems > maxItems
    || maxItems > options.length
    || (base.required && maxItems === 0)) {
    return null
  }

  if (hasOwn(value, 'default')) {
    if (!isDenseArray(value.default)
      || value.default.length < minItems
      || value.default.length > maxItems) {
      return null
    }
    const seen = new Set<string>()
    for (const defaultValue of value.default) {
      if (!isBoundedText(defaultValue, MAX_ELICITATION_VALUE_LENGTH, true)
        || seen.has(defaultValue)
        || !options.some(option => option.value === defaultValue)) {
        return null
      }
      seen.add(defaultValue)
    }
  }

  return {
    ...base,
    kind: 'enum',
    multiple: true,
    options,
    minItems,
    maxItems,
  }
}

function compileUntitledOptions(
  rawValues: unknown,
  rawLabels?: unknown,
): readonly ElicitationOption[] | null {
  if (!isDenseArray(rawValues)
    || rawValues.length === 0
    || rawValues.length > MAX_ELICITATION_OPTIONS
    || (rawLabels !== undefined
      && (!isDenseArray(rawLabels) || rawLabels.length !== rawValues.length))) {
    return null
  }

  const options: ElicitationOption[] = []
  for (let index = 0; index < rawValues.length; index += 1) {
    const value = rawValues[index]
    const label = rawLabels === undefined ? value : rawLabels[index]
    if (!isBoundedText(value, MAX_ELICITATION_VALUE_LENGTH, true)
      || !isDisplayText(label, MAX_ELICITATION_OPTION_LABEL_LENGTH)) {
      return null
    }
    options.push({ label, description: '', value })
  }
  return freezeUniqueOptions(options)
}

function compileTitledOptions(rawOptions: unknown): readonly ElicitationOption[] | null {
  if (!isDenseArray(rawOptions)
    || rawOptions.length === 0
    || rawOptions.length > MAX_ELICITATION_OPTIONS) {
    return null
  }

  const options: ElicitationOption[] = []
  for (const rawOption of rawOptions) {
    if (!isPlainRecord(rawOption)
      || !hasExactKeys(rawOption, ['const', 'title'])
      || !isBoundedText(rawOption.const, MAX_ELICITATION_VALUE_LENGTH, true)
      || !isDisplayText(rawOption.title, MAX_ELICITATION_OPTION_LABEL_LENGTH)) {
      return null
    }
    options.push({ label: rawOption.title, description: '', value: rawOption.const })
  }
  return freezeUniqueOptions(options)
}

function freezeUniqueOptions(
  options: readonly ElicitationOption[],
): readonly ElicitationOption[] | null {
  const labels = new Set<string>()
  const values = new Set<string>()
  const frozen: ElicitationOption[] = []
  for (const option of options) {
    if (labels.has(option.label) || values.has(option.value)) return null
    labels.add(option.label)
    values.add(option.value)
    frozen.push(Object.freeze({ ...option }))
  }
  return Object.freeze(frozen)
}

function elicitationQuestionOptions(
  field: ElicitationField,
): readonly { readonly label: string; readonly description: string }[] | null {
  if (field.kind === 'boolean') {
    return Object.freeze([
      Object.freeze({ label: 'true', description: '' }),
      Object.freeze({ label: 'false', description: '' }),
    ])
  }
  if (field.kind !== 'enum') return null
  return Object.freeze(field.options.map(option => Object.freeze({
    label: option.label,
    description: option.description,
  })))
}

type ElicitationContent = Record<string, string | number | boolean | string[]>

function projectMcpElicitationContent(
  fields: readonly ElicitationField[],
  answers: Readonly<Record<string, readonly string[]>>,
): ElicitationContent | null {
  if (!isPlainRecord(answers)) return null
  const fieldIds = new Set(fields.map(field => field.id))
  const answerKeys = Reflect.ownKeys(answers)
  if (answerKeys.some(key => typeof key !== 'string' || !fieldIds.has(key))) return null

  const content: ElicitationContent = {}
  for (const field of fields) {
    if (!hasOwn(answers, field.id)) {
      if (field.required) return null
      continue
    }

    const values = answers[field.id]
    if (!isDenseArray(values)
      || values.length === 0
      || values.length > MAX_ELICITATION_OPTIONS
      || values.some(value => !isBoundedText(value, MAX_ELICITATION_VALUE_LENGTH))) {
      return null
    }
    if (!field.multiple && values.length !== 1) return null
    if (field.multiple && new Set(values).size !== values.length) return null

    const projected = projectMcpElicitationField(field, values)
    if (projected === null) return null
    content[field.id] = projected
  }
  return content
}

function projectMcpElicitationField(
  field: ElicitationField,
  answers: readonly string[],
): string | number | boolean | string[] | null {
  const first = answers[0]!
  if (field.kind === 'string') {
    return first.length >= field.minLength && first.length <= field.maxLength
      ? first
      : null
  }
  if (field.kind === 'number' || field.kind === 'integer') {
    if (!JSON_NUMBER_PATTERN.test(first)) return null
    const number = Number(first)
    if (!Number.isFinite(number)
      || (field.kind === 'integer' && !Number.isSafeInteger(number))
      || (field.minimum !== undefined && number < field.minimum)
      || (field.maximum !== undefined && number > field.maximum)) {
      return null
    }
    return number
  }
  if (field.kind === 'boolean') {
    if (first === 'true') return true
    if (first === 'false') return false
    return null
  }

  if (field.kind !== 'enum') return null
  if (answers.length < field.minItems || answers.length > field.maxItems) return null
  const optionValues = new Map(field.options.map(option => [option.label, option.value]))
  const projected: string[] = []
  for (const answer of answers) {
    const value = optionValues.get(answer)
    if (value === undefined) return null
    projected.push(value)
  }
  return field.multiple ? projected : projected[0]!
}

function brokerFailureResult(method: SupportedMethod, closed: boolean): unknown {
  if (method === 'mcpServer/elicitation/request') {
    return closed ? MCP_ELICITATION_CANCEL_RESPONSE : MCP_ELICITATION_DECLINE_RESPONSE
  }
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
    case 'mcpServer/elicitation/request':
      return false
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

function isFormFieldId(value: unknown): value is string {
  return isIdentifier(value) && !FORBIDDEN_FORM_KEYS.has(value)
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

function isDisplayText(value: unknown, maxLength: number): value is string {
  return isBoundedText(value, maxLength) && value === value.trim()
}

function isBoundedLength(value: unknown): value is number {
  return Number.isSafeInteger(value)
    && Number(value) >= 0
    && Number(value) <= MAX_ELICITATION_VALUE_LENGTH
}

function isBoundedOptionCount(value: unknown): value is number {
  return Number.isSafeInteger(value)
    && Number(value) >= 0
    && Number(value) <= MAX_ELICITATION_OPTIONS
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function integerRangeHasSafeValue(
  minimum: number | undefined,
  maximum: number | undefined,
): boolean {
  const lower = Math.max(minimum ?? Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER)
  const upper = Math.min(maximum ?? Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
  return Math.ceil(lower) <= Math.floor(upper)
}

function isBoundedJsonValue(value: unknown): boolean {
  const budget = { nodes: 0 }
  return visitBoundedJsonValue(value, 0, budget)
}

function visitBoundedJsonValue(
  value: unknown,
  depth: number,
  budget: { nodes: number },
): boolean {
  budget.nodes += 1
  if (budget.nodes > MAX_SAFE_CLONE_NODES || depth > MAX_SAFE_CLONE_DEPTH) return false
  if (value === null || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'string') return value.length <= MAX_ELICITATION_VALUE_LENGTH
  if (Array.isArray(value)) {
    return value.length <= MAX_ELICITATION_OPTIONS
      && isDenseArray(value)
      && value.every(item => visitBoundedJsonValue(item, depth + 1, budget))
  }
  if (!isPlainRecord(value)) return false
  const keys = Reflect.ownKeys(value)
  return keys.length <= MAX_ELICITATION_OPTIONS
    && keys.every(key => typeof key === 'string'
      && !FORBIDDEN_FORM_KEYS.has(key)
      && key.length <= MAX_ELICITATION_HEADER_LENGTH
      && visitBoundedJsonValue(value[key], depth + 1, budget))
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
  if (!Array.isArray(value) || nodeUtilTypes.isProxy(value)) return false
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
  if (typeof value !== 'object'
    || value === null
    || Array.isArray(value)
    || nodeUtilTypes.isProxy(value)) return false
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
    if (typeof value !== 'object' || value === null || nodeUtilTypes.isProxy(value)) {
      return undefined
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return descriptor && 'value' in descriptor ? descriptor.value : undefined
  } catch {
    return undefined
  }
}

function clonePlainRecord(value: unknown): UnknownRecord | null {
  try {
    if (!isSafeCloneTree(value, new Set<object>(), 0, { nodes: 0 })) return null
    const cloned = structuredClone(value)
    return isPlainRecord(cloned) ? cloned : null
  } catch {
    return null
  }
}

function isSafeCloneTree(
  value: unknown,
  ancestors: Set<object>,
  depth: number,
  budget: { nodes: number },
): boolean {
  budget.nodes += 1
  if (budget.nodes > MAX_SAFE_CLONE_NODES || depth > MAX_SAFE_CLONE_DEPTH) return false
  if (value === null) return true
  if (value === undefined) return false
  if (typeof value === 'string') return value.length <= 1_048_576
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'boolean') return true
  if (typeof value !== 'object' || nodeUtilTypes.isProxy(value)) return false
  if (ancestors.has(value)) return false

  const isArray = Array.isArray(value)
  if (!isArray && !isPlainRecord(value)) return false
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const keys = Reflect.ownKeys(descriptors)
  if (keys.some(key => typeof key !== 'string')) return false
  if (keys.some(key => {
    const descriptor = descriptors[key as keyof typeof descriptors]
    return !descriptor || !('value' in descriptor)
  })) return false

  if (isArray && !isDenseArray(value)) return false
  ancestors.add(value)
  try {
    for (const key of keys) {
      if (isArray && key === 'length') continue
      const descriptor = descriptors[key as keyof typeof descriptors]
      if (!descriptor
        || !('value' in descriptor)
        || !isSafeCloneTree(descriptor.value, ancestors, depth + 1, budget)) {
        return false
      }
    }
    return true
  } finally {
    ancestors.delete(value)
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
