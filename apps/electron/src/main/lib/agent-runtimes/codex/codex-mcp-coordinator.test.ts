import { afterEach, describe, expect, test } from 'bun:test'
import type {
  AppServerNotification,
  AppServerNotificationHandler,
} from './app-server-transport'
import {
  CodexMcpCoordinator,
  DEFAULT_CODEX_MCP_OAUTH_TIMEOUT_MS,
  type CodexMcpCoordinatorOptions,
  type CodexMcpTimer,
  type CodexMcpTransport,
} from './codex-mcp-coordinator'

const activeCoordinators: CodexMcpCoordinator[] = []
const activeTimers: FakeTimer[] = []

afterEach(() => {
  for (const coordinator of activeCoordinators) coordinator.dispose()
  for (const timer of activeTimers) expect(timer.pendingTimerCount()).toBe(0)
  activeCoordinators.length = 0
  activeTimers.length = 0
})

describe('CodexMcpCoordinator status', () => {
  test('returns a frozen, sorted, renderer-safe MCP summary', async () => {
    const { coordinator, transport } = createHarness()
    transport.onRequest = (method) => {
      expect(method).toBe('mcpServerStatus/list')
      return {
        data: [
          createStatus('zeta', {
            authStatus: 'oAuth',
            connected: true,
            tools: [
              createTool('z_tool', 'tool-secret-z'),
              createTool('a_tool', 'tool-secret-a'),
            ],
            secret: 'provider-secret-zeta',
          }),
          createStatus('alpha', {
            authStatus: 'notLoggedIn',
            connected: false,
            tools: [createTool('read_data', 'tool-secret-read')],
            secret: 'provider-secret-alpha',
          }),
        ],
        nextCursor: null,
      }
    }

    const summary = await coordinator.listStatus('thread-123')

    expect(transport.requests).toEqual([{
      method: 'mcpServerStatus/list',
      params: {
        detail: 'toolsAndAuthOnly',
        limit: 64,
        threadId: 'thread-123',
      },
    }])
    expect(summary).toEqual([
      {
        name: 'alpha',
        connected: false,
        authStatus: 'notLoggedIn',
        toolNames: ['read_data'],
      },
      {
        name: 'zeta',
        connected: true,
        authStatus: 'oAuth',
        toolNames: ['a_tool', 'z_tool'],
      },
    ])
    expect(Object.isFrozen(summary)).toBe(true)
    for (const status of summary) {
      expect(Object.isFrozen(status)).toBe(true)
      expect(Object.isFrozen(status.toolNames)).toBe(true)
    }

    const rendered = JSON.stringify(summary)
    expect(rendered).not.toContain('provider-secret')
    expect(rendered).not.toContain('tool-secret')
    expect(rendered).not.toContain('version-private')
    expect(rendered).not.toContain('private.example')
    expect(rendered).not.toContain('resources')
    expect(rendered).not.toContain('description')
  })

  test('accepts multiline tool descriptions and projects only the tool name', async () => {
    const { coordinator, transport } = createHarness()
    const tool = createTool('read_notes')
    tool.description = 'Reads notes.\nSupports filters.\r\n\tReturns matching notes.'
    transport.onRequest = () => ({
      data: [createStatus('codex_apps', { tools: [tool] })],
      nextCursor: null,
    })

    const summary = await coordinator.listStatus('thread-multiline-description')

    expect(summary).toEqual([{
      name: 'codex_apps',
      connected: true,
      authStatus: 'unsupported',
      toolNames: ['read_notes'],
    }])
    expect(JSON.stringify(summary)).not.toContain('Reads notes')
    expect(JSON.stringify(summary)).not.toContain('Supports filters')
  })

  test('rejects invalid thread ids without using the transport', async () => {
    const { coordinator, transport } = createHarness()
    const invalidIds: unknown[] = [
      '',
      ' thread',
      'thread/one',
      'thread\none',
      'x'.repeat(257),
      null,
    ]
    for (const threadId of invalidIds) {
      await expect(coordinator.listStatus(threadId as string)).rejects.toMatchObject({
        code: 'invalid_argument',
        message: 'Codex MCP thread id is invalid',
      })
    }
    expect(transport.requests).toEqual([])
  })

  test('fails closed on malformed, paginated, oversized, or ambiguous status data', async () => {
    const { coordinator, transport } = createHarness()
    const valid = createStatus('primary', {
      authStatus: 'unsupported',
      connected: true,
      tools: [createTool('read')],
    })
    const invalidResponses: unknown[] = [
      null,
      { data: [], nextCursor: 'provider-cursor-secret' },
      { data: Array.from({ length: 65 }, (_, index) => createStatus(`s${index}`)), nextCursor: null },
      { data: [valid, valid], nextCursor: null },
      { data: [{ ...valid, authStatus: 'secret-auth-mode' }], nextCursor: null },
      { data: [{ ...valid, resources: [{ uri: 'https://secret.example/resource' }] }], nextCursor: null },
      { data: [{ ...valid, extra: 'provider-extra-secret' }], nextCursor: null },
      { data: [{ ...valid, tools: createToolMap(257) }], nextCursor: null },
      { data: [{ ...valid, tools: { one: createTool('duplicate'), two: createTool('duplicate') } }], nextCursor: null },
      { data: [createStatus('constructor')], nextCursor: null },
    ]
    transport.onRequest = () => invalidResponses.shift()

    for (let index = 0; index < 10; index += 1) {
      const outcome = await captureOutcome(coordinator.listStatus('thread-valid'))
      expect(outcome).toMatchObject({
        status: 'rejected',
        error: {
          code: 'invalid_response',
          message: 'Codex returned an invalid MCP response',
        },
      })
      expect(JSON.stringify(outcome)).not.toContain('secret')
    }
  })

  test('rejects NUL, ESC, malformed Unicode, and over-64-KiB tool descriptions', async () => {
    const { coordinator, transport } = createHarness()
    const invalidDescriptions = [
      'safe\u0000unsafe',
      'safe\u001bunsafe',
      'safe\ud800unsafe',
      'x'.repeat((64 * 1024) + 1),
    ]
    const responses = invalidDescriptions.map((description, index) => {
      const tool = createTool(`unsafe_${index}`)
      tool.description = description
      return {
        data: [createStatus(`server_${index}`, { tools: [tool] })],
        nextCursor: null,
      }
    })
    transport.onRequest = () => responses.shift()

    for (let index = 0; index < invalidDescriptions.length; index += 1) {
      await expect(
        coordinator.listStatus(`thread-invalid-description-${index}`),
      ).rejects.toMatchObject({
        code: 'invalid_response',
        message: 'Codex returned an invalid MCP response',
      })
    }
  })

  test('rejects proxies and accessors without invoking provider code', async () => {
    const { coordinator, transport } = createHarness()
    let getterCalls = 0
    const accessorResponse = Object.defineProperty({}, 'data', {
      enumerable: true,
      get() {
        getterCalls += 1
        return []
      },
    })
    Object.defineProperty(accessorResponse, 'nextCursor', {
      enumerable: true,
      value: null,
    })
    const proxyResponse = new Proxy({ data: [], nextCursor: null }, {})
    const accessorArray: unknown[] = [null]
    Object.defineProperty(accessorArray, '0', {
      enumerable: true,
      get() {
        getterCalls += 1
        return createStatus('hidden')
      },
    })
    const proxyArray = new Proxy([createStatus('proxied')], {})
    const responses = [
      accessorResponse,
      proxyResponse,
      { data: accessorArray, nextCursor: null },
      { data: proxyArray, nextCursor: null },
    ]
    transport.onRequest = () => responses.shift()

    await expect(coordinator.listStatus('thread-accessor')).rejects.toMatchObject({
      code: 'invalid_response',
    })
    await expect(coordinator.listStatus('thread-proxy')).rejects.toMatchObject({
      code: 'invalid_response',
    })
    await expect(coordinator.listStatus('thread-array-accessor')).rejects.toMatchObject({
      code: 'invalid_response',
    })
    await expect(coordinator.listStatus('thread-array-proxy')).rejects.toMatchObject({
      code: 'invalid_response',
    })
    expect(getterCalls).toBe(0)
  })

  test('bounds nested provider values and aggregate response text', async () => {
    const { coordinator, transport } = createHarness()
    let nested: Record<string, unknown> = { type: 'string' }
    for (let index = 0; index < 40; index += 1) nested = { nested }
    const deepTool = createTool('deep')
    deepTool.inputSchema = nested
    const largeTool = createTool('large', 'x'.repeat((2 * 1024 * 1024) + 1))
    const responses = [
      { data: [createStatus('deep', { tools: [deepTool] })], nextCursor: null },
      { data: [createStatus('large', { tools: [largeTool] })], nextCursor: null },
    ]
    transport.onRequest = () => responses.shift()

    await expect(coordinator.listStatus('thread-deep')).rejects.toMatchObject({
      code: 'invalid_response',
      message: 'Codex returned an invalid MCP response',
    })
    await expect(coordinator.listStatus('thread-large')).rejects.toMatchObject({
      code: 'invalid_response',
      message: 'Codex returned an invalid MCP response',
    })
  })

  test('redacts provider status request failures', async () => {
    const { coordinator, transport } = createHarness()
    transport.onRequest = () => {
      throw new Error('status-provider-secret')
    }
    const outcome = await captureOutcome(coordinator.listStatus('thread-safe'))
    expect(outcome).toMatchObject({
      status: 'rejected',
      error: {
        code: 'request_failed',
        message: 'Codex MCP request failed',
      },
    })
    expect(JSON.stringify(outcome)).not.toContain('status-provider-secret')
  })
})

