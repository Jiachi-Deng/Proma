import path from 'node:path'
import { types as nodeUtilTypes } from 'node:util'
import type {
  CodexAppServerProfileLease,
  CodexAppServerSupervisor,
} from './app-server-supervisor'
import {
  CodexMcpCoordinator,
  CodexMcpCoordinatorError,
  type CodexMcpOAuthCompletion,
  type CodexMcpOAuthStart,
  type CodexMcpServerStatusSummary,
} from './codex-mcp-coordinator'
import type { CodexMcpServersConfig } from './codex-mcp-config'
import type { CodexProfileStore } from './profile-store'
import type { ThreadLoadedListParams } from './protocol/0.139.0/v2/ThreadLoadedListParams'
import type { ThreadLoadedListResponse } from './protocol/0.139.0/v2/ThreadLoadedListResponse'
import type { ThreadResumeParams } from './protocol/0.139.0/v2/ThreadResumeParams'
import type { ThreadResumeResponse } from './protocol/0.139.0/v2/ThreadResumeResponse'

const MAX_PENDING_OAUTH_FLOWS = 32
const MAX_AUTHORIZATION_URL_LENGTH = 8 * 1024
const MAX_STATUS_SERVERS = 64
const MAX_TOOLS_PER_SERVER = 256
const MAX_TOOL_NAME_LENGTH = 256
const MAX_CWD_LENGTH = 4_096
const MAX_LOADED_THREAD_PAGE_SIZE = 256
const MAX_LOADED_THREAD_PAGES = 16
const MAX_PAGINATION_CURSOR_LENGTH = 1_024

