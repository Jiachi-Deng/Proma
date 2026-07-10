import { types as nodeUtilTypes } from 'node:util'
import type {
  AppServerNotification,
  AppServerTransport,
} from './app-server-transport'
import type {
  ListMcpServerStatusParams,
  ListMcpServerStatusResponse,
  McpAuthStatus,
  McpServerOauthLoginParams,
  McpServerOauthLoginResponse,
} from './protocol/0.139.0/v2'

export const DEFAULT_CODEX_MCP_OAUTH_TIMEOUT_MS = 15 * 60_000
export const DEFAULT_CODEX_MCP_MAX_PENDING_FLOWS = 32

const MAX_PROFILE_ID_LENGTH = 128
const MAX_THREAD_ID_LENGTH = 256
const MAX_SERVER_NAME_LENGTH = 64
const MAX_AUTHORIZATION_URL_LENGTH = 8 * 1024
const MAX_STATUS_SERVERS = 64
const MAX_TOOLS_PER_SERVER = 256
const MAX_TOOL_NAME_LENGTH = 256
const MAX_PROVIDER_VALUE_DEPTH = 32
const MAX_PROVIDER_VALUE_NODES = 100_000
const MAX_PROVIDER_STRING_UNITS = 2 * 1024 * 1024
const MAX_PROVIDER_CONTAINER_ENTRIES = 4_096

