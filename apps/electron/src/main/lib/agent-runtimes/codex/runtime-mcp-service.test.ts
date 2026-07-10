import { afterEach, describe, expect, test } from 'bun:test'
import type { CodexAppServerProfileLease } from './app-server-supervisor'
import {
  CodexMcpCoordinatorError,
  type CodexMcpOAuthCompletion,
  type CodexMcpOAuthStart,
  type CodexMcpServerStatusSummary,
} from './codex-mcp-coordinator'
import {
  CodexRuntimeMcpService,
  type CodexRuntimeMcpServiceOptions,
} from './runtime-mcp-service'

const activeServices: CodexRuntimeMcpService[] = []

afterEach(() => {
  for (const service of activeServices) service.dispose()
  activeServices.length = 0
})

describe('CodexRuntimeMcpService status', () => {
  test('uses a short lease and returns a detached, deeply frozen summary', async () => {
    const fixture = createFixture()
    fixture.queueCoordinator({
      statuses: [
        status('github', 'notLoggedIn', false, ['search', 'read']),
        status('docs', 'oAuth', true, ['lookup']),
      ],
    })

    const summary = await fixture.service.listStatus(
      'profile-primary',
      'thread-status',
    )

    expect(summary).toEqual([
      {
        name: 'github',
        connected: false,
        authStatus: 'notLoggedIn',
        toolNames: ['search', 'read'],
      },
      {
        name: 'docs',
        connected: true,
        authStatus: 'oAuth',
        toolNames: ['lookup'],
      },
    ])
    expect(Object.isFrozen(summary)).toBe(true)
    for (const server of summary) {
      expect(Object.isFrozen(server)).toBe(true)
      expect(Object.isFrozen(server.toolNames)).toBe(true)
    }
    expect(fixture.coordinators[0]?.calls).toEqual(['list:thread-status'])
    expect(fixture.coordinators[0]?.disposeCount).toBe(1)
    expect(fixture.leases[0]?.releaseCount).toBe(1)
  })

  test('releases every acquired resource on profile, lease, factory, and list failures', async () => {
    const profileFailure = createFixture({
      profileError: new Error('profile-provider-secret'),
    })
    const profileOutcome = await captureOutcome(
      profileFailure.service.listStatus('profile-primary', 'thread-one'),
    )
    expectFixedFailure(profileOutcome, 'operation_failed')
    expect(profileFailure.leases).toHaveLength(0)

    const leaseFailure = createFixture({
      leaseError: new Error('lease-provider-secret'),
    })
    const leaseOutcome = await captureOutcome(
      leaseFailure.service.listStatus('profile-primary', 'thread-two'),
    )
    expectFixedFailure(leaseOutcome, 'operation_failed')
    expect(leaseFailure.coordinators).toHaveLength(0)

    const factoryFailure = createFixture({
      factoryError: new Error('factory-provider-secret'),
    })
    const factoryOutcome = await captureOutcome(
      factoryFailure.service.listStatus('profile-primary', 'thread-three'),
    )
    expectFixedFailure(factoryOutcome, 'operation_failed')
    expect(factoryFailure.leases[0]?.releaseCount).toBe(1)

    const listFailure = createFixture()
    listFailure.queueCoordinator({
      listError: new Error('list-provider-secret'),
    })
    const listOutcome = await captureOutcome(
      listFailure.service.listStatus('profile-primary', 'thread-four'),
    )
    expectFixedFailure(listOutcome, 'operation_failed')
    expect(listFailure.coordinators[0]?.disposeCount).toBe(1)
    expect(listFailure.leases[0]?.releaseCount).toBe(1)

    expect(JSON.stringify({
      profileOutcome,
      leaseOutcome,
      factoryOutcome,
      listOutcome,
    })).not.toContain('provider-secret')
  })

  test('fails with fixed argument errors before acquiring a lease', async () => {
    const fixture = createFixture()
    const outcomes = await Promise.all([
      captureOutcome(fixture.service.listStatus('primary', 'thread-valid')),
      captureOutcome(fixture.service.listStatus('profile-primary', 'thread/invalid')),
      captureOutcome(fixture.service.startOAuth(
        'profile-primary',
        'thread-valid',
        'constructor',
      )),
    ])
    for (const outcome of outcomes) expectFixedFailure(outcome, 'invalid_argument')
    expect(fixture.leases).toHaveLength(0)
  })
})