const PROFILE_ID_PATTERN = /^profile-[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/u
const THREAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u
const SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/u
const POISON_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

type RuntimeMcpProfileStore = Pick<CodexProfileStore, 'getRuntimeProfile'>
type RuntimeMcpSupervisor = Pick<CodexAppServerSupervisor, 'getProfileLease'>
type RuntimeMcpCoordinator = Pick<
  CodexMcpCoordinator,
  'listStatus' | 'startOAuth' | 'waitForOAuth' | 'dispose'
>

export interface CodexRuntimeMcpServiceOptions {
  profileStore: RuntimeMcpProfileStore
  supervisor: RuntimeMcpSupervisor
  createCoordinator?: (
    lease: CodexAppServerProfileLease,
    profileId: string,
  ) => RuntimeMcpCoordinator
}

export interface CodexRuntimeMcpThreadResumeContext {
  readonly cwd: string
  readonly mcpServers: CodexMcpServersConfig
}

export interface CodexRuntimeMcpOAuthStart {
  readonly authorizationUrl: string
}

export type CodexRuntimeMcpOAuthStatus = 'succeeded' | 'failed'

export type CodexRuntimeMcpServiceErrorCode =
  | 'disposed'
  | 'invalid_argument'
  | 'no_pending_flow'
  | 'oauth_unavailable'
  | 'operation_failed'
  | 'overloaded'
  | 'wait_canceled'
  | 'wait_timeout'

const ERROR_MESSAGES: Readonly<Record<CodexRuntimeMcpServiceErrorCode, string>> =
  Object.freeze({
    disposed: 'Codex runtime MCP service is disposed',
    invalid_argument: 'Codex runtime MCP request is invalid',
    no_pending_flow: 'No Codex MCP OAuth flow is pending',
    oauth_unavailable: 'Codex MCP OAuth is unavailable for this server',
    operation_failed: 'Codex runtime MCP operation failed',
    overloaded: 'Codex runtime MCP OAuth capacity is unavailable',
    wait_canceled: 'Codex MCP OAuth wait was canceled',
    wait_timeout: 'Codex MCP OAuth wait timed out',
  })

export class CodexRuntimeMcpServiceError extends Error {
  constructor(readonly code: CodexRuntimeMcpServiceErrorCode) {
    super(ERROR_MESSAGES[code])
    this.name = 'CodexRuntimeMcpServiceError'
  }

  toJSON(): Readonly<{ type: string; code: CodexRuntimeMcpServiceErrorCode }> {
    return Object.freeze({
      type: 'codex-runtime-mcp-service-error',
      code: this.code,
    })
  }
}

interface ResourceOwner {
  coordinator?: RuntimeMcpCoordinator
  lease?: CodexAppServerProfileLease
  closed: boolean
}

interface PendingOAuthFlow extends ResourceOwner {
  readonly key: string
  readonly profileId: string
  readonly serverName: string
  phase: 'starting' | 'pending'
  waitStarted: boolean
}

const SAFE_SERVICE_JSON = Object.freeze({
  type: 'codex-runtime-mcp-service',
})

/** Main-process lifecycle boundary for Codex MCP status and OAuth operations. */
export class CodexRuntimeMcpService {
  private readonly profileStore: RuntimeMcpProfileStore
  private readonly supervisor: RuntimeMcpSupervisor
  private readonly createCoordinator: (
    lease: CodexAppServerProfileLease,
    profileId: string,
  ) => RuntimeMcpCoordinator
  private readonly owners = new Set<ResourceOwner>()
  private readonly flows = new Map<string, PendingOAuthFlow>()

  private disposed = false

  constructor(options: CodexRuntimeMcpServiceOptions) {
    if (!options || typeof options !== 'object') {
      throw new TypeError('Codex runtime MCP service options are required')
    }
    if (!options.profileStore
      || typeof options.profileStore.getRuntimeProfile !== 'function') {
      throw new TypeError('Codex runtime MCP profile store is required')
    }
    if (!options.supervisor
      || typeof options.supervisor.getProfileLease !== 'function') {
      throw new TypeError('Codex runtime MCP supervisor is required')
    }
    if (options.createCoordinator !== undefined
      && typeof options.createCoordinator !== 'function') {
      throw new TypeError('Codex runtime MCP coordinator factory is invalid')
    }

    this.profileStore = options.profileStore
    this.supervisor = options.supervisor
    this.createCoordinator = options.createCoordinator
      ?? ((lease, profileId) => new CodexMcpCoordinator(
        lease.transport,
        profileId,
      ))
  }

  async listStatus(
    profileId: string,
    threadId: string,
    resumeContext: CodexRuntimeMcpThreadResumeContext,
  ): Promise<readonly CodexMcpServerStatusSummary[]> {
    this.assertActive()
    const validProfileId = requireProfileId(profileId)
    const validThreadId = requireThreadId(threadId)
    const validResumeContext = requireThreadResumeContext(resumeContext)
    const owner = this.createOwner()
    try {
      const coordinator = await this.acquireCoordinator(validProfileId, owner)
      await this.ensureThreadLoaded(owner, validThreadId, validResumeContext)
      const status = await coordinator.listStatus(validThreadId)
      this.assertOwnerActive(owner)
      return freezeStatusSummary(status)
    } catch (error) {
      throw normalizeServiceError(error, this.disposed)
    } finally {
      this.closeOwner(owner)
    }
  }

  async startOAuth(
    profileId: string,
    threadId: string,
    resumeContext: CodexRuntimeMcpThreadResumeContext,
    serverName: string,
  ): Promise<CodexRuntimeMcpOAuthStart> {
    this.assertActive()
    const validProfileId = requireProfileId(profileId)
    const validThreadId = requireThreadId(threadId)
    const validServerName = requireServerName(serverName)
    const validResumeContext = requireThreadResumeContext(resumeContext)
    const flow = this.reserveFlow(validProfileId, validServerName)

    try {
      const coordinator = await this.acquireCoordinator(validProfileId, flow)
      await this.ensureThreadLoaded(flow, validThreadId, validResumeContext)
      const status = freezeStatusSummary(
        await coordinator.listStatus(validThreadId),
      )
      this.assertOwnerActive(flow)
      const matches = status.filter(server => server.name === validServerName)
      if (matches.length !== 1 || matches[0]?.authStatus !== 'notLoggedIn') {
        throw serviceError('oauth_unavailable')
      }

      const started = await coordinator.startOAuth(validServerName)
      this.assertOwnerActive(flow)
      const authorizationUrl = requireOAuthStart(started, validServerName)
      flow.phase = 'pending'
      return Object.freeze({ authorizationUrl })
    } catch (error) {
      this.closeFlow(flow)
      throw normalizeServiceError(error, this.disposed)
    }
  }

  async waitForOAuth(
    profileId: string,
    serverName: string,
    signal?: AbortSignal,
  ): Promise<CodexRuntimeMcpOAuthStatus> {
    this.assertActive()
    const validProfileId = requireProfileId(profileId)
    const validServerName = requireServerName(serverName)
    if (signal !== undefined && !isAbortSignal(signal)) {
      throw serviceError('invalid_argument')
    }

    const flow = this.flows.get(createFlowKey(validProfileId, validServerName))
    if (!flow || flow.closed || flow.phase !== 'pending') {
      throw serviceError('no_pending_flow')
    }
    if (flow.profileId !== validProfileId || flow.serverName !== validServerName) {
      throw serviceError('no_pending_flow')
    }
    if (flow.waitStarted) throw serviceError('overloaded')
    const coordinator = flow.coordinator
    if (!coordinator) throw serviceError('operation_failed')
    flow.waitStarted = true

    try {
      const completion = await coordinator.waitForOAuth(validServerName, signal)
      this.assertOwnerActive(flow)
      return requireOAuthCompletion(completion, validServerName)
    } catch (error) {
      throw normalizeServiceError(error, this.disposed)
    } finally {
      this.closeFlow(flow)
    }
  }

  cancelOAuth(profileId: string, serverName: string): void {
    const validProfileId = requireProfileId(profileId)
    const validServerName = requireServerName(serverName)
    if (this.disposed) return
    const flow = this.flows.get(createFlowKey(validProfileId, validServerName))
    if (flow) this.closeFlow(flow)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const flow of [...this.flows.values()]) this.closeFlow(flow)
    for (const owner of [...this.owners]) this.closeOwner(owner)
  }

  toJSON(): Readonly<{ type: string }> {
    return SAFE_SERVICE_JSON
  }

  private createOwner(): ResourceOwner {
    this.assertActive()
    const owner: ResourceOwner = { closed: false }
    this.owners.add(owner)
    return owner
  }

  private reserveFlow(
    profileId: string,
    serverName: string,
  ): PendingOAuthFlow {
    const key = createFlowKey(profileId, serverName)
    if (this.flows.has(key) || this.flows.size >= MAX_PENDING_OAUTH_FLOWS) {
      throw serviceError('overloaded')
    }
    const flow: PendingOAuthFlow = {
      key,
      profileId,
      serverName,
      phase: 'starting',
      waitStarted: false,
      closed: false,
    }
    this.flows.set(key, flow)
    this.owners.add(flow)
    return flow
  }

  private async acquireCoordinator(
    profileId: string,
    owner: ResourceOwner,
  ): Promise<RuntimeMcpCoordinator> {
    const profile = await this.profileStore.getRuntimeProfile(profileId)
    this.assertOwnerActive(owner)
    if (!profile || profile.id !== profileId || typeof profile.codexHome !== 'string') {
      throw serviceError('operation_failed')
    }

    const lease = await this.supervisor.getProfileLease(profile)
    if (this.disposed || owner.closed) {
      safeReleaseLease(lease)
      this.assertOwnerActive(owner)
    }
    if (!lease) throw serviceError('operation_failed')
    owner.lease = lease
    if (lease.profileId !== profileId) throw serviceError('operation_failed')

    const coordinator = this.createCoordinator(lease, profileId)
    if (this.disposed || owner.closed) {
      safeDisposeCoordinator(coordinator)
      this.assertOwnerActive(owner)
    }
    owner.coordinator = coordinator
    return coordinator
  }

  private async resumeThread(
    owner: ResourceOwner,
    threadId: string,
    context: CodexRuntimeMcpThreadResumeContext,
  ): Promise<void> {
    const lease = owner.lease
    if (!lease) throw serviceError('operation_failed')
    const params: ThreadResumeParams = {
      threadId,
      cwd: context.cwd,
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
      config: { mcp_servers: context.mcpServers },
    }
    const response = await lease.transport.request<ThreadResumeResponse>(
      'thread/resume',
      params,
    )
    this.assertOwnerActive(owner)
    if (response?.thread?.id !== threadId) {
      throw serviceError('operation_failed')
    }
  }

  private async ensureThreadLoaded(
    owner: ResourceOwner,
    threadId: string,
    context: CodexRuntimeMcpThreadResumeContext,
  ): Promise<void> {
    if (await this.isThreadLoaded(owner, threadId)) return
    await this.resumeThread(owner, threadId, context)
  }

  private async isThreadLoaded(
    owner: ResourceOwner,
    threadId: string,
  ): Promise<boolean> {
    const lease = owner.lease
    if (!lease) throw serviceError('operation_failed')
    let cursor: string | null = null
    const seenCursors = new Set<string>()

    for (let page = 0; page < MAX_LOADED_THREAD_PAGES; page += 1) {
      const params: ThreadLoadedListParams = {
        cursor,
        limit: MAX_LOADED_THREAD_PAGE_SIZE,
      }
      const response = await lease.transport.request<ThreadLoadedListResponse>(
        'thread/loaded/list',
        params,
      )
      this.assertOwnerActive(owner)
      const loaded = parseLoadedThreadPage(response)
      if (loaded.threadIds.includes(threadId)) return true
      if (loaded.nextCursor === null) return false
      if (seenCursors.has(loaded.nextCursor)) {
        throw serviceError('operation_failed')
      }
      seenCursors.add(loaded.nextCursor)
      cursor = loaded.nextCursor
    }

    throw serviceError('operation_failed')
  }

  private closeFlow(flow: PendingOAuthFlow): void {
    if (this.flows.get(flow.key) === flow) this.flows.delete(flow.key)
    this.closeOwner(flow)
  }

  private closeOwner(owner: ResourceOwner): void {
    if (owner.closed) return
    owner.closed = true
    this.owners.delete(owner)
    const coordinator = owner.coordinator
    const lease = owner.lease
    owner.coordinator = undefined
    owner.lease = undefined
    if (coordinator) safeDisposeCoordinator(coordinator)
    if (lease) safeReleaseLease(lease)
  }

  private assertOwnerActive(owner: ResourceOwner): void {
    if (this.disposed) throw serviceError('disposed')
    if (owner.closed) throw serviceError('operation_failed')
  }

  private assertActive(): void {
    if (this.disposed) throw serviceError('disposed')
  }
}