const PROFILE_ID_PATTERN = /^profile-[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/u
const THREAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u
const SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/u
const UNSAFE_PROVIDER_TEXT_CONTROL_PATTERN =
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u
const POISON_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const MCP_AUTH_STATUSES = new Set<McpAuthStatus>([
  'unsupported',
  'notLoggedIn',
  'bearerToken',
  'oAuth',
])
const STATUS_RESPONSE_FIELDS = new Set(['data', 'nextCursor'])
const SERVER_STATUS_FIELDS = new Set([
  'name',
  'serverInfo',
  'tools',
  'resources',
  'resourceTemplates',
  'authStatus',
])
const SERVER_INFO_FIELDS = new Set([
  'name',
  'title',
  'version',
  'description',
  'icons',
  'websiteUrl',
])
const TOOL_FIELDS = new Set([
  'name',
  'title',
  'description',
  'inputSchema',
  'outputSchema',
  'annotations',
  'icons',
  '_meta',
])
const OAUTH_RESPONSE_FIELDS = new Set(['authorizationUrl'])
const OAUTH_COMPLETION_FIELDS = new Set(['name', 'success', 'error'])

export type CodexMcpTransport = Pick<
  AppServerTransport,
  'request' | 'subscribeNotifications'
>

export interface CodexMcpTimer {
  setTimeout(callback: () => void, delayMs: number): unknown
  clearTimeout(handle: unknown): void
}

export interface CodexMcpCoordinatorOptions {
  timer?: CodexMcpTimer
  oauthTimeoutMs?: number
  maxPendingFlows?: number
}

export interface CodexMcpServerStatusSummary {
  readonly name: string
  readonly connected: boolean
  readonly authStatus: McpAuthStatus
  readonly toolNames: readonly string[]
}

export interface CodexMcpOAuthStart {
  readonly serverName: string
  readonly authorizationUrl: string
}

export interface CodexMcpOAuthCompletion {
  readonly serverName: string
  readonly status: 'succeeded' | 'failed'
}

export type CodexMcpCoordinatorErrorCode =
  | 'disposed'
  | 'invalid_argument'
  | 'invalid_response'
  | 'no_pending_flow'
  | 'overloaded'
  | 'request_failed'
  | 'wait_canceled'
  | 'wait_timeout'

export class CodexMcpCoordinatorError extends Error {
  constructor(
    readonly code: CodexMcpCoordinatorErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'CodexMcpCoordinatorError'
  }
}

interface RecordSnapshot {
  readonly keys: readonly string[]
  readonly values: ReadonlyMap<string, unknown>
}

interface ProviderValueBudget {
  nodes: number
  stringUnits: number
}

interface OAuthWaiter {
  readonly resolve: (completion: CodexMcpOAuthCompletion) => void
  readonly reject: (error: CodexMcpCoordinatorError) => void
  readonly signal?: AbortSignal
  abortHandler?: () => void
  settled: boolean
}

interface PendingOAuthFlow {
  readonly owner: symbol
  readonly key: string
  readonly serverName: string
  startValidated: boolean
  closed: boolean
  timeoutScheduled: boolean
  timeoutHandle?: unknown
  completion?: CodexMcpOAuthCompletion
  terminalError?: CodexMcpCoordinatorError
  waiter?: OAuthWaiter
}

const ACTIVE_OAUTH_FLOWS = new Map<string, PendingOAuthFlow>()

const SYSTEM_TIMER: CodexMcpTimer = {
  setTimeout(callback, delayMs) {
    return setTimeout(callback, delayMs)
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

const SAFE_COORDINATOR_JSON = Object.freeze({
  type: 'codex-mcp-coordinator',
})

export class CodexMcpCoordinator {
  private readonly transport: CodexMcpTransport
  private readonly profileId: string
  private readonly timer: CodexMcpTimer
  private readonly oauthTimeoutMs: number
  private readonly maxPendingFlows: number
  private readonly owner = Symbol('codex-mcp-coordinator')
  private readonly flows = new Map<string, PendingOAuthFlow>()
  private readonly unsubscribeNotifications: () => void

  private disposed = false

  constructor(
    transport: CodexMcpTransport,
    profileId: string,
    options: CodexMcpCoordinatorOptions = {},
  ) {
    if (!isObjectRecord(transport)
      || typeof transport.request !== 'function'
      || typeof transport.subscribeNotifications !== 'function') {
      throw new TypeError('A Codex app-server MCP transport is required')
    }
    if (!isValidProfileId(profileId)) {
      throw new TypeError('Codex MCP coordinator profileId is invalid')
    }
    if (!isPlainRecord(options)) {
      throw new TypeError('Codex MCP coordinator options must be an object')
    }

    const timer = options.timer ?? SYSTEM_TIMER
    if (!isCodexMcpTimer(timer)) {
      throw new TypeError('Codex MCP coordinator timer is invalid')
    }
    const oauthTimeoutMs = options.oauthTimeoutMs
      ?? DEFAULT_CODEX_MCP_OAUTH_TIMEOUT_MS
    const maxPendingFlows = options.maxPendingFlows
      ?? DEFAULT_CODEX_MCP_MAX_PENDING_FLOWS
    if (!isPositiveSafeInteger(oauthTimeoutMs)) {
      throw new TypeError('oauthTimeoutMs must be a positive safe integer')
    }
    if (!isPositiveSafeInteger(maxPendingFlows)) {
      throw new TypeError('maxPendingFlows must be a positive safe integer')
    }

    this.transport = transport
    this.profileId = profileId
    this.timer = timer
    this.oauthTimeoutMs = oauthTimeoutMs
    this.maxPendingFlows = maxPendingFlows
    try {
      this.unsubscribeNotifications = transport.subscribeNotifications(
        this.handleNotification,
      )
    } catch {
      throw new TypeError('Codex MCP notification subscription failed')
    }
  }

  async listStatus(
    threadId: string,
  ): Promise<readonly CodexMcpServerStatusSummary[]> {
    this.assertActive()
    const validThreadId = requireThreadId(threadId)
    const params: ListMcpServerStatusParams = {
      detail: 'toolsAndAuthOnly',
      limit: MAX_STATUS_SERVERS,
      threadId: validThreadId,
    }
    const response = await this.request<ListMcpServerStatusResponse>(
      'mcpServerStatus/list',
      params,
    )
    return parseStatusResponse(response)
  }

  async startOAuth(serverName: string): Promise<CodexMcpOAuthStart> {
    this.assertActive()
    const validServerName = requireServerName(serverName, 'invalid_argument')
    const key = createFlowKey(this.profileId, validServerName)
    if (ACTIVE_OAUTH_FLOWS.has(key)) {
      throw new CodexMcpCoordinatorError(
        'overloaded',
        'A Codex MCP OAuth flow is already pending',
      )
    }
    if (this.flows.size >= this.maxPendingFlows) {
      throw new CodexMcpCoordinatorError(
        'overloaded',
        'Codex MCP OAuth flow limit reached',
      )
    }

    const flow: PendingOAuthFlow = {
      owner: this.owner,
      key,
      serverName: validServerName,
      startValidated: false,
      closed: false,
      timeoutScheduled: false,
    }
    this.flows.set(validServerName, flow)
    ACTIVE_OAUTH_FLOWS.set(key, flow)
    try {
      const timeoutHandle = this.timer.setTimeout(() => {
        this.failFlow(flow, new CodexMcpCoordinatorError(
          'wait_timeout',
          'Timed out waiting for Codex MCP OAuth completion',
        ))
      }, this.oauthTimeoutMs)
      if (flow.closed) {
        try {
          this.timer.clearTimeout(timeoutHandle)
        } catch {
          // The flow is already terminal; only the injected timer can retain it.
        }
        throw flow.terminalError ?? new CodexMcpCoordinatorError(
          'request_failed',
          'Codex MCP request failed',
        )
      }
      flow.timeoutHandle = timeoutHandle
      flow.timeoutScheduled = true
    } catch {
      if (flow.closed) throw flow.terminalError ?? new CodexMcpCoordinatorError(
        'request_failed',
        'Codex MCP request failed',
      )
      this.failFlow(flow, new CodexMcpCoordinatorError(
        'request_failed',
        'Codex MCP request failed',
      ))
      throw flow.terminalError ?? new CodexMcpCoordinatorError(
        'request_failed',
        'Codex MCP request failed',
      )
    }

    const params: McpServerOauthLoginParams = { name: validServerName }
    let response: McpServerOauthLoginResponse
    try {
      response = await this.transport.request<McpServerOauthLoginResponse>(
        'mcpServer/oauth/login',
        params,
      )
    } catch {
      if (flow.closed) throw flow.terminalError ?? disposedError()
      const error = new CodexMcpCoordinatorError(
        'request_failed',
        'Codex MCP request failed',
      )
      this.failFlow(flow, error)
      throw error
    }

    if (flow.closed) throw flow.terminalError ?? disposedError()
    if (this.disposed) {
      const error = disposedError()
      this.failFlow(flow, error)
      throw error
    }

    let authorizationUrl: string
    try {
      authorizationUrl = parseOAuthStartResponse(response)
    } catch {
      const error = new CodexMcpCoordinatorError(
        'invalid_response',
        'Codex returned an invalid MCP OAuth response',
      )
      this.failFlow(flow, error)
      throw error
    }
    flow.startValidated = true
    this.resolveFlowIfReady(flow)
    return Object.freeze({
      serverName: validServerName,
      authorizationUrl,
    })
  }

  async waitForOAuth(
    serverName: string,
    signal?: AbortSignal,
  ): Promise<CodexMcpOAuthCompletion> {
    this.assertActive()
    const validServerName = requireServerName(serverName, 'invalid_argument')
    if (signal !== undefined && !isAbortSignal(signal)) {
      throw new CodexMcpCoordinatorError(
        'invalid_argument',
        'Codex MCP OAuth wait signal is invalid',
      )
    }
    let aborted = false
    try {
      aborted = signal?.aborted === true
    } catch {
      throw new CodexMcpCoordinatorError(
        'invalid_argument',
        'Codex MCP OAuth wait signal is invalid',
      )
    }
    if (aborted) {
      throw new CodexMcpCoordinatorError(
        'wait_canceled',
        'Codex MCP OAuth wait was canceled',
      )
    }

    const flow = this.flows.get(validServerName)
    if (!flow || flow.closed || flow.owner !== this.owner) {
      throw new CodexMcpCoordinatorError(
        'no_pending_flow',
        'No Codex MCP OAuth flow is pending',
      )
    }
    if (flow.waiter) {
      throw new CodexMcpCoordinatorError(
        'overloaded',
        'A Codex MCP OAuth wait is already pending',
      )
    }
    if (flow.startValidated && flow.completion) {
      const completion = flow.completion
      this.releaseFlow(flow)
      return completion
    }

    return await new Promise<CodexMcpOAuthCompletion>((resolve, reject) => {
      const waiter: OAuthWaiter = {
        resolve,
        reject,
        signal,
        settled: false,
      }
      flow.waiter = waiter
      if (signal) {
        waiter.abortHandler = () => {
          this.rejectWaiterOnly(flow, waiter, new CodexMcpCoordinatorError(
            'wait_canceled',
            'Codex MCP OAuth wait was canceled',
          ))
        }
        try {
          signal.addEventListener('abort', waiter.abortHandler, { once: true })
        } catch {
          flow.waiter = undefined
          throw new CodexMcpCoordinatorError(
            'invalid_argument',
            'Codex MCP OAuth wait signal is invalid',
          )
        }
      }
      this.resolveFlowIfReady(flow)
    })
  }

  toJSON(): Readonly<{ type: string }> {
    return SAFE_COORDINATOR_JSON
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    try {
      this.unsubscribeNotifications()
    } catch {
      // Local cleanup remains authoritative if the transport misbehaves.
    }
    const error = disposedError()
    for (const flow of [...this.flows.values()]) this.failFlow(flow, error)
  }

  private readonly handleNotification = (
    notification: AppServerNotification,
  ): void => {
    if (this.disposed || !isPlainRecord(notification)) return
    if (notification.method !== 'mcpServer/oauthLogin/completed') return

    const completion = parseOAuthCompletionNotification(notification.params)
    if (!completion) return
    const flow = this.flows.get(completion.serverName)
    if (!flow
      || flow.closed
      || flow.owner !== this.owner
      || ACTIVE_OAUTH_FLOWS.get(flow.key) !== flow
      || flow.completion) {
      return
    }
    flow.completion = completion
    this.resolveFlowIfReady(flow)
  }

  private resolveFlowIfReady(flow: PendingOAuthFlow): void {
    if (flow.closed || !flow.startValidated || !flow.completion || !flow.waiter) {
      return
    }
    const waiter = flow.waiter
    const completion = flow.completion
    this.releaseWaiter(flow, waiter)
    this.releaseFlow(flow)
    waiter.resolve(completion)
  }

  private rejectWaiterOnly(
    flow: PendingOAuthFlow,
    waiter: OAuthWaiter,
    error: CodexMcpCoordinatorError,
  ): void {
    if (!this.releaseWaiter(flow, waiter)) return
    waiter.reject(error)
  }

  private releaseWaiter(
    flow: PendingOAuthFlow,
    waiter: OAuthWaiter,
  ): boolean {
    if (waiter.settled || flow.waiter !== waiter) return false
    waiter.settled = true
    if (waiter.signal && waiter.abortHandler) {
      try {
        waiter.signal.removeEventListener('abort', waiter.abortHandler)
      } catch {
        // A faulty signal cannot prevent flow cleanup.
      }
    }
    flow.waiter = undefined
    return true
  }

  private failFlow(
    flow: PendingOAuthFlow,
    error: CodexMcpCoordinatorError,
  ): void {
    if (flow.closed) return
    flow.terminalError = error
    const waiter = flow.waiter
    if (waiter && this.releaseWaiter(flow, waiter)) waiter.reject(error)
    this.releaseFlow(flow)
  }

  private releaseFlow(flow: PendingOAuthFlow): void {
    if (flow.closed) return
    flow.closed = true
    if (flow.timeoutScheduled) {
      try {
        this.timer.clearTimeout(flow.timeoutHandle)
      } catch {
        // Cleanup must continue even if an injected timer is faulty.
      }
      flow.timeoutScheduled = false
      flow.timeoutHandle = undefined
    }
    const waiter = flow.waiter
    if (waiter) this.releaseWaiter(flow, waiter)
    if (this.flows.get(flow.serverName) === flow) {
      this.flows.delete(flow.serverName)
    }
    if (ACTIVE_OAUTH_FLOWS.get(flow.key) === flow) {
      ACTIVE_OAUTH_FLOWS.delete(flow.key)
    }
  }

  private async request<TResult>(
    method: string,
    params?: unknown,
  ): Promise<TResult> {
    this.assertActive()
    let response: TResult
    try {
      response = await this.transport.request<TResult>(method, params)
    } catch {
      this.assertActive()
      throw new CodexMcpCoordinatorError(
        'request_failed',
        'Codex MCP request failed',
      )
    }
    this.assertActive()
    return response
  }

  private assertActive(): void {
    if (this.disposed) throw disposedError()
  }
}

function parseStatusResponse(
  value: unknown,
): readonly CodexMcpServerStatusSummary[] {
  assertBoundedProviderValue(value)
  const response = snapshotPlainRecord(value)
  assertExactFields(response, STATUS_RESPONSE_FIELDS)
  const data = response.values.get('data')
  if (!Array.isArray(data)
    || data.length > MAX_STATUS_SERVERS
    || response.values.get('nextCursor') !== null) {
    throw invalidStatusResponse()
  }

  const seenServerNames = new Set<string>()
  const summaries = data.map((candidate) => {
    const status = snapshotPlainRecord(candidate)
    assertExactFields(status, SERVER_STATUS_FIELDS)
    const name = requireServerName(status.values.get('name'), 'invalid_response')
    if (seenServerNames.has(name)) throw invalidStatusResponse()
    seenServerNames.add(name)

    const serverInfo = status.values.get('serverInfo')
    if (serverInfo !== null) validateServerInfo(serverInfo)
    const authStatus = status.values.get('authStatus')
    if (typeof authStatus !== 'string'
      || !MCP_AUTH_STATUSES.has(authStatus as McpAuthStatus)) {
      throw invalidStatusResponse()
    }
    const resources = status.values.get('resources')
    const resourceTemplates = status.values.get('resourceTemplates')
    if (!Array.isArray(resources)
      || resources.length !== 0
      || !Array.isArray(resourceTemplates)
      || resourceTemplates.length !== 0) {
      throw invalidStatusResponse()
    }

    const toolNames = parseToolNames(status.values.get('tools'))
    return Object.freeze({
      name,
      connected: serverInfo !== null,
      authStatus: authStatus as McpAuthStatus,
      toolNames,
    })
  })
  summaries.sort((left, right) => compareStrings(left.name, right.name))
  return Object.freeze(summaries)
}

function validateServerInfo(value: unknown): void {
  const info = snapshotPlainRecord(value)
  assertExactFields(info, SERVER_INFO_FIELDS)
  if (!isBoundedText(info.values.get('name'), 256, false)
    || !isBoundedText(info.values.get('version'), 256, false)
    || !isOptionalProviderText(info.values.get('title'), 1_024)
    || !isOptionalProviderText(info.values.get('description'), 64 * 1024)
    || !isOptionalProviderText(info.values.get('websiteUrl'), 8 * 1024)
    || !(info.values.get('icons') === null
      || Array.isArray(info.values.get('icons')))) {
    throw invalidStatusResponse()
  }
}

function parseToolNames(value: unknown): readonly string[] {
  const tools = snapshotPlainRecord(value)
  if (tools.keys.length > MAX_TOOLS_PER_SERVER) throw invalidStatusResponse()
  const names: string[] = []
  const seenNames = new Set<string>()
  for (const mapKey of tools.keys) {
    requireToolName(mapKey)
    const tool = snapshotPlainRecord(tools.values.get(mapKey))
    assertAllowedFields(tool, TOOL_FIELDS, ['name', 'inputSchema'])
    const name = requireToolName(tool.values.get('name'))
    if (!isOptionalToolText(tool, 'title')
      || !isOptionalToolText(tool, 'description')
      || (tool.values.has('icons') && !Array.isArray(tool.values.get('icons')))) {
      throw invalidStatusResponse()
    }
    if (seenNames.has(name)) throw invalidStatusResponse()
    seenNames.add(name)
    names.push(name)
  }
  names.sort(compareStrings)
  return Object.freeze(names)
}

function parseOAuthStartResponse(value: unknown): string {
  assertBoundedProviderValue(value)
  const response = snapshotPlainRecord(value)
  assertExactFields(response, OAUTH_RESPONSE_FIELDS)
  return requireHttpsUrl(response.values.get('authorizationUrl'))
}

function parseOAuthCompletionNotification(
  value: unknown,
): CodexMcpOAuthCompletion | undefined {
  try {
    assertBoundedProviderValue(value)
    const params = snapshotPlainRecord(value)
    assertAllowedFields(params, OAUTH_COMPLETION_FIELDS, ['name', 'success'])
    if (params.values.has('error')
      && typeof params.values.get('error') !== 'string') {
      return undefined
    }
    const serverName = requireServerName(
      params.values.get('name'),
      'invalid_response',
    )
    const success = params.values.get('success')
    if (typeof success !== 'boolean') return undefined
    return Object.freeze({
      serverName,
      status: success ? 'succeeded' : 'failed',
    })
  } catch {
    return undefined
  }
}

function assertBoundedProviderValue(value: unknown): void {
  const budget: ProviderValueBudget = { nodes: 0, stringUnits: 0 }
  visitProviderValue(value, budget, 0)
}

function visitProviderValue(
  value: unknown,
  budget: ProviderValueBudget,
  depth: number,
): void {
  budget.nodes += 1
  if (budget.nodes > MAX_PROVIDER_VALUE_NODES
    || depth > MAX_PROVIDER_VALUE_DEPTH) {
    throw invalidStatusResponse()
  }
  if (value === null || typeof value === 'boolean') return
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalidStatusResponse()
    return
  }
  if (typeof value === 'string') {
    if (!hasWellFormedUnicode(value)) throw invalidStatusResponse()
    budget.stringUnits += value.length
    if (budget.stringUnits > MAX_PROVIDER_STRING_UNITS) {
      throw invalidStatusResponse()
    }
    return
  }
  if (typeof value === 'object' && nodeUtilTypes.isProxy(value)) {
    throw invalidStatusResponse()
  }
  if (Array.isArray(value)) {
    const items = snapshotProviderArray(value)
    for (const item of items) visitProviderValue(item, budget, depth + 1)
    return
  }
  const snapshot = snapshotPlainRecord(value)
  if (snapshot.keys.length > MAX_PROVIDER_CONTAINER_ENTRIES) {
    throw invalidStatusResponse()
  }
  for (const key of snapshot.keys) {
    if (POISON_KEYS.has(key)) throw invalidStatusResponse()
    budget.stringUnits += key.length
    if (budget.stringUnits > MAX_PROVIDER_STRING_UNITS) {
      throw invalidStatusResponse()
    }
    visitProviderValue(snapshot.values.get(key), budget, depth + 1)
  }
}

function snapshotProviderArray(value: readonly unknown[]): readonly unknown[] {
  if (value.length > MAX_PROVIDER_CONTAINER_ENTRIES) {
    throw invalidStatusResponse()
  }
  let descriptors: Record<PropertyKey, PropertyDescriptor>
  try {
    descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<
      PropertyKey,
      PropertyDescriptor
    >
  } catch {
    throw invalidStatusResponse()
  }
  const ownKeys = Reflect.ownKeys(descriptors)
  if (ownKeys.length !== value.length + 1 || !('length' in descriptors)) {
    throw invalidStatusResponse()
  }
  const items: unknown[] = []
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = descriptors[String(index)]
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
      throw invalidStatusResponse()
    }
    items.push(descriptor.value)
  }
  return items
}