describe('CodexMcpCoordinator OAuth', () => {
  test('starts stable MCP OAuth and returns only one validated HTTPS URL', async () => {
    const { coordinator, transport } = createHarness()
    transport.onRequest = (method, params) => {
      expect(method).toBe('mcpServer/oauth/login')
      expect(params).toEqual({ name: 'github' })
      return { authorizationUrl: 'https://auth.example/oauth?state=opaque' }
    }

    const start = await coordinator.startOAuth('github')
    expect(start).toEqual({
      serverName: 'github',
      authorizationUrl: 'https://auth.example/oauth?state=opaque',
    })
    expect(Object.isFrozen(start)).toBe(true)

    transport.emit('mcpServer/oauthLogin/completed', {
      name: 'github',
      success: true,
      error: 'provider-completion-secret',
    })
    const completion = await coordinator.waitForOAuth('github')
    expect(completion).toEqual({ serverName: 'github', status: 'succeeded' })
    expect(Object.isFrozen(completion)).toBe(true)
    expect(JSON.stringify(completion)).not.toContain('provider-completion-secret')
  })

  test('strictly validates server names before transport use', async () => {
    const { coordinator, transport } = createHarness()
    const invalidNames: unknown[] = [
      '',
      'server.name',
      ' server',
      'server ',
      'server/name',
      'constructor',
      'x'.repeat(65),
      null,
    ]
    for (const serverName of invalidNames) {
      await expect(coordinator.startOAuth(serverName as string)).rejects.toMatchObject({
        code: 'invalid_argument',
        message: 'Codex MCP server name is invalid',
      })
      await expect(coordinator.waitForOAuth(serverName as string)).rejects.toMatchObject({
        code: 'invalid_argument',
      })
    }
    expect(transport.requests).toEqual([])
  })

  test('rejects invalid or non-unique authorization URL responses', async () => {
    const { coordinator, transport } = createHarness()
    const providerSecret = 'oauth-provider-secret'
    const responses: unknown[] = [
      { authorizationUrl: 'http://auth.example/oauth' },
      { authorizationUrl: 'https://user:pass@auth.example/oauth' },
      { authorizationUrl: ' https://auth.example/oauth' },
      { authorizationUrl: 'https://auth.example/oauth', extra: providerSecret },
      { authorizationUrl: `https://auth.example/${'x'.repeat(8 * 1024)}` },
    ]
    transport.onRequest = () => responses.shift()

    for (const serverName of ['one', 'two', 'three', 'four', 'five']) {
      const outcome = await captureOutcome(coordinator.startOAuth(serverName))
      expect(outcome).toMatchObject({
        status: 'rejected',
        error: {
          code: 'invalid_response',
          message: 'Codex returned an invalid MCP OAuth response',
        },
      })
      expect(JSON.stringify(outcome)).not.toContain(providerSecret)
    }
  })

  test('captures completion that arrives before the start response', async () => {
    const { coordinator, transport } = createHarness()
    const response = deferred<unknown>()
    transport.onRequest = () => response.promise

    const startPromise = coordinator.startOAuth('race_server')
    const waitPromise = coordinator.waitForOAuth('race_server')
    transport.emit('mcpServer/oauthLogin/completed', {
      name: 'race_server',
      success: true,
      error: 'early-notification-secret',
    })
    await flushMicrotasks()
    response.resolve({
      authorizationUrl: 'https://auth.example/race?state=opaque',
    })

    expect(await startPromise).toEqual({
      serverName: 'race_server',
      authorizationUrl: 'https://auth.example/race?state=opaque',
    })
    expect(await waitPromise).toEqual({
      serverName: 'race_server',
      status: 'succeeded',
    })
  })

  test('caches a bounded completion race until waitForOAuth consumes it', async () => {
    const { coordinator, transport } = createHarness({ maxPendingFlows: 1 })
    transport.onRequest = (_method, params) => ({
      authorizationUrl: `https://auth.example/${(params as { name: string }).name}`,
    })

    await coordinator.startOAuth('first')
    transport.emit('mcpServer/oauthLogin/completed', {
      name: 'first',
      success: false,
      error: 'cached-provider-secret',
    })
    await expect(coordinator.startOAuth('second')).rejects.toMatchObject({
      code: 'overloaded',
      message: 'Codex MCP OAuth flow limit reached',
    })
    expect(await coordinator.waitForOAuth('first')).toEqual({
      serverName: 'first',
      status: 'failed',
    })

    await coordinator.startOAuth('second')
    transport.emit('mcpServer/oauthLogin/completed', {
      name: 'second',
      success: true,
    })
    expect(await coordinator.waitForOAuth('second')).toEqual({
      serverName: 'second',
      status: 'succeeded',
    })
  })

  test('globally serializes one profile/server while allowing other keys', async () => {
    const primary = createHarness({}, 'profile-primary')
    const competing = createHarness({}, 'profile-primary')
    const otherProfile = createHarness({}, 'profile-secondary')
    for (const transport of [
      primary.transport,
      competing.transport,
      otherProfile.transport,
    ]) {
      transport.onRequest = (_method, params) => ({
        authorizationUrl: `https://auth.example/${(params as { name: string }).name}`,
      })
    }

    await primary.coordinator.startOAuth('shared')
    await expect(competing.coordinator.startOAuth('shared')).rejects.toMatchObject({
      code: 'overloaded',
      message: 'A Codex MCP OAuth flow is already pending',
    })
    await competing.coordinator.startOAuth('different')
    await otherProfile.coordinator.startOAuth('shared')

    primary.transport.emit('mcpServer/oauthLogin/completed', {
      name: 'shared', success: true,
    })
    competing.transport.emit('mcpServer/oauthLogin/completed', {
      name: 'different', success: true,
    })
    otherProfile.transport.emit('mcpServer/oauthLogin/completed', {
      name: 'shared', success: false,
    })
    expect(await primary.coordinator.waitForOAuth('shared')).toMatchObject({ status: 'succeeded' })
    expect(await competing.coordinator.waitForOAuth('different')).toMatchObject({ status: 'succeeded' })
    expect(await otherProfile.coordinator.waitForOAuth('shared')).toMatchObject({ status: 'failed' })

    await competing.coordinator.startOAuth('shared')
    competing.transport.emit('mcpServer/oauthLogin/completed', {
      name: 'shared', success: true,
    })
    await competing.coordinator.waitForOAuth('shared')
  })

  test('uses the 15 minute default and releases a timed-out global flow', async () => {
    const primary = createHarness({}, 'profile-primary')
    const competing = createHarness({}, 'profile-primary')
    for (const transport of [primary.transport, competing.transport]) {
      transport.onRequest = () => ({
        authorizationUrl: 'https://auth.example/timeout',
      })
    }

    await primary.coordinator.startOAuth('timeout_server')
    const wait = captureOutcome(primary.coordinator.waitForOAuth('timeout_server'))
    await primary.timer.advance(DEFAULT_CODEX_MCP_OAUTH_TIMEOUT_MS - 1)
    expect(primary.timer.pendingTimerCount()).toBe(1)
    await primary.timer.advance(1)
    expect(await wait).toMatchObject({
      status: 'rejected',
      error: {
        code: 'wait_timeout',
        message: 'Timed out waiting for Codex MCP OAuth completion',
      },
    })

    await competing.coordinator.startOAuth('timeout_server')
    competing.transport.emit('mcpServer/oauthLogin/completed', {
      name: 'timeout_server', success: true,
    })
    await competing.coordinator.waitForOAuth('timeout_server')
  })

  test('supports an injected timeout without exposing a late payload', async () => {
    const { coordinator, transport, timer } = createHarness({ oauthTimeoutMs: 50 })
    transport.onRequest = () => ({ authorizationUrl: 'https://auth.example/short' })
    await coordinator.startOAuth('short')
    const wait = captureOutcome(coordinator.waitForOAuth('short'))
    await timer.advance(50)
    expect(await wait).toMatchObject({
      status: 'rejected',
      error: { code: 'wait_timeout' },
    })
    transport.emit('mcpServer/oauthLogin/completed', {
      name: 'short',
      success: false,
      error: 'late-timeout-secret',
    })
    await expect(coordinator.waitForOAuth('short')).rejects.toMatchObject({
      code: 'no_pending_flow',
    })
  })

  test('aborts one waiter without releasing the still-active provider flow', async () => {
    const primary = createHarness({}, 'profile-primary')
    const competing = createHarness({}, 'profile-primary')
    primary.transport.onRequest = () => ({
      authorizationUrl: 'https://auth.example/abort',
    })
    await primary.coordinator.startOAuth('abort_server')
    const abortController = new AbortController()
    const wait = captureOutcome(
      primary.coordinator.waitForOAuth('abort_server', abortController.signal),
    )
    abortController.abort('caller-secret')
    expect(await wait).toMatchObject({
      status: 'rejected',
      error: {
        code: 'wait_canceled',
        message: 'Codex MCP OAuth wait was canceled',
      },
    })

    await expect(competing.coordinator.startOAuth('abort_server')).rejects.toMatchObject({
      code: 'overloaded',
    })
    primary.transport.emit('mcpServer/oauthLogin/completed', {
      name: 'abort_server',
      success: true,
      error: 'after-abort-secret',
    })
    expect(await primary.coordinator.waitForOAuth('abort_server')).toEqual({
      serverName: 'abort_server',
      status: 'succeeded',
    })
    expect(JSON.stringify(wait)).not.toContain('caller-secret')
  })

  test('rejects duplicate waits but permits another wait after abort', async () => {
    const { coordinator, transport } = createHarness()
    transport.onRequest = () => ({ authorizationUrl: 'https://auth.example/wait' })
    await coordinator.startOAuth('wait_server')
    const controller = new AbortController()
    const first = captureOutcome(coordinator.waitForOAuth(
      'wait_server',
      controller.signal,
    ))
    await expect(coordinator.waitForOAuth('wait_server')).rejects.toMatchObject({
      code: 'overloaded',
      message: 'A Codex MCP OAuth wait is already pending',
    })
    controller.abort()
    await first

    const second = coordinator.waitForOAuth('wait_server')
    transport.emit('mcpServer/oauthLogin/completed', {
      name: 'wait_server', success: true,
    })
    expect(await second).toMatchObject({ status: 'succeeded' })
  })

  test('normalizes a malformed AbortSignal that throws a secret', async () => {
    const { coordinator, transport } = createHarness()
    transport.onRequest = () => ({ authorizationUrl: 'https://auth.example/signal' })
    await coordinator.startOAuth('signal_server')
    const signal = Object.defineProperties({}, {
      aborted: {
        get() {
          throw new Error('abort-signal-secret')
        },
      },
      addEventListener: { value() {} },
      removeEventListener: { value() {} },
    }) as AbortSignal

    const outcome = await captureOutcome(coordinator.waitForOAuth(
      'signal_server',
      signal,
    ))
    expect(outcome).toMatchObject({
      status: 'rejected',
      error: {
        code: 'invalid_argument',
        message: 'Codex MCP OAuth wait signal is invalid',
      },
    })
    expect(JSON.stringify(outcome)).not.toContain('abort-signal-secret')

    transport.emit('mcpServer/oauthLogin/completed', {
      name: 'signal_server', success: true,
    })
    await coordinator.waitForOAuth('signal_server')
  })

  test('dispose rejects start and wait, unsubscribes, and releases the global flow', async () => {
    const primary = createHarness({}, 'profile-primary')
    const response = deferred<unknown>()
    primary.transport.onRequest = () => response.promise
    const start = captureOutcome(primary.coordinator.startOAuth('dispose_server'))
    const wait = captureOutcome(primary.coordinator.waitForOAuth('dispose_server'))
    await flushMicrotasks()

    primary.coordinator.dispose()
    expect(await wait).toMatchObject({
      status: 'rejected',
      error: { code: 'disposed' },
    })
    expect(primary.transport.subscriberCount).toBe(0)
    expect(primary.timer.pendingTimerCount()).toBe(0)
    response.resolve({
      authorizationUrl: 'https://auth.example/late?secret=dispose-secret',
    })
    expect(await start).toMatchObject({
      status: 'rejected',
      error: { code: 'disposed' },
    })

    const replacement = createHarness({}, 'profile-primary')
    replacement.transport.onRequest = () => ({
      authorizationUrl: 'https://auth.example/replacement',
    })
    await replacement.coordinator.startOAuth('dispose_server')
    replacement.transport.emit('mcpServer/oauthLogin/completed', {
      name: 'dispose_server', success: true,
    })
    await replacement.coordinator.waitForOAuth('dispose_server')
  })

  test('ignores unknown and malformed notifications without leaking secrets', async () => {
    const { coordinator, transport } = createHarness()
    transport.onRequest = () => ({ authorizationUrl: 'https://auth.example/safe' })
    await coordinator.startOAuth('safe_server')
    const wait = coordinator.waitForOAuth('safe_server')
    const malformed = [
      null,
      { name: 'safe_server', success: 'yes', error: 'malformed-secret-one' },
      { name: 'bad.name', success: true, error: 'malformed-secret-two' },
      { name: 'safe_server', success: false, error: 42 },
      { name: 'safe_server', success: true, unknown: 'malformed-secret-three' },
    ]
    transport.emit('unknown/method', { name: 'safe_server', success: true })
    for (const params of malformed) {
      transport.emit('mcpServer/oauthLogin/completed', params)
    }
    await flushMicrotasks()
    transport.emit('mcpServer/oauthLogin/completed', {
      name: 'safe_server',
      success: false,
      error: 'real-provider-secret',
    })
    const completion = await wait
    expect(completion).toEqual({ serverName: 'safe_server', status: 'failed' })
    expect(JSON.stringify({ completion, coordinator })).not.toContain('secret')
  })

  test('redacts provider start failures and permits a clean retry', async () => {
    const { coordinator, transport } = createHarness()
    let attempt = 0
    transport.onRequest = () => {
      attempt += 1
      if (attempt === 1) throw new Error('oauth-request-provider-secret')
      return { authorizationUrl: 'https://auth.example/retry' }
    }
    const failed = await captureOutcome(coordinator.startOAuth('retry_server'))
    expect(failed).toMatchObject({
      status: 'rejected',
      error: {
        code: 'request_failed',
        message: 'Codex MCP request failed',
      },
    })
    expect(JSON.stringify(failed)).not.toContain('oauth-request-provider-secret')

    await coordinator.startOAuth('retry_server')
    transport.emit('mcpServer/oauthLogin/completed', {
      name: 'retry_server', success: true,
    })
    await coordinator.waitForOAuth('retry_server')
  })

  test('validates constructor dependencies and hides internal transport state', () => {
    const secret = 'transport-object-secret'
    const transport = new FakeMcpTransport()
    Object.assign(transport, { secret })
    const timer = new FakeTimer()
    const coordinator = new CodexMcpCoordinator(
      transport,
      'profile-primary',
      { timer },
    )
    activeCoordinators.push(coordinator)
    activeTimers.push(timer)
    expect(JSON.stringify(coordinator)).toBe('{"type":"codex-mcp-coordinator"}')
    expect(JSON.stringify(coordinator)).not.toContain(secret)

    expect(() => new CodexMcpCoordinator(
      null as unknown as CodexMcpTransport,
      'profile-primary',
    )).toThrow('A Codex app-server MCP transport is required')
    expect(() => new CodexMcpCoordinator(
      transport,
      'primary',
    )).toThrow('Codex MCP coordinator profileId is invalid')
    expect(() => new CodexMcpCoordinator(
      transport,
      'profile-primary',
      { oauthTimeoutMs: 0 },
    )).toThrow('oauthTimeoutMs must be a positive safe integer')
    expect(() => new CodexMcpCoordinator(
      transport,
      'profile-primary',
      { maxPendingFlows: 0 },
    )).toThrow('maxPendingFlows must be a positive safe integer')
  })
})