interface LoadedThreadPage {
  readonly threadIds: readonly string[]
  readonly nextCursor: string | null
}

function parseLoadedThreadPage(value: unknown): LoadedThreadPage {
  const page = snapshotProviderPlainRecord(value)
  if (page.keys.length !== 2
    || !page.values.has('data')
    || !page.values.has('nextCursor')) {
    throw serviceError('operation_failed')
  }
  const threadIds = snapshotProviderArray(
    page.values.get('data'),
    MAX_LOADED_THREAD_PAGE_SIZE,
  ).map((threadId) => {
    if (!isThreadId(threadId)) throw serviceError('operation_failed')
    return threadId
  })
  const nextCursor = page.values.get('nextCursor')
  if (nextCursor !== null
    && (typeof nextCursor !== 'string'
      || nextCursor.length === 0
      || nextCursor.length > MAX_PAGINATION_CURSOR_LENGTH
      || CONTROL_CHARACTER_PATTERN.test(nextCursor))) {
    throw serviceError('operation_failed')
  }
  return {
    threadIds,
    nextCursor,
  }
}

function snapshotProviderPlainRecord(value: unknown): FrozenPlainRecordSnapshot {
  if (typeof value !== 'object'
    || value === null
    || Array.isArray(value)
    || nodeUtilTypes.isProxy(value)) {
    throw serviceError('operation_failed')
  }
  let prototype: object | null
  let descriptors: PropertyDescriptorMap
  try {
    prototype = Object.getPrototypeOf(value)
    descriptors = Object.getOwnPropertyDescriptors(value)
  } catch {
    throw serviceError('operation_failed')
  }
  if (prototype !== Object.prototype && prototype !== null) {
    throw serviceError('operation_failed')
  }

  const keys: string[] = []
  const values = new Map<string, unknown>()
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== 'string') throw serviceError('operation_failed')
    const descriptor = descriptors[key]
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
      throw serviceError('operation_failed')
    }
    keys.push(key)
    values.set(key, descriptor.value)
  }
  return { keys, values }
}