describe('CodexRuntimeMcpService OAuth lifecycle', () => {
  test('gates start on status, holds one lease, and returns only terminal status', async () => {
    const fixture = createFixture()
    const started = await fixture.service.startOAuth(
      'profile-primary',
      'thread-primary',
      'github',
    )

    expect(started).toEqual({
      authorizationUrl: 'https://auth.example/github?state=opaque',
    })
    expect(Object.isFrozen(started)).toBe(true)
    expect(fixture.coordinators[0]?.calls).toEqual([
      'list:thread-primary',
      'start:github',
    ])
    expect(fixture.coordinators[0]?.disposeCount).toBe(0)
    expect(fixture.leases[0]?.releaseCount).toBe(0)

    expect(await fixture.service.waitForOAuth(
      'profile-primary',
      'github',
    )).toBe('succeeded')
    expect(fixture.coordinators[0]?.calls).toEqual([
      'list:thread-primary',
      'start:github',
      'wait:github',
    ])
    expect(fixture.coordinators[0]?.disposeCount).toBe(1)
    expect(fixture.leases[0]?.releaseCount).toBe(1)
  })

  test('returns failed as data and never exposes provider completion details', async () => {
    const fixture = createFixture()
    fixture.queueCoordinator({
      waitResult: { serverName: 'github', status: 'failed' },
    })
    await fixture.service.startOAuth(
      'profile-primary',
      'thread-primary',
      'github',
    )

    const result = await fixture.service.waitForOAuth(
      'profile-primary',
      'github',
    )
    expect(result).toBe('failed')
    expect(fixture.leases[0]?.releaseCount).toBe(1)
  })

  test('rejects missing, ambiguous, or already-authenticated status before OAuth start', async () => {
    const cases: Array<{
      statuses: readonly CodexMcpServerStatusSummary[]
      code: 'oauth_unavailable' | 'operation_failed'
    }> = [
      { statuses: [status('docs')], code: 'oauth_unavailable' },
      { statuses: [status('github', 'oAuth')], code: 'oauth_unavailable' },
      { statuses: [status('github', 'bearerToken')], code: 'oauth_unavailable' },
      {
        statuses: [status('github'), status('github')],
        code: 'operation_failed',
      },
    ]

    for (const [index, entry] of cases.entries()) {
      const fixture = createFixture()
      fixture.queueCoordinator({ statuses: entry.statuses })
      const outcome = await captureOutcome(fixture.service.startOAuth(
        `profile-gate${index}`,
        `thread-gate${index}`,
        'github',
      ))
      expectFixedFailure(outcome, entry.code)
      expect(fixture.coordinators[0]?.calls).toEqual([`list:thread-gate${index}`])
      expect(fixture.coordinators[0]?.disposeCount).toBe(1)
      expect(fixture.leases[0]?.releaseCount).toBe(1)
    }
  })

  test('reserves each profile/server pair and permits independent pairs', async () => {
    const fixture = createFixture()
    await fixture.service.startOAuth(
      'profile-primary',
      'thread-one',
      'github',
    )

    const duplicate = await captureOutcome(fixture.service.startOAuth(
      'profile-primary',
      'thread-two',
      'github',
    ))
    expectFixedFailure(duplicate, 'overloaded')
    expect(fixture.leases).toHaveLength(1)

    await fixture.service.startOAuth(
      'profile-secondary',
      'thread-three',
      'github',
    )
    await fixture.service.startOAuth(
      'profile-primary',
      'thread-four',
      'slack',
    )
    expect(fixture.leases).toHaveLength(3)

    fixture.service.cancelOAuth('profile-secondary', 'slack')
    expect(fixture.totalReleases).toBe(0)
    fixture.service.cancelOAuth('profile-primary', 'github')
    fixture.service.cancelOAuth('profile-secondary', 'github')
    fixture.service.cancelOAuth('profile-primary', 'slack')
    expect(fixture.totalReleases).toBe(3)
    expect(fixture.totalDisposals).toBe(3)
  })

  test('counts starting and pending flows against the hard limit of 32', async () => {
    const fixture = createFixture({ delayLease: true })
    const starts = Array.from({ length: 32 }, (_, index) => (
      fixture.service.startOAuth(
        `profile-limit${index}`,
        `thread-limit${index}`,
        'github',
      )
    ))
    const overflow = await captureOutcome(fixture.service.startOAuth(
      'profile-overflow',
      'thread-overflow',
      'github',
    ))
    expectFixedFailure(overflow, 'overloaded')
    await flushMicrotasks()
    expect(fixture.leases).toHaveLength(32)

    fixture.releaseLeaseGate()
    await Promise.all(starts)
    for (let index = 0; index < 32; index += 1) {
      fixture.service.cancelOAuth(`profile-limit${index}`, 'github')
    }
    expect(fixture.totalReleases).toBe(32)
    expect(fixture.leases.every(lease => lease.releaseCount === 1)).toBe(true)
  })

  test('strictly matches wait identity and allows only one active waiter', async () => {
    const wait = deferred<CodexMcpOAuthCompletion>()
    const fixture = createFixture()
    fixture.queueCoordinator({ waitPromise: wait.promise })
    await fixture.service.startOAuth(
      'profile-primary',
      'thread-primary',
      'github',
    )

    expectFixedFailure(
      await captureOutcome(fixture.service.waitForOAuth(
        'profile-secondary',
        'github',
      )),
      'no_pending_flow',
    )
    expectFixedFailure(
      await captureOutcome(fixture.service.waitForOAuth(
        'profile-primary',
        'slack',
      )),
      'no_pending_flow',
    )
    expect(fixture.totalReleases).toBe(0)

    const firstWait = fixture.service.waitForOAuth('profile-primary', 'github')
    await flushMicrotasks()
    expectFixedFailure(
      await captureOutcome(fixture.service.waitForOAuth(
        'profile-primary',
        'github',
      )),
      'overloaded',
    )
    expect(fixture.totalReleases).toBe(0)

    wait.resolve({ serverName: 'github', status: 'succeeded' })
    expect(await firstWait).toBe('succeeded')
    expect(fixture.totalReleases).toBe(1)
    expect(fixture.totalDisposals).toBe(1)
  })

  test('cancel is local, idempotent, and never fabricates a provider cancel', async () => {
    const fixture = createFixture()
    await fixture.service.startOAuth(
      'profile-primary',
      'thread-primary',
      'github',
    )

    fixture.service.cancelOAuth('profile-primary', 'github')
    fixture.service.cancelOAuth('profile-primary', 'github')
    expect(fixture.coordinators[0]?.calls).toEqual([
      'list:thread-primary',
      'start:github',
    ])
    expect(fixture.coordinators[0]?.disposeCount).toBe(1)
    expect(fixture.leases[0]?.releaseCount).toBe(1)
    expectFixedFailure(
      await captureOutcome(fixture.service.waitForOAuth(
        'profile-primary',
        'github',
      )),
      'no_pending_flow',
    )
  })

  test('maps canceled and timed-out waits to fixed errors and releases once', async () => {
    const canceledFixture = createFixture()
    canceledFixture.queueCoordinator({
      waitError: new CodexMcpCoordinatorError(
        'wait_canceled',
        'provider cancel payload secret',
      ),
    })
    await canceledFixture.service.startOAuth(
      'profile-canceled',
      'thread-canceled',
      'github',
    )
    const canceled = await captureOutcome(canceledFixture.service.waitForOAuth(
      'profile-canceled',
      'github',
      new AbortController().signal,
    ))
    expectFixedFailure(canceled, 'wait_canceled')
    expect(canceledFixture.leases[0]?.releaseCount).toBe(1)

    const timeoutFixture = createFixture()
    timeoutFixture.queueCoordinator({
      waitError: new CodexMcpCoordinatorError(
        'wait_timeout',
        'provider timeout payload secret',
      ),
    })
    await timeoutFixture.service.startOAuth(
      'profile-timeout',
      'thread-timeout',
      'github',
    )
    const timedOut = await captureOutcome(timeoutFixture.service.waitForOAuth(
      'profile-timeout',
      'github',
    ))
    expectFixedFailure(timedOut, 'wait_timeout')
    expect(timeoutFixture.leases[0]?.releaseCount).toBe(1)
    expect(JSON.stringify({ canceled, timedOut })).not.toContain('payload secret')
  })

  test('redacts start and wait failures, including malformed authorization URLs', async () => {
    const listFailure = createFixture()
    listFailure.queueCoordinator({
      listError: new Error('https://secret.example/list?token=list-secret'),
    })
    const failedList = await captureOutcome(listFailure.service.startOAuth(
      'profile-list',
      'thread-list',
      'github',
    ))
    expectFixedFailure(failedList, 'operation_failed')

    const startFailure = createFixture()
    startFailure.queueCoordinator({
      startError: new Error('https://secret.example/start?token=start-secret'),
    })
    const failedStart = await captureOutcome(startFailure.service.startOAuth(
      'profile-start',
      'thread-start',
      'github',
    ))
    expectFixedFailure(failedStart, 'operation_failed')

    const malformedStart = createFixture()
    malformedStart.queueCoordinator({
      startResult: {
        serverName: 'github',
        authorizationUrl: 'http://secret.example/oauth?token=url-secret',
      },
    })
    const failedUrl = await captureOutcome(malformedStart.service.startOAuth(
      'profile-url',
      'thread-url',
      'github',
    ))
    expectFixedFailure(failedUrl, 'operation_failed')

    const waitFailure = createFixture()
    waitFailure.queueCoordinator({
      waitError: new Error('provider wait token=wait-secret'),
    })
    await waitFailure.service.startOAuth(
      'profile-wait',
      'thread-wait',
      'github',
    )
    const failedWait = await captureOutcome(waitFailure.service.waitForOAuth(
      'profile-wait',
      'github',
    ))
    expectFixedFailure(failedWait, 'operation_failed')

    const rendered = JSON.stringify({
      failedList,
      failedStart,
      failedUrl,
      failedWait,
    })
    expect(rendered).not.toContain('secret.example')
    expect(rendered).not.toContain('list-secret')
    expect(rendered).not.toContain('start-secret')
    expect(rendered).not.toContain('url-secret')
    expect(rendered).not.toContain('wait-secret')
  })
})

