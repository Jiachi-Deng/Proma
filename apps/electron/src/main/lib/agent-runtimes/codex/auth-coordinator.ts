import type {
  AppServerNotification,
  AppServerTransport,
} from './app-server-transport'
import type {
  AuthMode,
  PlanType,
} from './protocol/0.139.0'
import type {
  CancelLoginAccountResponse,
  CancelLoginAccountStatus,
  GetAccountResponse,
  LoginAccountResponse,
  LogoutAccountResponse,
} from './protocol/0.139.0/v2'

// Browser OAuth may include a user-driven MFA challenge. Keep the wait bounded,
// but long enough that reading an authenticator and returning to Proma is realistic.
export const DEFAULT_CODEX_AUTH_WAIT_TIMEOUT_MS = 15 * 60_000
export const DEFAULT_CODEX_API_KEY_LOGIN_TIMEOUT_MS = 30_000
export const DEFAULT_CODEX_AUTH_MAX_PENDING_WAITS = 32
export const DEFAULT_CODEX_AUTH_MAX_COMPLETED_LOGINS = 64

const MAX_LOGIN_ID_LENGTH = 256
const MAX_AUTH_URL_LENGTH = 8 * 1024
const MAX_API_KEY_LENGTH = 8 * 1024
const LOGIN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const PROFILE_ID_PATTERN = /^profile-[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/

const AUTH_MODES = new Set<AuthMode>([
  'apikey',
  'chatgpt',
  'chatgptAuthTokens',
  'agentIdentity',
  'personalAccessToken',
])

const PLAN_TYPES = new Set<PlanType>([
  'free',
  'go',
  'plus',
  'pro',
  'prolite',
  'team',
  'self_serve_business_usage_based',
  'business',
  'enterprise_cbp_usage_based',
  'enterprise',
  'edu',
  'unknown',
])

export type CodexAuthTransport = Pick<
  AppServerTransport,
  'request' | 'subscribeNotifications'
>

export interface CodexAuthClock {
  setTimeout(callback: () => void, delayMs: number): unknown
  clearTimeout(handle: unknown): void
}

export interface CodexAuthCoordinatorOptions {
  clock?: CodexAuthClock
  profileId?: string
  waitTimeoutMs?: number
  apiKeyLoginTimeoutMs?: number
  maxPendingWaits?: number
  maxCompletedLogins?: number
}

export interface CodexChatgptLoginStart {
  readonly loginId: string
  readonly authUrl: string
}

export type CodexLoginCompletionStatus =
  | 'succeeded'
  | 'failed'
  | 'canceled'

export interface CodexLoginCompletion {
  readonly loginId: string
  readonly status: CodexLoginCompletionStatus
}

export interface CodexLoginWaitOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

export type CodexUiAuthMethod = 'chatgpt' | 'api-key' | 'external'

export type CodexUiAuthState =
  | Readonly<{ status: 'unknown' }>
  | Readonly<{
    status: 'signed-out'
    requiresOpenaiAuth: boolean
  }>
  | Readonly<{
    status: 'signed-in'
    authMethod: CodexUiAuthMethod
    planType: PlanType | null
  }>

export type CodexAuthStateListener = (
  state: CodexUiAuthState,
) => void | Promise<void>

export type CodexAuthCoordinatorErrorCode =
  | 'disposed'
  | 'invalid_argument'
  | 'invalid_response'
  | 'overloaded'
  | 'profile_mismatch'
  | 'request_failed'
  | 'request_timeout'
  | 'wait_canceled'
  | 'wait_timeout'

export class CodexAuthCoordinatorError extends Error {
  constructor(
    readonly code: CodexAuthCoordinatorErrorCode,
    message: string,
    readonly loginId?: string,
  ) {
    super(message)
    this.name = 'CodexAuthCoordinatorError'
  }
}

interface PendingLoginWait {
  readonly loginId: string
  readonly resolve: (completion: CodexLoginCompletion) => void
  readonly reject: (error: CodexAuthCoordinatorError) => void
  readonly signal?: AbortSignal
  timeoutHandle?: unknown
  abortHandler?: () => void
  settled: boolean
}

interface PendingApiKeyLogin {
  readonly profileId: string
  readonly resolve: (state: CodexUiAuthState) => void
  readonly reject: (error: CodexAuthCoordinatorError) => void
  timeoutHandle?: unknown
  callerSettled: boolean
  closed: boolean
}

const ACTIVE_API_KEY_LOGINS = new Map<string, PendingApiKeyLogin>()

const SYSTEM_CLOCK: CodexAuthClock = {
  setTimeout(callback, delayMs) {
    return setTimeout(callback, delayMs)
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

const UNKNOWN_AUTH_STATE: CodexUiAuthState = Object.freeze({
  status: 'unknown',
})

const hasOwn = (value: object, key: PropertyKey): boolean =>
  Object.prototype.hasOwnProperty.call(value, key)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isPositiveSafeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

const isPlanType = (value: unknown): value is PlanType =>
  typeof value === 'string' && PLAN_TYPES.has(value as PlanType)

const isAuthMode = (value: unknown): value is AuthMode =>
  typeof value === 'string' && AUTH_MODES.has(value as AuthMode)

const isAbortSignal = (value: unknown): value is AbortSignal => {
  if (!isRecord(value)) return false
  return typeof value.aborted === 'boolean'
    && typeof value.addEventListener === 'function'
    && typeof value.removeEventListener === 'function'
}

export class CodexAuthCoordinator {
  private readonly transport: CodexAuthTransport
  private readonly clock: CodexAuthClock
  private readonly profileId?: string
  private readonly waitTimeoutMs: number
  private readonly apiKeyLoginTimeoutMs: number
  private readonly maxPendingWaits: number
  private readonly maxCompletedLogins: number
  private readonly pendingWaits = new Map<string, Set<PendingLoginWait>>()
  private readonly completedLogins = new Map<string, CodexLoginCompletion>()
  private readonly stateListeners = new Set<CodexAuthStateListener>()
  private readonly unsubscribeNotifications: () => void

  private currentState: CodexUiAuthState = UNKNOWN_AUTH_STATE
  private pendingApiKeyLogin?: PendingApiKeyLogin
  private pendingWaitCount = 0
  private disposed = false

  constructor(
    transport: CodexAuthTransport,
    options: CodexAuthCoordinatorOptions = {},
  ) {
    if (!isRecord(transport)
      || typeof transport.request !== 'function'
      || typeof transport.subscribeNotifications !== 'function') {
      throw new TypeError('A Codex app-server auth transport is required')
    }
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
      throw new TypeError('Codex auth coordinator options must be an object')
    }
    if (options.profileId !== undefined
      && (typeof options.profileId !== 'string'
        || !PROFILE_ID_PATTERN.test(options.profileId))) {
      throw new TypeError('Codex auth coordinator profileId is invalid')
    }

    const clock = options.clock ?? SYSTEM_CLOCK
    if (typeof clock !== 'object'
      || clock === null
      || typeof clock.setTimeout !== 'function'
      || typeof clock.clearTimeout !== 'function') {
      throw new TypeError('Codex auth coordinator clock is invalid')
    }
    this.clock = clock
    this.profileId = options.profileId
    this.waitTimeoutMs = options.waitTimeoutMs
      ?? DEFAULT_CODEX_AUTH_WAIT_TIMEOUT_MS
    this.apiKeyLoginTimeoutMs = options.apiKeyLoginTimeoutMs
      ?? DEFAULT_CODEX_API_KEY_LOGIN_TIMEOUT_MS
    this.maxPendingWaits = options.maxPendingWaits
      ?? DEFAULT_CODEX_AUTH_MAX_PENDING_WAITS
    this.maxCompletedLogins = options.maxCompletedLogins
      ?? DEFAULT_CODEX_AUTH_MAX_COMPLETED_LOGINS

    if (!isPositiveSafeInteger(this.waitTimeoutMs)) {
      throw new TypeError('waitTimeoutMs must be a positive safe integer')
    }
    if (!isPositiveSafeInteger(this.apiKeyLoginTimeoutMs)) {
      throw new TypeError('apiKeyLoginTimeoutMs must be a positive safe integer')
    }
    if (!isPositiveSafeInteger(this.maxPendingWaits)) {
      throw new TypeError('maxPendingWaits must be a positive safe integer')
    }
    if (!isPositiveSafeInteger(this.maxCompletedLogins)) {
      throw new TypeError('maxCompletedLogins must be a positive safe integer')
    }

    this.transport = transport
    this.unsubscribeNotifications = transport.subscribeNotifications(
      this.handleNotification,
    )
  }

  async startChatgptLogin(): Promise<CodexChatgptLoginStart> {
    this.assertApiKeyLoginIdle()
    const response = await this.request<LoginAccountResponse>(
      'account/login/start',
      { type: 'chatgpt' },
    )
    return parseLoginStartResponse(response)
  }

  async loginWithApiKey(
    profileId: string,
    apiKey: string,
  ): Promise<CodexUiAuthState> {
    this.assertActive()
    const validProfileId = requireProfileId(profileId)
    requireApiKey(apiKey)
    if (this.profileId !== validProfileId) {
      throw new CodexAuthCoordinatorError(
        'profile_mismatch',
        'Codex auth coordinator profile does not match',
      )
    }
    if (this.pendingApiKeyLogin || ACTIVE_API_KEY_LOGINS.has(validProfileId)) {
      throw new CodexAuthCoordinatorError(
        'overloaded',
        'A Codex API-key login is already in progress',
      )
    }

    const result = new Promise<CodexUiAuthState>((resolve, reject) => {
      const pending: PendingApiKeyLogin = {
        profileId: validProfileId,
        resolve,
        reject,
        callerSettled: false,
        closed: false,
      }
      this.pendingApiKeyLogin = pending
      ACTIVE_API_KEY_LOGINS.set(validProfileId, pending)
      try {
        pending.timeoutHandle = this.clock.setTimeout(() => {
          this.rejectApiKeyLogin(pending, new CodexAuthCoordinatorError(
            'request_timeout',
            'Timed out while confirming Codex API-key login',
          ))
        }, this.apiKeyLoginTimeoutMs)
        void this.performApiKeyLogin(pending, apiKey)
      } catch {
        this.rejectApiKeyLogin(pending, new CodexAuthCoordinatorError(
          'request_failed',
          'Codex API-key login failed',
        ))
        this.closeApiKeyLogin(pending)
      }
    })

    return await result
  }

  async waitForLogin(
    loginId: string,
    options: CodexLoginWaitOptions = {},
  ): Promise<CodexLoginCompletion> {
    this.assertActive()
    const validLoginId = requireLoginId(loginId, 'invalid_argument')
    if (typeof options !== 'object' || options === null || Array.isArray(options)) {
      throw new CodexAuthCoordinatorError(
        'invalid_argument',
        'Login wait options must be an object',
        validLoginId,
      )
    }

    const timeoutMs = options.timeoutMs ?? this.waitTimeoutMs
    if (!isPositiveSafeInteger(timeoutMs)) {
      throw new CodexAuthCoordinatorError(
        'invalid_argument',
        'Login wait timeout must be a positive safe integer',
        validLoginId,
      )
    }
    const signal = options.signal
    if (signal !== undefined && !isAbortSignal(signal)) {
      throw new CodexAuthCoordinatorError(
        'invalid_argument',
        'Login wait signal must be an AbortSignal',
        validLoginId,
      )
    }
    if (signal?.aborted) {
      throw new CodexAuthCoordinatorError(
        'wait_canceled',
        'Codex login wait was canceled',
        validLoginId,
      )
    }

    const completed = this.completedLogins.get(validLoginId)
    if (completed) return completed
    if (this.pendingWaitCount >= this.maxPendingWaits) {
      throw new CodexAuthCoordinatorError(
        'overloaded',
        'Codex login wait limit reached',
        validLoginId,
      )
    }

    return await new Promise<CodexLoginCompletion>((resolve, reject) => {
      const waiter: PendingLoginWait = {
        loginId: validLoginId,
        resolve,
        reject,
        signal,
        settled: false,
      }

      let waiters = this.pendingWaits.get(validLoginId)
      if (!waiters) {
        waiters = new Set()
        this.pendingWaits.set(validLoginId, waiters)
      }
      waiters.add(waiter)
      this.pendingWaitCount += 1

      waiter.timeoutHandle = this.clock.setTimeout(() => {
        this.rejectWaiter(waiter, new CodexAuthCoordinatorError(
          'wait_timeout',
          'Timed out waiting for Codex login completion',
          validLoginId,
        ))
      }, timeoutMs)

      if (signal) {
        waiter.abortHandler = () => {
          this.rejectWaiter(waiter, new CodexAuthCoordinatorError(
            'wait_canceled',
            'Codex login wait was canceled',
            validLoginId,
          ))
        }
        signal.addEventListener('abort', waiter.abortHandler, { once: true })
      }
    })
  }

  async cancelLogin(loginId: string): Promise<CancelLoginAccountStatus> {
    this.assertActive()
    const validLoginId = requireLoginId(loginId, 'invalid_argument')
    this.assertApiKeyLoginIdle()
    const response = await this.request<CancelLoginAccountResponse>(
      'account/login/cancel',
      { loginId: validLoginId },
    )
    const status = parseCancelResponse(response)

    if (status === 'canceled' && !this.completedLogins.has(validLoginId)) {
      this.recordCompletion(createCompletion(validLoginId, 'canceled'))
    }
    return status
  }

  async readAccount(): Promise<CodexUiAuthState> {
    this.assertApiKeyLoginIdle()
    const response = await this.request<GetAccountResponse>(
      'account/read',
      { refreshToken: false },
    )
    const state = parseAccountResponse(response)
    this.publishState(state)
    return state
  }

  async logout(): Promise<CodexUiAuthState> {
    this.assertApiKeyLoginIdle()
    const response = await this.request<LogoutAccountResponse>(
      'account/logout',
    )
    parseLogoutResponse(response)

    for (const loginId of [...this.pendingWaits.keys()]) {
      this.recordCompletion(createCompletion(loginId, 'canceled'))
    }
    const state = createSignedOutState(true)
    this.publishState(state)
    return state
  }

  getState(): CodexUiAuthState {
    this.assertActive()
    return this.currentState
  }

  toJSON(): CodexUiAuthState {
    return this.currentState
  }

  subscribeState(listener: CodexAuthStateListener): () => void {
    this.assertActive()
    if (typeof listener !== 'function') {
      throw new TypeError('Codex auth state listener must be a function')
    }
    this.stateListeners.add(listener)
    let subscribed = true
    return () => {
      if (!subscribed) return
      subscribed = false
      this.stateListeners.delete(listener)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    try {
      this.unsubscribeNotifications()
    } catch {
      // 即使 transport 行为异常，也必须释放本地 waiter。
    }

    const error = new CodexAuthCoordinatorError(
      'disposed',
      'Codex auth coordinator is disposed',
    )
    if (this.pendingApiKeyLogin) {
      const pending = this.pendingApiKeyLogin
      this.rejectApiKeyLogin(pending, error)
    }
    for (const waiters of [...this.pendingWaits.values()]) {
      for (const waiter of [...waiters]) this.rejectWaiter(waiter, error)
    }
    this.completedLogins.clear()
    this.stateListeners.clear()
    this.currentState = UNKNOWN_AUTH_STATE
  }

  private readonly handleNotification = (
    notification: AppServerNotification,
  ): void => {
    if (this.disposed || !isRecord(notification)) return
    if (notification.method === 'account/login/completed') {
      const completion = parseLoginCompletedNotification(notification.params)
      if (completion) this.recordCompletion(completion)
      return
    }
    if (notification.method === 'account/updated') {
      // API-key 登录必须以显式 account/read 回读为准，不能让通知抢先发布状态。
      if (this.profileId && ACTIVE_API_KEY_LOGINS.has(this.profileId)) return
      const state = parseAccountUpdatedNotification(notification.params)
      if (state) this.publishState(state)
    }
  }

  private async performApiKeyLogin(
    pending: PendingApiKeyLogin,
    apiKey: string,
  ): Promise<void> {
    try {
      const loginResponse = await this.request<LoginAccountResponse>(
        'account/login/start',
        { type: 'apiKey', apiKey },
      )
      if (!this.canContinueApiKeyLogin(pending)) return
      parseApiKeyLoginResponse(loginResponse)

      const accountResponse = await this.request<GetAccountResponse>(
        'account/read',
        { refreshToken: false },
      )
      if (!this.canContinueApiKeyLogin(pending)) return
      const state = parseApiKeyAccountResponse(accountResponse)
      if (!this.canContinueApiKeyLogin(pending)) return

      this.publishState(state)
      this.resolveApiKeyLogin(pending, state)
    } catch (error) {
      this.rejectApiKeyLogin(pending, normalizeApiKeyLoginError(error))
    } finally {
      this.closeApiKeyLogin(pending)
    }
  }

  private canContinueApiKeyLogin(pending: PendingApiKeyLogin): boolean {
    return !this.disposed
      && this.pendingApiKeyLogin === pending
      && this.profileId === pending.profileId
      && ACTIVE_API_KEY_LOGINS.get(pending.profileId) === pending
      && !pending.callerSettled
      && !pending.closed
  }

  private resolveApiKeyLogin(
    pending: PendingApiKeyLogin,
    state: CodexUiAuthState,
  ): void {
    if (pending.callerSettled) return
    pending.callerSettled = true
    this.clearApiKeyLoginTimeout(pending)
    pending.resolve(state)
  }

  private rejectApiKeyLogin(
    pending: PendingApiKeyLogin,
    error: CodexAuthCoordinatorError,
  ): void {
    if (pending.callerSettled) return
    pending.callerSettled = true
    this.clearApiKeyLoginTimeout(pending)
    pending.reject(error)
  }

  private closeApiKeyLogin(pending: PendingApiKeyLogin): void {
    if (pending.closed) return
    pending.closed = true
    this.clearApiKeyLoginTimeout(pending)
    if (this.pendingApiKeyLogin === pending) this.pendingApiKeyLogin = undefined
    if (ACTIVE_API_KEY_LOGINS.get(pending.profileId) === pending) {
      ACTIVE_API_KEY_LOGINS.delete(pending.profileId)
    }
  }

  private clearApiKeyLoginTimeout(pending: PendingApiKeyLogin): void {
    if (pending.timeoutHandle === undefined) return
    this.clock.clearTimeout(pending.timeoutHandle)
    pending.timeoutHandle = undefined
  }

  private assertApiKeyLoginIdle(): void {
    this.assertActive()
    if (this.profileId && ACTIVE_API_KEY_LOGINS.has(this.profileId)) {
      throw new CodexAuthCoordinatorError(
        'overloaded',
        'A Codex API-key login is already in progress',
      )
    }
  }

  private recordCompletion(completion: CodexLoginCompletion): void {
    this.completedLogins.delete(completion.loginId)
    this.completedLogins.set(completion.loginId, completion)
    while (this.completedLogins.size > this.maxCompletedLogins) {
      const oldestLoginId = this.completedLogins.keys().next().value
      if (typeof oldestLoginId !== 'string') break
      this.completedLogins.delete(oldestLoginId)
    }

    const waiters = this.pendingWaits.get(completion.loginId)
    if (!waiters) return
    for (const waiter of [...waiters]) this.resolveWaiter(waiter, completion)
  }

  private resolveWaiter(
    waiter: PendingLoginWait,
    completion: CodexLoginCompletion,
  ): void {
    if (!this.releaseWaiter(waiter)) return
    waiter.resolve(completion)
  }

  private rejectWaiter(
    waiter: PendingLoginWait,
    error: CodexAuthCoordinatorError,
  ): void {
    if (!this.releaseWaiter(waiter)) return
    waiter.reject(error)
  }

  private releaseWaiter(waiter: PendingLoginWait): boolean {
    if (waiter.settled) return false
    waiter.settled = true
    if (waiter.timeoutHandle !== undefined) {
      this.clock.clearTimeout(waiter.timeoutHandle)
    }
    if (waiter.signal && waiter.abortHandler) {
      waiter.signal.removeEventListener('abort', waiter.abortHandler)
    }

    const waiters = this.pendingWaits.get(waiter.loginId)
    if (waiters?.delete(waiter)) {
      this.pendingWaitCount -= 1
      if (waiters.size === 0) this.pendingWaits.delete(waiter.loginId)
    }
    return true
  }

  private publishState(state: CodexUiAuthState): void {
    if (this.disposed) return
    this.currentState = state
    for (const listener of [...this.stateListeners]) {
      try {
        void Promise.resolve(listener(state)).catch(() => undefined)
      } catch {
        // UI listener 失败不能传导到 app-server transport。
      }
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
      throw new CodexAuthCoordinatorError(
        'request_failed',
        'Codex auth request failed',
      )
    }
    this.assertActive()
    return response
  }

  private assertActive(): void {
    if (this.disposed) {
      throw new CodexAuthCoordinatorError(
        'disposed',
        'Codex auth coordinator is disposed',
      )
    }
  }
}

function requireLoginId(
  value: unknown,
  errorCode: 'invalid_argument' | 'invalid_response',
): string {
  if (typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_LOGIN_ID_LENGTH
    || !LOGIN_ID_PATTERN.test(value)) {
    throw new CodexAuthCoordinatorError(
      errorCode,
      errorCode === 'invalid_response'
        ? 'Codex returned an invalid login id'
        : 'Codex login id is invalid',
    )
  }
  return value
}

function requireProfileId(value: unknown): string {
  if (typeof value !== 'string' || !PROFILE_ID_PATTERN.test(value)) {
    throw new CodexAuthCoordinatorError(
      'invalid_argument',
      'Codex profile id is invalid',
    )
  }
  return value
}

function requireApiKey(value: unknown): void {
  if (typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_API_KEY_LENGTH
    || !isPrintableAscii(value)) {
    throw new CodexAuthCoordinatorError(
      'invalid_argument',
      'Codex API key is invalid',
    )
  }
}

function isPrintableAscii(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code < 0x21 || code > 0x7e) return false
  }
  return true
}

function parseLoginStartResponse(value: unknown): CodexChatgptLoginStart {
  if (!isRecord(value) || value.type !== 'chatgpt') {
    throw invalidResponse('Codex returned an invalid ChatGPT login response')
  }
  const loginId = requireLoginId(value.loginId, 'invalid_response')
  const authUrl = requireHttpsAuthUrl(value.authUrl)
  return Object.freeze({ loginId, authUrl })
}

function parseApiKeyLoginResponse(value: unknown): void {
  if (!isRecord(value)
    || value.type !== 'apiKey'
    || Object.keys(value).length !== 1) {
    throw invalidResponse('Codex returned an invalid API-key login response')
  }
}

function parseApiKeyAccountResponse(value: unknown): CodexUiAuthState {
  if (!isRecord(value)
    || Object.keys(value).length !== 2
    || !hasOwn(value, 'account')
    || !hasOwn(value, 'requiresOpenaiAuth')
    || typeof value.requiresOpenaiAuth !== 'boolean'
    || !isRecord(value.account)
    || Object.keys(value.account).length !== 1
    || value.account.type !== 'apiKey') {
    throw invalidResponse('Codex did not confirm the API-key account')
  }
  return createSignedInState('api-key', null)
}

function requireHttpsAuthUrl(value: unknown): string {
  if (typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_AUTH_URL_LENGTH
    || value.trim() !== value
    || /\s/.test(value)) {
    throw invalidResponse('Codex returned an invalid HTTPS auth URL')
  }

  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    throw invalidResponse('Codex returned an invalid HTTPS auth URL')
  }
  if (parsed.protocol !== 'https:'
    || parsed.hostname.length === 0
    || parsed.username.length > 0
    || parsed.password.length > 0) {
    throw invalidResponse('Codex returned an invalid HTTPS auth URL')
  }
  return value
}