function snapshotProviderArray(value: unknown, maxLength: number): unknown[] {
  if (!Array.isArray(value)
    || nodeUtilTypes.isProxy(value)
    || value.length > maxLength) {
    throw serviceError('operation_failed')
  }
  let descriptors: Record<PropertyKey, PropertyDescriptor>
  try {
    descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<
      PropertyKey,
      PropertyDescriptor
    >
  } catch {
    throw serviceError('operation_failed')
  }
  if (Reflect.ownKeys(descriptors).length !== value.length + 1
    || !('length' in descriptors)) {
    throw serviceError('operation_failed')
  }

  const items: unknown[] = []
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = descriptors[String(index)]
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
      throw serviceError('operation_failed')
    }
    items.push(descriptor.value)
  }
  return items
}

function freezeStatusSummary(
  value: readonly CodexMcpServerStatusSummary[],
): readonly CodexMcpServerStatusSummary[] {
  if (!Array.isArray(value) || value.length > MAX_STATUS_SERVERS) {
    throw serviceError('operation_failed')
  }
  const names = new Set<string>()
  const summary = value.map((server): CodexMcpServerStatusSummary => {
    if (!server || typeof server !== 'object'
      || !isServerName(server.name)
      || names.has(server.name)
      || typeof server.connected !== 'boolean'
      || !isAuthStatus(server.authStatus)
      || !Array.isArray(server.toolNames)
      || server.toolNames.length > MAX_TOOLS_PER_SERVER) {
      throw serviceError('operation_failed')
    }
    names.add(server.name)
    const toolNames = server.toolNames.map((toolName: unknown) => {
      if (typeof toolName !== 'string'
        || toolName.length === 0
        || toolName.length > MAX_TOOL_NAME_LENGTH
        || CONTROL_CHARACTER_PATTERN.test(toolName)) {
        throw serviceError('operation_failed')
      }
      return toolName
    })
    return Object.freeze({
      name: server.name,
      connected: server.connected,
      authStatus: server.authStatus,
      toolNames: Object.freeze(toolNames),
    })
  })
  return Object.freeze(summary)
}

