import { afterEach, describe, expect, test } from 'bun:test'
import type {
  AppServerNotification,
  AppServerNotificationHandler,
} from './app-server-transport'
import {
  CodexAuthCoordinator,
  DEFAULT_CODEX_AUTH_WAIT_TIMEOUT_MS,
  type CodexAuthClock,
  type CodexAuthCoordinatorOptions,
  type CodexAuthTransport,
} from './auth-coordinator'

const activeCoordinators: CodexAuthCoordinator[] = []
const activeClocks: FakeClock[] = []

afterEach(() => {
  for (const coordinator of activeCoordinators) coordinator.dispose()
  for (const clock of activeClocks) expect(clock.pendingTimerCount()).toBe(0)
  activeCoordinators.length = 0
  activeClocks.length = 0
})

describe('CodexAuthCoordinator', () => {
  test('uses only the stable ChatGPT auth requests and returns redacted values', async () => {
    const { coordinator, transport } = createHarness()
    transport.onRequest = (method) => {
      if (method === 'account/login/start') {
        return {
          type: 'chatgpt',
          loginId: 'login-1',
          authUrl: 'https://auth.openai.com/oauth/authorize?state=one',
          accessToken: 'start-secret',
        }
      }
      if (method === 'account/login/cancel') return { status: 'canceled' }
      if (method === 'account/read') {
        return {
          account: {
            type: 'chatgpt',
            email: 'person@example.com',
            planType: 'plus',
            accessToken: 'account-secret',
          },
          requiresOpenaiAuth: false,
          authToken: 'response-secret',
        }
      }
      if (method === 'account/logout') return {}
      throw new Error(`Unexpected request: ${method}`)
    }

    const start = await coordinator.startChatgptLogin()
    const account = await coordinator.readAccount()
    const cancelStatus = await coordinator.cancelLogin(start.loginId)
    const loggedOut = await coordinator.logout()

    expect(start).toEqual({
      loginId: 'login-1',
      authUrl: 'https://auth.openai.com/oauth/authorize?state=one',
    })
    expect(Object.isFrozen(start)).toBe(true)
    expect(account).toEqual({
      status: 'signed-in',
      authMethod: 'chatgpt',
      planType: 'plus',
    })
    expect(cancelStatus).toBe('canceled')
    expect(loggedOut).toEqual({
      status: 'signed-out',
      requiresOpenaiAuth: true,
    })
    expect(transport.requests).toEqual([
      { method: 'account/login/start', params: { type: 'chatgpt' } },
      { method: 'account/read', params: { refreshToken: false } },
      { method: 'account/login/cancel', params: { loginId: 'login-1' } },
      { method: 'account/logout', params: undefined },
    ])

    const publicValues = JSON.stringify({ start, account, loggedOut, coordinator })
    expect(publicValues).not.toContain('person@example.com')
    expect(publicValues).not.toContain('start-secret')
    expect(publicValues).not.toContain('account-secret')
    expect(publicValues).not.toContain('response-secret')
  })

  test('strictly rejects malformed login ids and non-HTTPS auth URLs', async () => {
    const { coordinator, transport } = createHarness()
    const invalidResponses: unknown[] = [
      { type: 'apiKey' },
      { type: 'chatgpt', loginId: '', authUrl: 'https://auth.openai.com/' },
      { type: 'chatgpt', loginId: ' login-1', authUrl: 'https://auth.openai.com/' },
      { type: 'chatgpt', loginId: 'login/1', authUrl: 'https://auth.openai.com/' },
      { type: 'chatgpt', loginId: 'login-1', authUrl: 'http://auth.openai.com/' },
      { type: 'chatgpt', loginId: 'login-1', authUrl: 'https://user:pass@auth.openai.com/' },
      { type: 'chatgpt', loginId: 'login-1', authUrl: ' https://auth.openai.com/' },
    ]
    transport.onRequest = () => invalidResponses.shift()

    for (let index = 0; index < 7; index += 1) {
      await expect(coordinator.startChatgptLogin()).rejects.toMatchObject({
        code: 'invalid_response',
      })
    }
  })

  test('handles a completion notification that wins the start-response race', async () => {
    const { coordinator, transport, clock } = createHarness()
    const startResponse = deferred<unknown>()
    transport.onRequest = () => startResponse.promise

    const startPromise = coordinator.startChatgptLogin()
    transport.emit('account/login/completed', {
      loginId: 'race-login',
      success: true,
      error: null,
    })
    startResponse.resolve({
      type: 'chatgpt',
      loginId: 'race-login',
      authUrl: 'https://auth.openai.com/oauth/authorize?state=race',
    })

    expect(await startPromise).toEqual({
      loginId: 'race-login',
      authUrl: 'https://auth.openai.com/oauth/authorize?state=race',
    })
    expect(await coordinator.waitForLogin('race-login')).toEqual({
      loginId: 'race-login',
      status: 'succeeded',
    })
    expect(clock.pendingTimerCount()).toBe(0)
  })

  test('does not retain or expose a login failure payload', async () => {
    const { coordinator, transport } = createHarness()
    transport.emit('account/login/completed', {
      loginId: 'failed-login',
      success: false,
      error: 'access_token=failure-secret',
      email: 'failure@example.com',
    })

    const completion = await coordinator.waitForLogin('failed-login')
    expect(completion).toEqual({
      loginId: 'failed-login',
      status: 'failed',
    })
    expect(JSON.stringify({ completion, coordinator })).not.toContain('failure-secret')
    expect(JSON.stringify({ completion, coordinator })).not.toContain('failure@example.com')
  })

  test('does not expose sensitive transport rejection data', async () => {
    const { coordinator, transport } = createHarness()
    transport.onRequest = () => Promise.reject(Object.assign(
      new Error('access_token=transport-secret'),
      {
        data: {
          authToken: 'transport-secret',
          email: 'transport@example.com',
        },
      },
    ))

    const outcome = await captureOutcome(coordinator.readAccount())
    expect(outcome).toMatchObject({
      status: 'rejected',
      error: {
        code: 'request_failed',
        message: 'Codex auth request failed',
      },
    })
    expect(JSON.stringify(outcome)).not.toContain('transport-secret')
    expect(JSON.stringify(outcome)).not.toContain('transport@example.com')
  })

  test('times waits out with an injected deterministic clock', async () => {
    const { coordinator, clock } = createHarness()
    const wait = coordinator.waitForLogin('slow-login', { timeoutMs: 50 })
    const outcome = captureOutcome(wait)

    await clock.advance(49)
    expect(clock.pendingTimerCount()).toBe(1)
    await clock.advance(1)
    expect(await outcome).toMatchObject({
      status: 'rejected',
      error: {
        code: 'wait_timeout',
        loginId: 'slow-login',
      },
    })
    expect(clock.pendingTimerCount()).toBe(0)
  })

  test('keeps the default browser wait open for a bounded MFA window', async () => {
    const { coordinator, clock } = createHarness()
    const outcome = captureOutcome(coordinator.waitForLogin('mfa-login'))

    await clock.advance(DEFAULT_CODEX_AUTH_WAIT_TIMEOUT_MS - 1)
    expect(clock.pendingTimerCount()).toBe(1)
    await clock.advance(1)
    expect(await outcome).toMatchObject({
      status: 'rejected',
      error: {
        code: 'wait_timeout',
        loginId: 'mfa-login',
      },
    })
  })

  test('supports local AbortSignal cancellation without issuing a server request', async () => {
    const { coordinator, transport, clock } = createHarness()
    const controller = new AbortController()
    const wait = coordinator.waitForLogin('local-cancel', {
      signal: controller.signal,
    })
    const outcome = captureOutcome(wait)

    controller.abort()
    expect(await outcome).toMatchObject({
      status: 'rejected',
      error: {
        code: 'wait_canceled',
        loginId: 'local-cancel',
      },
    })
    expect(clock.pendingTimerCount()).toBe(0)
    expect(transport.requests).toEqual([])
  })

  test('cancels through app-server and settles current and future waits', async () => {
    const { coordinator, transport, clock } = createHarness()
    transport.onRequest = () => ({ status: 'canceled' })
    const currentWait = coordinator.waitForLogin('server-cancel')

    expect(await coordinator.cancelLogin('server-cancel')).toBe('canceled')
    const expected = { loginId: 'server-cancel', status: 'canceled' } as const
    expect(await currentWait).toEqual(expected)
    expect(await coordinator.waitForLogin('server-cancel')).toEqual(expected)
    expect(transport.requests).toEqual([{
      method: 'account/login/cancel',
      params: { loginId: 'server-cancel' },
    }])
    expect(clock.pendingTimerCount()).toBe(0)
  })

  test('preserves a completion that races a not-found cancel response', async () => {
    const { coordinator, transport } = createHarness()
    const cancelResponse = deferred<unknown>()
    transport.onRequest = () => cancelResponse.promise

    const cancelPromise = coordinator.cancelLogin('cancel-race')
    transport.emit('account/login/completed', {
      loginId: 'cancel-race',
      success: true,
      error: null,
    })
    cancelResponse.resolve({ status: 'notFound' })

    expect(await cancelPromise).toBe('notFound')
    expect(await coordinator.waitForLogin('cancel-race')).toEqual({
      loginId: 'cancel-race',
      status: 'succeeded',
    })
  })

  test('does not turn a not-found cancel response into a false canceled completion', async () => {
    const { coordinator, transport } = createHarness()
    transport.onRequest = () => ({ status: 'notFound' })
    const wait = coordinator.waitForLogin('late-completion')
    let settled = false
    void wait.then(() => { settled = true })

    expect(await coordinator.cancelLogin('late-completion')).toBe('notFound')
    await Promise.resolve()
    expect(settled).toBe(false)

    transport.emit('account/login/completed', {
      loginId: 'late-completion',
      success: true,
      error: null,
    })
    expect(await wait).toEqual({
      loginId: 'late-completion',
      status: 'succeeded',
    })
  })

  test('maps account responses and updates without retaining identity data', async () => {
    const { coordinator, transport } = createHarness()
    const states: unknown[] = []
    coordinator.subscribeState(() => {
      throw new Error('listener failure must be isolated')
    })
    coordinator.subscribeState((state) => {
      states.push(state)
    })
    transport.onRequest = () => ({
      account: {
        type: 'chatgpt',
        email: 'private@example.com',
        planType: 'team',
        authToken: 'private-token',
      },
      requiresOpenaiAuth: false,
    })

    expect(await coordinator.readAccount()).toEqual({
      status: 'signed-in',
      authMethod: 'chatgpt',
      planType: 'team',
    })
    transport.emit('account/updated', {
      authMode: 'personalAccessToken',
      planType: 'pro',
      email: 'notification@example.com',
      token: 'notification-token',
    })
    transport.emit('account/updated', { authMode: null, planType: null })

    expect(states).toEqual([
      { status: 'signed-in', authMethod: 'chatgpt', planType: 'team' },
      { status: 'signed-in', authMethod: 'external', planType: null },
      { status: 'signed-out', requiresOpenaiAuth: true },
    ])
    expect(coordinator.getState()).toEqual({
      status: 'signed-out',
      requiresOpenaiAuth: true,
    })
    expect(JSON.stringify({ states, coordinator })).not.toContain('private@example.com')
    expect(JSON.stringify({ states, coordinator })).not.toContain('private-token')
    expect(JSON.stringify({ states, coordinator })).not.toContain('notification@example.com')
    expect(JSON.stringify({ states, coordinator })).not.toContain('notification-token')
  })

  test('ignores unknown and malformed notifications without poisoning waits or state', async () => {
    const { coordinator, transport, clock } = createHarness()
    const states: unknown[] = []
    coordinator.subscribeState((state) => {
      states.push(state)
    })
    const wait = coordinator.waitForLogin('valid-login', { timeoutMs: 25 })
    const outcome = captureOutcome(wait)

    transport.emit('turn/completed', { loginId: 'valid-login' })
    transport.emit('account/login/completed', {
      loginId: null,
      success: true,
      error: null,
    })
    transport.emit('account/login/completed', {
      loginId: 'invalid/login',
      success: true,
      error: null,
    })
    transport.emit('account/login/completed', {
      loginId: 'valid-login',
      success: 'yes',
      error: null,
    })
    transport.emit('account/login/completed', {
      loginId: 'valid-login',
      success: true,
      error: { token: 'secret' },
    })
    transport.emit('account/updated', { authMode: 'future-mode', planType: null })
    transport.emit('account/updated', { authMode: null, planType: 'plus' })

    await clock.advance(25)
    expect(await outcome).toMatchObject({
      status: 'rejected',
      error: { code: 'wait_timeout' },
    })
    expect(states).toEqual([])
    expect(coordinator.getState()).toEqual({ status: 'unknown' })
  })

  test('fails malformed account and logout responses without publishing state', async () => {
    const { coordinator, transport } = createHarness()
    const states: unknown[] = []
    const responses: unknown[] = [
      {
        account: { type: 'chatgpt', email: 'person@example.com', planType: 'future' },
        requiresOpenaiAuth: false,
      },
      { unexpected: true },
    ]
    transport.onRequest = () => responses.shift()
    coordinator.subscribeState((state) => {
      states.push(state)
    })

    await expect(coordinator.readAccount()).rejects.toMatchObject({
      code: 'invalid_response',
    })
    await expect(coordinator.logout()).rejects.toMatchObject({
      code: 'invalid_response',
    })
    expect(states).toEqual([])
    expect(coordinator.getState()).toEqual({ status: 'unknown' })
  })

  test('bounds pending waits and releases capacity after cancellation', async () => {
    const { coordinator, clock } = createHarness({ maxPendingWaits: 1 })
    const firstController = new AbortController()
    const first = coordinator.waitForLogin('pending-one', {
      signal: firstController.signal,
    })
    const firstOutcome = captureOutcome(first)

    await expect(coordinator.waitForLogin('pending-two')).rejects.toMatchObject({
      code: 'overloaded',
    })
    firstController.abort()
    expect(await firstOutcome).toMatchObject({
      status: 'rejected',
      error: { code: 'wait_canceled' },
    })

    const secondController = new AbortController()
    const second = coordinator.waitForLogin('pending-two', {
      signal: secondController.signal,
    })
    const secondOutcome = captureOutcome(second)
    secondController.abort()
    expect(await secondOutcome).toMatchObject({
      status: 'rejected',
      error: { code: 'wait_canceled' },
    })
    expect(clock.pendingTimerCount()).toBe(0)
  })

  test('bounds the completion race cache with deterministic FIFO eviction', async () => {
    const { coordinator, transport, clock } = createHarness({
      maxCompletedLogins: 2,
    })
    for (const loginId of ['cached-one', 'cached-two', 'cached-three']) {
      transport.emit('account/login/completed', {
        loginId,
        success: true,
        error: null,
      })
    }

    expect(await coordinator.waitForLogin('cached-two')).toEqual({
      loginId: 'cached-two',
      status: 'succeeded',
    })
    expect(await coordinator.waitForLogin('cached-three')).toEqual({
      loginId: 'cached-three',
      status: 'succeeded',
    })
    const evicted = coordinator.waitForLogin('cached-one')
    let evictedSettled = false
    void evicted.then(() => {
      evictedSettled = true
    })
    await flushMicrotasks()
    expect(evictedSettled).toBe(false)
    expect(clock.pendingTimerCount()).toBe(1)

    transport.emit('account/login/completed', {
      loginId: 'cached-one',
      success: false,
      error: 'ignored',
    })
    expect(await evicted).toEqual({
      loginId: 'cached-one',
      status: 'failed',
    })
    expect(clock.pendingTimerCount()).toBe(0)
  })

  test('logout and dispose settle waits, clear timers, and unsubscribe safely', async () => {
    const { coordinator, transport, clock } = createHarness()
    transport.onRequest = () => ({})
    const logoutWait = coordinator.waitForLogin('logout-login')
    expect(await coordinator.logout()).toEqual({
      status: 'signed-out',
      requiresOpenaiAuth: true,
    })
    expect(await logoutWait).toEqual({
      loginId: 'logout-login',
      status: 'canceled',
    })

    const disposeWait = coordinator.waitForLogin('dispose-login')
    const disposeOutcome = captureOutcome(disposeWait)
    coordinator.dispose()
    coordinator.dispose()
    expect(await disposeOutcome).toMatchObject({
      status: 'rejected',
      error: { code: 'disposed' },
    })

    expect(clock.pendingTimerCount()).toBe(0)
    expect(transport.subscriberCount).toBe(0)
    expect(() => coordinator.getState()).toThrow(/disposed/)
    await expect(coordinator.readAccount()).rejects.toMatchObject({
      code: 'disposed',
    })
  })
})