function snapshotPlainRecord(value: unknown): RecordSnapshot {
  if (!isPlainRecord(value)) throw invalidStatusResponse()
  let descriptors: PropertyDescriptorMap
  try {
    descriptors = Object.getOwnPropertyDescriptors(value)
  } catch {
    throw invalidStatusResponse()
  }

  const keys: string[] = []
  const values = new Map<string, unknown>()
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== 'string' || POISON_KEYS.has(key)) {
      throw invalidStatusResponse()
    }
    const descriptor = descriptors[key]
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
      throw invalidStatusResponse()
    }
    keys.push(key)
    values.set(key, descriptor.value)
  }
  return { keys, values }
}

function assertExactFields(
  snapshot: RecordSnapshot,
  fields: ReadonlySet<string>,
): void {
  if (snapshot.keys.length !== fields.size
    || snapshot.keys.some(key => !fields.has(key))) {
    throw invalidStatusResponse()
  }
}

function assertAllowedFields(
  snapshot: RecordSnapshot,
  fields: ReadonlySet<string>,
  required: readonly string[],
): void {
  if (snapshot.keys.some(key => !fields.has(key))
    || required.some(key => !snapshot.values.has(key))) {
    throw invalidStatusResponse()
  }
}

function requireThreadId(value: unknown): string {
  if (typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_THREAD_ID_LENGTH
    || !THREAD_ID_PATTERN.test(value)) {
    throw new CodexMcpCoordinatorError(
      'invalid_argument',
      'Codex MCP thread id is invalid',
    )
  }
  return value
}