describe('CodexRuntimeMcpService disposal', () => {
  test('cleans every pending flow exactly once and fails closed afterward', async () => {
    const fixture = createFixture()
    await fixture.service.startOAuth(
      'profile-primary',
      'thread-primary',
      'github',
    )
    await fixture.service.startOAuth(
      'profile-secondary',
      'thread-secondary',
      'slack',
    )

    fixture.service.dispose()
    fixture.service.dispose()
    expect(fixture.totalReleases).toBe(2)
    expect(fixture.totalDisposals).toBe(2)
    expect(fixture.leases.every(lease => lease.releaseCount === 1)).toBe(true)
    expect(fixture.coordinators.every(coordinator => coordinator.disposeCount === 1))
      .toBe(true)

    expectFixedFailure(
      await captureOutcome(fixture.service.listStatus(
        'profile-primary',
        'thread-after-dispose',
      )),
      'disposed',
    )
    fixture.service.cancelOAuth('profile-primary', 'github')
    expect(fixture.totalReleases).toBe(2)
  })

  test('releases a lease that resolves after dispose without creating a coordinator', async () => {
    const fixture = createFixture({ delayLease: true })
    const listing = captureOutcome(fixture.service.listStatus(
      'profile-primary',
      'thread-delayed',
    ))
    await flushMicrotasks()
    expect(fixture.leases).toHaveLength(1)
    expect(fixture.leases[0]?.releaseCount).toBe(0)

    fixture.service.dispose()
    fixture.releaseLeaseGate()
    const outcome = await listing
    expectFixedFailure(outcome, 'disposed')
    expect(fixture.leases[0]?.releaseCount).toBe(1)
    expect(fixture.coordinators).toHaveLength(0)
  })

  test('disposes an active OAuth wait and releases its lease exactly once', async () => {
    const wait = deferred<CodexMcpOAuthCompletion>()
    const fixture = createFixture()
    fixture.queueCoordinator({ waitPromise: wait.promise })
    await fixture.service.startOAuth(
      'profile-primary',
      'thread-primary',
      'github',
    )
    const waiting = captureOutcome(fixture.service.waitForOAuth(
      'profile-primary',
      'github',
    ))
    await flushMicrotasks()

    fixture.service.dispose()
    expect(fixture.leases[0]?.releaseCount).toBe(1)
    expect(fixture.coordinators[0]?.disposeCount).toBe(1)
    wait.reject(new Error('late-provider-secret'))
    expectFixedFailure(await waiting, 'disposed')
    expect(fixture.leases[0]?.releaseCount).toBe(1)
    expect(fixture.coordinators[0]?.disposeCount).toBe(1)
  })

  test('serializes safely without exposing profile store or supervisor state', () => {
    const fixture = createFixture()
    const rendered = JSON.stringify(fixture.service)
    expect(rendered).toBe('{"type":"codex-runtime-mcp-service"}')
    expect(rendered).not.toContain('fixture-secret')
  })
})