interface AuthRequestCall {
  method: string
  params: unknown
}

class FakeAuthTransport implements CodexAuthTransport {
  readonly requests: AuthRequestCall[] = []
  onRequest: (method: string, params: unknown) => unknown | Promise<unknown> = (
    method,
  ) => {
    throw new Error(`Unexpected request: ${method}`)
  }

  private readonly subscribers = new Set<AppServerNotificationHandler>()

  get subscriberCount(): number {
    return this.subscribers.size
  }

  request<TResult = unknown>(method: string, params?: unknown): Promise<TResult> {
    this.requests.push({ method, params })
    try {
      return Promise.resolve(this.onRequest(method, params)) as Promise<TResult>
    } catch (error) {
      return Promise.reject(error)
    }
  }

  subscribeNotifications(handler: AppServerNotificationHandler): () => void {
    this.subscribers.add(handler)
    let subscribed = true
    return () => {
      if (!subscribed) return
      subscribed = false
      this.subscribers.delete(handler)
    }
  }

  emit(method: string, params: unknown): void {
    const notification = { method, params } as AppServerNotification
    for (const subscriber of [...this.subscribers]) void subscriber(notification)
  }
}

class FakeClock implements CodexAuthClock {
  private readonly timers = new Map<number, {
    dueAt: number
    callback: () => void
  }>()
  private now = 0
  private nextHandle = 1