function requireServerName(
  value: unknown,
  errorCode: 'invalid_argument' | 'invalid_response',
): string {
  if (typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_SERVER_NAME_LENGTH
    || !SERVER_NAME_PATTERN.test(value)
    || POISON_KEYS.has(value.toLowerCase())) {
    if (errorCode === 'invalid_response') throw invalidStatusResponse()
    throw new CodexMcpCoordinatorError(
      'invalid_argument',
      'Codex MCP server name is invalid',
    )
  }
  return value
}

function requireToolName(value: unknown): string {
  if (!isBoundedText(value, MAX_TOOL_NAME_LENGTH, false)
    || value !== value.trim()
    || POISON_KEYS.has(value.toLowerCase())) {
    throw invalidStatusResponse()
  }
  return value
}

function requireHttpsUrl(value: unknown): string {
  if (typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_AUTHORIZATION_URL_LENGTH
    || value !== value.trim()
    || /\s/u.test(value)) {
    throw invalidStatusResponse()
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw invalidStatusResponse()
  }
  if (parsed.protocol !== 'https:'
    || parsed.hostname.length === 0
    || parsed.username.length > 0
    || parsed.password.length > 0) {
    throw invalidStatusResponse()
  }
  return value
}

function isOptionalProviderText(value: unknown, maxLength: number): boolean {
  return value === null
    || (typeof value === 'string'
      && value.length <= maxLength
      && hasWellFormedUnicode(value))
}