interface FakeCoordinatorOptions {
  statuses?: readonly CodexMcpServerStatusSummary[]
  listError?: unknown
  startError?: unknown
  startResult?: CodexMcpOAuthStart
  waitError?: unknown
  waitResult?: CodexMcpOAuthCompletion
  waitPromise?: Promise<CodexMcpOAuthCompletion>
}

class FakeCoordinator {
  readonly calls: string[] = []
  disposeCount = 0

  constructor(private readonly options: FakeCoordinatorOptions) {}

  async listStatus(threadId: string): Promise<readonly CodexMcpServerStatusSummary[]> {
    this.calls.push(`list:${threadId}`)
    if (this.options.listError) throw this.options.listError
    return this.options.statuses ?? [status('github'), status('slack')]
  }

  async startOAuth(serverName: string): Promise<CodexMcpOAuthStart> {
    this.calls.push(`start:${serverName}`)
    if (this.options.startError) throw this.options.startError
    return this.options.startResult ?? {
      serverName,
      authorizationUrl: `https://auth.example/${serverName}?state=opaque`,
    }
  }

  async waitForOAuth(
    serverName: string,
    _signal?: AbortSignal,
  ): Promise<CodexMcpOAuthCompletion> {
    this.calls.push(`wait:${serverName}`)
    if (this.options.waitError) throw this.options.waitError
    if (this.options.waitPromise) return this.options.waitPromise
    return this.options.waitResult ?? { serverName, status: 'succeeded' }
  }