function requireOAuthStart(
  value: CodexMcpOAuthStart,
  serverName: string,
): string {
  if (!value || typeof value !== 'object' || value.serverName !== serverName) {
    throw serviceError('operation_failed')
  }
  const authorizationUrl = value.authorizationUrl
  if (typeof authorizationUrl !== 'string'
    || authorizationUrl.length === 0
    || authorizationUrl.length > MAX_AUTHORIZATION_URL_LENGTH
    || authorizationUrl !== authorizationUrl.trim()
    || /\s/u.test(authorizationUrl)) {
    throw serviceError('operation_failed')
  }
  let parsed: URL
  try {
    parsed = new URL(authorizationUrl)
  } catch {
    throw serviceError('operation_failed')
  }
  if (parsed.protocol !== 'https:'
    || parsed.hostname.length === 0
    || parsed.username.length > 0
    || parsed.password.length > 0) {
    throw serviceError('operation_failed')
  }
  return authorizationUrl
}

function requireOAuthCompletion(
  value: CodexMcpOAuthCompletion,
  serverName: string,
): CodexRuntimeMcpOAuthStatus {
  if (!value || typeof value !== 'object'
    || value.serverName !== serverName
    || (value.status !== 'succeeded' && value.status !== 'failed')) {
    throw serviceError('operation_failed')
  }
  return value.status
}

function normalizeServiceError(
  error: unknown,
  serviceDisposed: boolean,
): CodexRuntimeMcpServiceError {
  if (error instanceof CodexRuntimeMcpServiceError) return error
  if (serviceDisposed) return serviceError('disposed')
  if (error instanceof CodexMcpCoordinatorError) {
    switch (error.code) {
      case 'invalid_argument':
        return serviceError('invalid_argument')
      case 'no_pending_flow':
        return serviceError('no_pending_flow')
      case 'overloaded':
        return serviceError('overloaded')
      case 'wait_canceled':
        return serviceError('wait_canceled')
      case 'wait_timeout':
        return serviceError('wait_timeout')
      default:
        return serviceError('operation_failed')
    }
  }
  return serviceError('operation_failed')
}

function serviceError(
  code: CodexRuntimeMcpServiceErrorCode,
): CodexRuntimeMcpServiceError {
  return new CodexRuntimeMcpServiceError(code)
}