function isOptionalToolText(
  tool: RecordSnapshot,
  field: 'title' | 'description',
): boolean {
  if (!tool.values.has(field)) return true
  const value = tool.values.get(field)
  return typeof value === 'string'
    && value.length <= 64 * 1024
    && hasWellFormedUnicode(value)
    && !UNSAFE_PROVIDER_TEXT_CONTROL_PATTERN.test(value)
}

function isBoundedText(
  value: unknown,
  maxLength: number,
  allowEmpty: boolean,
): value is string {
  return typeof value === 'string'
    && (allowEmpty || value.length > 0)
    && value.length <= maxLength
    && hasWellFormedUnicode(value)
    && !CONTROL_CHARACTER_PATTERN.test(value)
}

function hasWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index)
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (next < 0xdc00 || next > 0xdfff) return false
      index += 1
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false
    }
  }
  return true
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object'
    || value === null
    || Array.isArray(value)
    || nodeUtilTypes.isProxy(value)) {
    return false
  }
  let prototype: object | null
  try {
    prototype = Object.getPrototypeOf(value)
  } catch {
    return false
  }
  return prototype === Object.prototype || prototype === null
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && !nodeUtilTypes.isProxy(value)
}

function isCodexMcpTimer(value: unknown): value is CodexMcpTimer {
  return isObjectRecord(value)
    && typeof value.setTimeout === 'function'
    && typeof value.clearTimeout === 'function'
}

function isAbortSignal(value: unknown): value is AbortSignal {
  if (!isObjectRecord(value)) return false
  try {
    return typeof value.aborted === 'boolean'
      && typeof value.addEventListener === 'function'
      && typeof value.removeEventListener === 'function'
  } catch {
    return false
  }
}

function isValidProfileId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length <= MAX_PROFILE_ID_LENGTH
    && PROFILE_ID_PATTERN.test(value)
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value > 0
}

function createFlowKey(profileId: string, serverName: string): string {
  return `${profileId}\u0000${serverName}`
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function invalidStatusResponse(): CodexMcpCoordinatorError {
  return new CodexMcpCoordinatorError(
    'invalid_response',
    'Codex returned an invalid MCP response',
  )
}

function disposedError(): CodexMcpCoordinatorError {
  return new CodexMcpCoordinatorError(
    'disposed',
    'Codex MCP coordinator is disposed',
  )
}