  dispose(): void {
    this.disposeCount += 1
  }
}

class FakeLease {
  readonly codexHome: string
  readonly transport = {} as CodexAppServerProfileLease['transport']
  releaseCount = 0

  constructor(readonly profileId: string) {
    this.codexHome = `/private/codex/${profileId}`
  }

  acquireTurn(): Promise<never> {
    return Promise.reject(new Error('unused'))
  }

  withTurn(): Promise<never> {
    return Promise.reject(new Error('unused'))
  }

  release(): void {
    this.releaseCount += 1
  }
}

interface FixtureOptions {
  profileError?: unknown
  leaseError?: unknown
  factoryError?: unknown
  delayLease?: boolean
}

function createFixture(options: FixtureOptions = {}) {
  const leases: FakeLease[] = []
  const coordinators: FakeCoordinator[] = []
  const coordinatorQueue: FakeCoordinatorOptions[] = []
  const leaseGate = deferred<void>()
  const profileStore = {
    fixtureSecret: 'profile-store-fixture-secret',
    async getRuntimeProfile(profileId: string) {
      if (options.profileError) throw options.profileError
      return {
        id: profileId,
        codexHome: `/private/codex/${profileId}`,
      }
    },
  }
  const supervisor = {
    fixtureSecret: 'supervisor-fixture-secret',
    async getProfileLease(profile: { id: string; codexHome: string }) {
      if (options.leaseError) throw options.leaseError
      const lease = new FakeLease(profile.id)
      leases.push(lease)
      if (options.delayLease) await leaseGate.promise
      return lease as unknown as CodexAppServerProfileLease
    },
  }
  const serviceOptions: CodexRuntimeMcpServiceOptions = {
    profileStore,
    supervisor,
    createCoordinator: (_lease, _profileId) => {
      if (options.factoryError) throw options.factoryError
      const coordinator = new FakeCoordinator(coordinatorQueue.shift() ?? {})
      coordinators.push(coordinator)
      return coordinator
    },
  }
  const service = new CodexRuntimeMcpService(serviceOptions)
  activeServices.push(service)

  return {
    service,
    leases,
    coordinators,
    queueCoordinator(config: FakeCoordinatorOptions) {
      coordinatorQueue.push(config)
    },
    releaseLeaseGate() {
      leaseGate.resolve()
    },
    get totalReleases() {
      return leases.reduce((total, lease) => total + lease.releaseCount, 0)
    },
    get totalDisposals() {
      return coordinators.reduce(
        (total, coordinator) => total + coordinator.disposeCount,
        0,
      )
    },
  }
}

function status(
  name: string,
  authStatus: CodexMcpServerStatusSummary['authStatus'] = 'notLoggedIn',
  connected = false,
  toolNames: readonly string[] = ['read'],
): CodexMcpServerStatusSummary {
  return { name, connected, authStatus, toolNames }
}

async function captureOutcome<T>(promise: Promise<T>): Promise<
  | { status: 'resolved'; value: T }
  | { status: 'rejected'; error: unknown }
> {
  try {
    return { status: 'resolved', value: await promise }
  } catch (error) {
    return { status: 'rejected', error }
  }
}

function expectFixedFailure(
  outcome: Awaited<ReturnType<typeof captureOutcome>>,
  code: string,
): void {
  expect(outcome).toMatchObject({
    status: 'rejected',
    error: {
      name: 'CodexRuntimeMcpServiceError',
      code,
    },
  })
}

function deferred<T>(): {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: unknown): void
} {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}