function requireProfileId(value: unknown): string {
  if (typeof value !== 'string' || !PROFILE_ID_PATTERN.test(value)) {
    throw serviceError('invalid_argument')
  }
  return value
}

function requireThreadId(value: unknown): string {
  if (!isThreadId(value)) {
    throw serviceError('invalid_argument')
  }
  return value
}

function isThreadId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 256
    && THREAD_ID_PATTERN.test(value)
}

function requireServerName(value: unknown): string {
  if (!isServerName(value)) throw serviceError('invalid_argument')
  return value
}

interface FrozenPlainRecordSnapshot {
  readonly keys: readonly string[]
  readonly values: ReadonlyMap<string, unknown>
}

function requireFrozenPlainRecord(value: unknown): FrozenPlainRecordSnapshot {
  if (typeof value !== 'object'
    || value === null
    || Array.isArray(value)
    || nodeUtilTypes.isProxy(value)
    || !Object.isFrozen(value)) {
    throw serviceError('invalid_argument')
  }

  let prototype: object | null
  let descriptors: PropertyDescriptorMap
  try {
    prototype = Object.getPrototypeOf(value)
    descriptors = Object.getOwnPropertyDescriptors(value)
  } catch {
    throw serviceError('invalid_argument')
  }
  if (prototype !== Object.prototype && prototype !== null) {
    throw serviceError('invalid_argument')
  }

  const keys: string[] = []
  const values = new Map<string, unknown>()
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== 'string') throw serviceError('invalid_argument')
    const descriptor = descriptors[key]
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
      throw serviceError('invalid_argument')
    }
    keys.push(key)
    values.set(key, descriptor.value)
  }
  return { keys, values }
}

function requireThreadResumeContext(
  value: unknown,
): CodexRuntimeMcpThreadResumeContext {
  const context = requireFrozenPlainRecord(value)
  if (context.keys.length !== 2
    || !context.values.has('cwd')
    || !context.values.has('mcpServers')) {
    throw serviceError('invalid_argument')
  }

  const cwd = context.values.get('cwd')
  if (typeof cwd !== 'string'
    || cwd.length === 0
    || cwd.length > MAX_CWD_LENGTH
    || CONTROL_CHARACTER_PATTERN.test(cwd)
    || !path.isAbsolute(cwd)
    || path.normalize(cwd) !== cwd
    || path.resolve(cwd) !== cwd
    || path.parse(cwd).root === cwd) {
    throw serviceError('invalid_argument')
  }

  const mcpServers = context.values.get('mcpServers')
  const servers = requireFrozenPlainRecord(mcpServers)
  if (servers.keys.length > MAX_STATUS_SERVERS) {
    throw serviceError('invalid_argument')
  }
  for (const serverName of servers.keys) {
    if (!isServerName(serverName)) throw serviceError('invalid_argument')
    requireFrozenPlainRecord(servers.values.get(serverName))
  }

  return value as CodexRuntimeMcpThreadResumeContext
}

function isServerName(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 64
    && SERVER_NAME_PATTERN.test(value)
    && !POISON_KEYS.has(value.toLowerCase())
}

function isAuthStatus(
  value: unknown,
): value is CodexMcpServerStatusSummary['authStatus'] {
  return value === 'unsupported'
    || value === 'notLoggedIn'
    || value === 'bearerToken'
    || value === 'oAuth'
}

function isAbortSignal(value: unknown): value is AbortSignal {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  try {
    return typeof (value as AbortSignal).aborted === 'boolean'
      && typeof (value as AbortSignal).addEventListener === 'function'
      && typeof (value as AbortSignal).removeEventListener === 'function'
  } catch {
    return false
  }
}

function safeDisposeCoordinator(coordinator: RuntimeMcpCoordinator): void {
  try {
    coordinator.dispose()
  } catch {
    // Local ownership is closed even if an injected dependency misbehaves.
  }
}

function safeReleaseLease(lease: CodexAppServerProfileLease): void {
  try {
    lease.release()
  } catch {
    // A release failure must not disclose provider state or prevent other cleanup.
  }
}

function createFlowKey(profileId: string, serverName: string): string {
  return `${profileId}\u0000${serverName}`
}
