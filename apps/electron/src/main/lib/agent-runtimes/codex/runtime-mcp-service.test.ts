import { afterEach, describe, expect, test } from 'bun:test'
import type { CodexAppServerProfileLease } from './app-server-supervisor'
import {
  CodexMcpCoordinatorError,
  type CodexMcpOAuthCompletion,
  type CodexMcpOAuthStart,
  type CodexMcpServerStatusSummary,
} from './codex-mcp-coordinator'
import type { CodexMcpServersConfig } from './codex-mcp-config'
import {
  CodexRuntimeMcpService,
  type CodexRuntimeMcpServiceOptions,
  type CodexRuntimeMcpThreadResumeContext,
} from './runtime-mcp-service'

const activeServices: CodexRuntimeMcpService[] = []
const EMPTY_MCP_SERVERS = Object.freeze(
  Object.create(null),
) as CodexMcpServersConfig
const DEFAULT_RESUME_CONTEXT = Object.freeze({
  cwd: '/workspace/project',
  mcpServers: EMPTY_MCP_SERVERS,
}) satisfies CodexRuntimeMcpThreadResumeContext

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
      DEFAULT_RESUME_CONTEXT,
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
    expect(fixture.timeline).toEqual([
      'resume:thread-status',
      'list:thread-status',
    ])
    expect(fixture.leases[0]?.transport.requestParams[0]).toEqual({
      threadId: 'thread-status',
      cwd: '/workspace/project',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
      config: { mcp_servers: EMPTY_MCP_SERVERS },
    })
    expect((fixture.leases[0]?.transport.requestParams[0] as {
      config: { mcp_servers: CodexMcpServersConfig }
    }).config.mcp_servers).toBe(EMPTY_MCP_SERVERS)
    expect(fixture.coordinators[0]?.calls).toEqual(['list:thread-status'])
    expect(fixture.coordinators[0]?.disposeCount).toBe(1)
    expect(fixture.leases[0]?.releaseCount).toBe(1)
  })

  test('releases every acquired resource on profile, lease, factory, and list failures', async () => {
    const profileFailure = createFixture({
      profileError: new Error('profile-provider-secret'),
    })
    const profileOutcome = await captureOutcome(
      profileFailure.service.listStatus(
        'profile-primary',
        'thread-one',
        DEFAULT_RESUME_CONTEXT,
      ),
    )
    expectFixedFailure(profileOutcome, 'operation_failed')
    expect(profileFailure.leases).toHaveLength(0)

    const leaseFailure = createFixture({
      leaseError: new Error('lease-provider-secret'),
    })
    const leaseOutcome = await captureOutcome(
      leaseFailure.service.listStatus(
        'profile-primary',
        'thread-two',
        DEFAULT_RESUME_CONTEXT,
      ),
    )
    expectFixedFailure(leaseOutcome, 'operation_failed')
    expect(leaseFailure.coordinators).toHaveLength(0)

    const factoryFailure = createFixture({
      factoryError: new Error('factory-provider-secret'),
    })
    const factoryOutcome = await captureOutcome(
      factoryFailure.service.listStatus(
        'profile-primary',
        'thread-three',
        DEFAULT_RESUME_CONTEXT,
      ),
    )
    expectFixedFailure(factoryOutcome, 'operation_failed')
    expect(factoryFailure.leases[0]?.releaseCount).toBe(1)

    const listFailure = createFixture()
    listFailure.queueCoordinator({
      listError: new Error('list-provider-secret'),
    })
    const listOutcome = await captureOutcome(
      listFailure.service.listStatus(
        'profile-primary',
        'thread-four',
        DEFAULT_RESUME_CONTEXT,
      ),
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

  test('resumes with the exact frozen MCP server snapshot without mutation', async () => {
    const fixture = createFixture()
    const context = resumeContextWithServer()

    await fixture.service.listStatus(
      'profile-primary',
      'thread-with-mcp',
      context,
    )

    const params = fixture.leases[0]?.transport.requestParams[0] as {
      config: { mcp_servers: CodexMcpServersConfig }
    }
    expect(params.config.mcp_servers).toBe(context.mcpServers)
    expect(params.config.mcp_servers).toEqual({
      github: {
        url: 'https://mcp.example.test',
        required: false,
        default_tools_approval_mode: 'prompt',
      },
    })
    expect(Object.isFrozen(context)).toBe(true)
    expect(Object.isFrozen(context.mcpServers)).toBe(true)
    expect(Object.isFrozen(context.mcpServers.github)).toBe(true)
  })

  test('redacts resume failures and rejects a mismatched resumed thread', async () => {
    const failedFixture = createFixture({
      resumeError: new Error(
        'cwd=/workspace/provider-secret config=token-secret response=server-secret',
      ),
    })
    const failed = await captureOutcome(failedFixture.service.listStatus(
      'profile-primary',
      'thread-resume-failure',
      DEFAULT_RESUME_CONTEXT,
    ))
    expectFixedFailure(failed, 'operation_failed')
    expect(failedFixture.coordinators[0]?.calls).toEqual([])
    expect(failedFixture.leases[0]?.releaseCount).toBe(1)
    expect(failedFixture.coordinators[0]?.disposeCount).toBe(1)

    const mismatchFixture = createFixture({
      resumeThreadId: 'thread-provider-secret',
    })
    const mismatch = await captureOutcome(mismatchFixture.service.listStatus(
      'profile-primary',
      'thread-expected',
      DEFAULT_RESUME_CONTEXT,
    ))
    expectFixedFailure(mismatch, 'operation_failed')
    expect(mismatchFixture.coordinators[0]?.calls).toEqual([])
    expect(mismatchFixture.leases[0]?.releaseCount).toBe(1)
    expect(mismatchFixture.coordinators[0]?.disposeCount).toBe(1)

    const rendered = JSON.stringify({ failed, mismatch })
    expect(rendered).not.toContain('provider-secret')
    expect(rendered).not.toContain('token-secret')
    expect(rendered).not.toContain('server-secret')
  })

  test('does not query status or start OAuth before resume completes', async () => {
    const statusResume = deferred<string>()
    const statusFixture = createFixture({ resumePromise: statusResume.promise })
    const listing = statusFixture.service.listStatus(
      'profile-status',
      'thread-status-gated',
      DEFAULT_RESUME_CONTEXT,
    )
    await statusFixture.waitForResumeStart()
    expect(statusFixture.timeline).toEqual(['resume:thread-status-gated'])
    expect(statusFixture.coordinators[0]?.calls).toEqual([])

    statusResume.resolve('thread-status-gated')
    await listing
    expect(statusFixture.timeline).toEqual([
      'resume:thread-status-gated',
      'list:thread-status-gated',
    ])

    const oauthResume = deferred<string>()
    const oauthFixture = createFixture({ resumePromise: oauthResume.promise })
    const starting = oauthFixture.service.startOAuth(
      'profile-oauth',
      'thread-oauth-gated',
      DEFAULT_RESUME_CONTEXT,
      'github',
    )
    await oauthFixture.waitForResumeStart()
    expect(oauthFixture.timeline).toEqual(['resume:thread-oauth-gated'])
    expect(oauthFixture.coordinators[0]?.calls).toEqual([])

    oauthResume.resolve('thread-oauth-gated')
    await starting
    expect(oauthFixture.timeline).toEqual([
      'resume:thread-oauth-gated',
      'list:thread-oauth-gated',
      'start:github',
    ])
    oauthFixture.service.cancelOAuth('profile-oauth', 'github')
    expect(oauthFixture.leases[0]?.releaseCount).toBe(1)
  })

  test('fails with fixed argument errors before acquiring a lease', async () => {
    const fixture = createFixture()
    const outcomes = await Promise.all([
      captureOutcome(fixture.service.listStatus(
        'primary',
        'thread-valid',
        DEFAULT_RESUME_CONTEXT,
      )),
      captureOutcome(fixture.service.listStatus(
        'profile-primary',
        'thread/invalid',
        DEFAULT_RESUME_CONTEXT,
      )),
      captureOutcome(fixture.service.startOAuth(
        'profile-primary',
        'thread-valid',
        DEFAULT_RESUME_CONTEXT,
        'constructor',
      )),
    ])
    for (const outcome of outcomes) expectFixedFailure(outcome, 'invalid_argument')
    expect(fixture.leases).toHaveLength(0)
  })

  test('requires an exact frozen canonical resume context before acquiring a lease', async () => {
    const fixture = createFixture()
    const frozenEntry = Object.freeze({
      url: 'https://mcp.example.test',
      required: false,
      default_tools_approval_mode: 'prompt',
    })
    const mutableServers = { github: frozenEntry }
    const invalidContexts: unknown[] = [
      undefined,
      { cwd: '/workspace/project', mcpServers: EMPTY_MCP_SERVERS },
      Object.freeze({ cwd: '/workspace/project' }),
      Object.freeze({
        cwd: '/workspace/project',
        mcpServers: EMPTY_MCP_SERVERS,
        extra: true,
      }),
      Object.freeze({ cwd: 'workspace/project', mcpServers: EMPTY_MCP_SERVERS }),
      Object.freeze({ cwd: '/workspace/../project', mcpServers: EMPTY_MCP_SERVERS }),
      Object.freeze({ cwd: '/workspace/project/', mcpServers: EMPTY_MCP_SERVERS }),
      Object.freeze({ cwd: '/', mcpServers: EMPTY_MCP_SERVERS }),
      Object.freeze({ cwd: '/workspace/project\nsecret', mcpServers: EMPTY_MCP_SERVERS }),
      Object.freeze({ cwd: '/workspace/project', mcpServers: mutableServers }),
      Object.freeze({
        cwd: '/workspace/project',
        mcpServers: Object.freeze({ github: { ...frozenEntry } }),
      }),
    ]

    for (const context of invalidContexts) {
      const outcome = await captureOutcome(fixture.service.listStatus(
        'profile-primary',
        'thread-context',
        context as CodexRuntimeMcpThreadResumeContext,
      ))
      expectFixedFailure(outcome, 'invalid_argument')
    }
    expect(fixture.leases).toHaveLength(0)
  })
})

describe('CodexRuntimeMcpService OAuth lifecycle', () => {
  test('gates start on status, holds one lease, and returns only terminal status', async () => {
    const fixture = createFixture()
    const started = await fixture.service.startOAuth(
      'profile-primary',
      'thread-primary',
      DEFAULT_RESUME_CONTEXT,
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
    expect(fixture.timeline).toEqual([
      'resume:thread-primary',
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
      DEFAULT_RESUME_CONTEXT,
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
        DEFAULT_RESUME_CONTEXT,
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
      DEFAULT_RESUME_CONTEXT,
      'github',
    )

    const duplicate = await captureOutcome(fixture.service.startOAuth(
      'profile-primary',
      'thread-two',
      DEFAULT_RESUME_CONTEXT,
      'github',
    ))
    expectFixedFailure(duplicate, 'overloaded')
    expect(fixture.leases).toHaveLength(1)

    await fixture.service.startOAuth(
      'profile-secondary',
      'thread-three',
      DEFAULT_RESUME_CONTEXT,
      'github',
    )
    await fixture.service.startOAuth(
      'profile-primary',
      'thread-four',
      DEFAULT_RESUME_CONTEXT,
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
        DEFAULT_RESUME_CONTEXT,
        'github',
      )
    ))
    const overflow = await captureOutcome(fixture.service.startOAuth(
      'profile-overflow',
      'thread-overflow',
      DEFAULT_RESUME_CONTEXT,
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
      DEFAULT_RESUME_CONTEXT,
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
      DEFAULT_RESUME_CONTEXT,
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
      DEFAULT_RESUME_CONTEXT,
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
      DEFAULT_RESUME_CONTEXT,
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
      DEFAULT_RESUME_CONTEXT,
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
      DEFAULT_RESUME_CONTEXT,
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
      DEFAULT_RESUME_CONTEXT,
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
      DEFAULT_RESUME_CONTEXT,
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
      DEFAULT_RESUME_CONTEXT,
      'github',
    )
    await fixture.service.startOAuth(
      'profile-secondary',
      'thread-secondary',
      DEFAULT_RESUME_CONTEXT,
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
        DEFAULT_RESUME_CONTEXT,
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
      DEFAULT_RESUME_CONTEXT,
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

  test('wins a dispose race during resume and releases each resource exactly once', async () => {
    const resume = deferred<string>()
    const fixture = createFixture({ resumePromise: resume.promise })
    const listing = captureOutcome(fixture.service.listStatus(
      'profile-primary',
      'thread-resume-dispose',
      DEFAULT_RESUME_CONTEXT,
    ))
    await fixture.waitForResumeStart()
    expect(fixture.coordinators[0]?.calls).toEqual([])
    expect(fixture.leases[0]?.releaseCount).toBe(0)

    fixture.service.dispose()
    fixture.service.dispose()
    expect(fixture.leases[0]?.releaseCount).toBe(1)
    expect(fixture.coordinators[0]?.disposeCount).toBe(1)

    resume.resolve('thread-resume-dispose')
    expectFixedFailure(await listing, 'disposed')
    expect(fixture.coordinators[0]?.calls).toEqual([])
    expect(fixture.leases[0]?.releaseCount).toBe(1)
    expect(fixture.coordinators[0]?.disposeCount).toBe(1)
  })

  test('disposes an active OAuth wait and releases its lease exactly once', async () => {
    const wait = deferred<CodexMcpOAuthCompletion>()
    const fixture = createFixture()
    fixture.queueCoordinator({ waitPromise: wait.promise })
    await fixture.service.startOAuth(
      'profile-primary',
      'thread-primary',
      DEFAULT_RESUME_CONTEXT,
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

  constructor(
    private readonly options: FakeCoordinatorOptions,
    private readonly timeline: string[],
  ) {}

  async listStatus(threadId: string): Promise<readonly CodexMcpServerStatusSummary[]> {
    this.calls.push(`list:${threadId}`)
    this.timeline.push(`list:${threadId}`)
    if (this.options.listError) throw this.options.listError
    return this.options.statuses ?? [status('github'), status('slack')]
  }

  async startOAuth(serverName: string): Promise<CodexMcpOAuthStart> {
    this.calls.push(`start:${serverName}`)
    this.timeline.push(`start:${serverName}`)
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
    this.timeline.push(`wait:${serverName}`)
    if (this.options.waitError) throw this.options.waitError
    if (this.options.waitPromise) return this.options.waitPromise
    return this.options.waitResult ?? { serverName, status: 'succeeded' }
  }

  dispose(): void {
    this.disposeCount += 1
  }
}

class FakeTransport {
  readonly requestMethods: string[] = []
  readonly requestParams: unknown[] = []

  constructor(
    private readonly options: FixtureOptions,
    private readonly timeline: string[],
    private readonly resumeStarted: ReturnType<typeof deferred<void>>,
  ) {}

  async request<TResult>(method: string, params?: unknown): Promise<TResult> {
    this.requestMethods.push(method)
    this.requestParams.push(params)
    const threadId = readThreadId(params)
    this.timeline.push(`resume:${threadId}`)
    this.resumeStarted.resolve(undefined)
    if (method !== 'thread/resume') throw new Error('unexpected transport method')
    if (this.options.resumeError) throw this.options.resumeError
    const responseThreadId = this.options.resumePromise
      ? await this.options.resumePromise
      : this.options.resumeThreadId ?? threadId
    return { thread: { id: responseThreadId } } as TResult
  }
}

class FakeLease {
  readonly codexHome: string
  readonly transport: FakeTransport
  releaseCount = 0

  constructor(
    readonly profileId: string,
    options: FixtureOptions,
    timeline: string[],
    resumeStarted: ReturnType<typeof deferred<void>>,
  ) {
    this.codexHome = `/private/codex/${profileId}`
    this.transport = new FakeTransport(options, timeline, resumeStarted)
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
  resumeError?: unknown
  resumeThreadId?: string
  resumePromise?: Promise<string>
}

function createFixture(options: FixtureOptions = {}) {
  const leases: FakeLease[] = []
  const coordinators: FakeCoordinator[] = []
  const coordinatorQueue: FakeCoordinatorOptions[] = []
  const timeline: string[] = []
  const leaseGate = deferred<void>()
  const resumeStarted = deferred<void>()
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
      const lease = new FakeLease(profile.id, options, timeline, resumeStarted)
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
      const coordinator = new FakeCoordinator(
        coordinatorQueue.shift() ?? {},
        timeline,
      )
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
    timeline,
    queueCoordinator(config: FakeCoordinatorOptions) {
      coordinatorQueue.push(config)
    },
    releaseLeaseGate() {
      leaseGate.resolve()
    },
    waitForResumeStart() {
      return resumeStarted.promise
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

function resumeContextWithServer(): CodexRuntimeMcpThreadResumeContext {
  const servers = Object.create(null) as Record<string, unknown>
  servers.github = Object.freeze({
    url: 'https://mcp.example.test',
    required: false,
    default_tools_approval_mode: 'prompt',
  })
  return Object.freeze({
    cwd: '/workspace/with-mcp',
    mcpServers: Object.freeze(servers) as CodexMcpServersConfig,
  })
}

function readThreadId(params: unknown): string {
  if (typeof params !== 'object' || params === null || Array.isArray(params)) {
    return '<invalid>'
  }
  const threadId = (params as { threadId?: unknown }).threadId
  return typeof threadId === 'string' ? threadId : '<invalid>'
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