interface RequestCall {
  readonly method: string
  readonly params: unknown
}

class FakeMcpTransport implements CodexMcpTransport {
  readonly requests: RequestCall[] = []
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

class FakeTimer implements CodexMcpTimer {
  private readonly timers = new Map<number, {
    readonly dueAt: number
    readonly callback: () => void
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
        .sort(([leftHandle, left], [rightHandle, right]) => (
          left.dueAt - right.dueAt || leftHandle - rightHandle
        ))[0]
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

function createHarness(
  options: CodexMcpCoordinatorOptions = {},
  profileId = 'profile-primary',
): {
  coordinator: CodexMcpCoordinator
  transport: FakeMcpTransport
  timer: FakeTimer
} {
  const transport = new FakeMcpTransport()
  const timer = new FakeTimer()
  const coordinator = new CodexMcpCoordinator(
    transport,
    profileId,
    { ...options, timer },
  )
  activeCoordinators.push(coordinator)
  activeTimers.push(timer)
  return { coordinator, transport, timer }
}

function createStatus(
  name: string,
  options: {
    authStatus?: string
    connected?: boolean
    tools?: readonly Record<string, unknown>[]
    secret?: string
  } = {},
): Record<string, unknown> {
  return {
    name,
    serverInfo: options.connected === false
      ? null
      : {
        name: `${name}-implementation`,
        title: null,
        version: 'version-private',
        description: options.secret ?? null,
        icons: null,
        websiteUrl: 'https://private.example/server',
      },
    tools: Object.fromEntries((options.tools ?? []).map(tool => [tool.name, tool])),
    resources: [],
    resourceTemplates: [],
    authStatus: options.authStatus ?? 'unsupported',
  }
}

function createTool(name: string, secret = 'tool-description'): Record<string, unknown> {
  return {
    name,
    description: secret,
    inputSchema: {
      type: 'object',
      properties: {
        token: { type: 'string', description: `${secret}-schema` },
      },
    },
  }
}

function createToolMap(count: number): Record<string, unknown> {
  return Object.fromEntries(Array.from({ length: count }, (_, index) => {
    const name = `tool_${index}`
    return [name, createTool(name)]
  }))
}

function deferred<T>(): {
  readonly promise: Promise<T>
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