function parseCancelResponse(value: unknown): CancelLoginAccountStatus {
  if (!isRecord(value)
    || (value.status !== 'canceled' && value.status !== 'notFound')) {
    throw invalidResponse('Codex returned an invalid login cancellation response')
  }
  return value.status
}

function parseLogoutResponse(value: unknown): void {
  if (!isRecord(value) || Object.keys(value).length !== 0) {
    throw invalidResponse('Codex returned an invalid logout response')
  }
}

function parseAccountResponse(value: unknown): CodexUiAuthState {
  if (!isRecord(value)
    || !hasOwn(value, 'account')
    || typeof value.requiresOpenaiAuth !== 'boolean') {
    throw invalidResponse('Codex returned an invalid account response')
  }
  if (value.account === null) {
    return createSignedOutState(value.requiresOpenaiAuth)
  }
  if (!isRecord(value.account) || typeof value.account.type !== 'string') {
    throw invalidResponse('Codex returned an invalid account response')
  }

  if (value.account.type === 'apiKey') {
    return createSignedInState('api-key', null)
  }
  if (value.account.type === 'amazonBedrock') {
    return createSignedInState('external', null)
  }
  if (value.account.type === 'chatgpt'
    && typeof value.account.email === 'string'
    && isPlanType(value.account.planType)) {
    return createSignedInState('chatgpt', value.account.planType)
  }
  throw invalidResponse('Codex returned an invalid account response')
}