  setTimeout(callback: () => void, delayMs: number): number {
    const handle = this.nextHandle
    this.nextHandle += 1
    this.timers.set(handle, { dueAt: this.now + delayMs, callback })
    return handle
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === 'number') this.timers.delete(handle)
  }

  pendingTimerCount(): number {
    return this.timers.size
  }

  async advance(durationMs: number): Promise<void> {
    const target = this.now + durationMs
    while (true) {
      const next = [...this.timers.entries()]
        .filter(([, timer]) => timer.dueAt <= target)
        .sort(([leftHandle, left], [rightHandle, right]) =>
          left.dueAt - right.dueAt || leftHandle - rightHandle)[0]
      if (!next) break
      const [handle, timer] = next
      this.now = timer.dueAt
      this.timers.delete(handle)
      timer.callback()
      await flushMicrotasks()
    }
    this.now = target
    await flushMicrotasks()
  }
}

function createHarness(options: CodexAuthCoordinatorOptions = {}): {
  coordinator: CodexAuthCoordinator
  transport: FakeAuthTransport
  clock: FakeClock
} {
  const transport = new FakeAuthTransport()
  const clock = new FakeClock()
  const coordinator = new CodexAuthCoordinator(transport, { ...options, clock })
  activeCoordinators.push(coordinator)
  activeClocks.push(clock)
  return { coordinator, transport, clock }
}

function deferred<T>(): {
  promise: Promise<T>
  resolve(value: T): void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

function captureOutcome<T>(promise: Promise<T>): Promise<
  | { status: 'fulfilled'; value: T }
  | { status: 'rejected'; error: unknown }
> {
  return promise.then(
    value => ({ status: 'fulfilled' as const, value }),
    error => ({ status: 'rejected' as const, error }),
  )
}