function parseLoginCompletedNotification(
  value: unknown,
): CodexLoginCompletion | undefined {
  if (!isRecord(value)
    || !hasOwn(value, 'loginId')
    || !hasOwn(value, 'success')
    || !hasOwn(value, 'error')
    || typeof value.success !== 'boolean'
    || (value.error !== null && typeof value.error !== 'string')) {
    return undefined
  }

  let loginId: string
  try {
    loginId = requireLoginId(value.loginId, 'invalid_response')
  } catch {
    return undefined
  }
  return createCompletion(
    loginId,
    value.success ? 'succeeded' : 'failed',
  )
}

function parseAccountUpdatedNotification(
  value: unknown,
): CodexUiAuthState | undefined {
  if (!isRecord(value)
    || !hasOwn(value, 'authMode')
    || !hasOwn(value, 'planType')) {
    return undefined
  }
  if (value.authMode === null) {
    return value.planType === null ? createSignedOutState(true) : undefined
  }
  if (!isAuthMode(value.authMode)
    || (value.planType !== null && !isPlanType(value.planType))) {
    return undefined
  }

  const authMethod = mapAuthMode(value.authMode)
  return createSignedInState(
    authMethod,
    authMethod === 'chatgpt' ? value.planType : null,
  )
}

function mapAuthMode(authMode: AuthMode): CodexUiAuthMethod {
  if (authMode === 'apikey') return 'api-key'
  if (authMode === 'chatgpt' || authMode === 'chatgptAuthTokens') {
    return 'chatgpt'
  }
  return 'external'
}

function createCompletion(
  loginId: string,
  status: CodexLoginCompletionStatus,
): CodexLoginCompletion {
  return Object.freeze({ loginId, status })
}

function createSignedOutState(requiresOpenaiAuth: boolean): CodexUiAuthState {
  return Object.freeze({ status: 'signed-out', requiresOpenaiAuth })
}

function createSignedInState(
  authMethod: CodexUiAuthMethod,
  planType: PlanType | null,
): CodexUiAuthState {
  return Object.freeze({ status: 'signed-in', authMethod, planType })
}

function invalidResponse(message: string): CodexAuthCoordinatorError {
  return new CodexAuthCoordinatorError('invalid_response', message)
}

function normalizeApiKeyLoginError(error: unknown): CodexAuthCoordinatorError {
  if (error instanceof CodexAuthCoordinatorError) return error
  return new CodexAuthCoordinatorError(
    'request_failed',
    'Codex API-key login failed',
  )
}
