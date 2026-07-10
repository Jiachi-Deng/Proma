import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  HOST_AGENT_BROKER_METHODS,
  ModuleGrantService,
  type IssueModuleGrantInput,
  type IssuedModuleGrant,
} from './module-grant'
import type { HostAgentBrokerAddress } from './server'
import {
  HOST_AGENT_OPEN_DESIGN_MODULE_ID,
  HOST_APP_GRANT_COORDINATOR_LIMITS,
  HostAppGrantCoordinator,
  type HostAppGrantLaunchInput,
} from './host-app-grant-coordinator'

const ADDRESS = Object.freeze({
  host: '127.0.0.1',
  port: 41_231,
  baseUrl: 'http://127.0.0.1:41231',
} satisfies HostAgentBrokerAddress)

const tempDirs: string[] = []
const realGrantServices: ModuleGrantService[] = []
const coordinators: HostAppGrantCoordinator[] = []

afterEach(async () => {
  await Promise.allSettled(coordinators.splice(0).map(coordinator => coordinator.dispose()))
  await Promise.allSettled(realGrantServices.splice(0).map(service => service.dispose()))
  for (const tempDir of tempDirs.splice(0)) rmSync(tempDir, { force: true, recursive: true })
})

describe('HostAppGrantCoordinator launch grants', () => {
  test('issues a frozen OpenDesign env with a private token file but no bearer', async () => {
    const fixture = createRealFixture()
    const broker = new FakeBroker()
    const coordinator = trackCoordinator(new HostAppGrantCoordinator({
      grantService: fixture.grantService,
      broker,
      getBrokerAddress: () => ADDRESS,
    }))

    const result = await coordinator.issueForLaunch(launchInput('open-design-process-1', fixture.workspaceRoot))
    const token = readFileSync(result.env.PROMA_HOST_AGENT_TOKEN_FILE, 'utf8')
    const tokenStats = lstatSync(result.env.PROMA_HOST_AGENT_TOKEN_FILE)
    const view = fixture.grantService.authenticate(token)

    expect(Object.keys(result).sort()).toEqual(['env', 'grantId'])
    expect(Object.keys(result.env).sort()).toEqual([
      'PROMA_HOST_AGENT_BASE_URL',
      'PROMA_HOST_AGENT_TOKEN_FILE',
    ])
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.isFrozen(result.env)).toBe(true)
    expect(result.env.PROMA_HOST_AGENT_BASE_URL).toBe(ADDRESS.baseUrl)
    expect(path.isAbsolute(result.env.PROMA_HOST_AGENT_TOKEN_FILE)).toBe(true)
    expect(tokenStats.isFile()).toBe(true)
    expect(tokenStats.mode & 0o777).toBe(0o600)
    expect(token).toMatch(/^[a-f0-9]{64}$/)
    expect(JSON.stringify(result)).not.toContain(token)
    expect(JSON.stringify(result)).not.toContain('Authorization')
    expect(view).toEqual({
      grantId: result.grantId,
      moduleId: HOST_AGENT_OPEN_DESIGN_MODULE_ID,
      lifecycleId: 'open-design-process-1',
      allowedMethods: HOST_AGENT_BROKER_METHODS,
      workspaceRoots: [realpathSync(fixture.workspaceRoot)],
    })

    broker.revokeImpl = async () => {
      expect(fixture.grantService.authenticate(token)).toBeNull()
    }
    await coordinator.revokeLifecycle('open-design-process-1')
    expect(existsSync(result.env.PROMA_HOST_AGENT_TOKEN_FILE)).toBe(false)
    expect(broker.revokeCalls).toEqual([result.grantId])
  })

  test('allows only OpenDesign and an exact listening IPv4 loopback address', async () => {
    const grantService = new FakeGrantService()
    const broker = new FakeBroker()
    const unsupported = trackCoordinator(new HostAppGrantCoordinator({
      grantService,
      broker,
      getBrokerAddress: () => ADDRESS,
    }))
    const unsupportedInput = {
      ...launchInput('science-process', '/tmp/workspace'),
      moduleId: 'open-science',
    } as unknown as HostAppGrantLaunchInput
    await expect(unsupported.issueForLaunch(unsupportedInput)).rejects.toThrow(
      'Host App Agent access setup failed',
    )

    const invalidAddresses: HostAgentBrokerAddress[] = [
      { host: '127.0.0.1', port: 41_231, baseUrl: 'https://127.0.0.1:41231' },
      { host: '127.0.0.1', port: 41_231, baseUrl: 'http://localhost:41231' },
      { host: '127.0.0.1', port: 0, baseUrl: 'http://127.0.0.1:0' },
    ]
    for (const address of invalidAddresses) {
      const coordinator = trackCoordinator(new HostAppGrantCoordinator({
        grantService,
        broker,
        getBrokerAddress: () => address,
      }))
      await expect(coordinator.issueForLaunch(
        launchInput(`invalid-address-${address.port}-${address.baseUrl}`, '/tmp/workspace'),
      )).rejects.toThrow('Host App Agent access setup failed')
    }
    expect(grantService.issueCalls).toHaveLength(0)
  })

  test('serializes concurrent issue and enforces one bounded grant per lifecycle', async () => {
    const grantService = new FakeGrantService()
    const coordinator = trackCoordinator(new HostAppGrantCoordinator({
      grantService,
      broker: new FakeBroker(),
      getBrokerAddress: () => ADDRESS,
      maxActiveGrants: 1,
    }))

    const duplicateResults = await Promise.allSettled([
      coordinator.issueForLaunch(launchInput('same-process', '/tmp/workspace-a')),
      coordinator.issueForLaunch(launchInput('same-process', '/tmp/workspace-a')),
    ])
    expect(duplicateResults.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(duplicateResults.filter(result => result.status === 'rejected')).toHaveLength(1)
    expect(grantService.issueCalls).toHaveLength(1)

    await expect(coordinator.issueForLaunch(
      launchInput('second-process', '/tmp/workspace-b'),
    )).rejects.toThrow('Host App Agent access setup failed')
    expect(grantService.issueCalls).toHaveLength(1)

    await coordinator.revokeLifecycle('same-process')
    const replacement = await coordinator.issueForLaunch(
      launchInput('second-process', '/tmp/workspace-b'),
    )
    expect(replacement.env.PROMA_HOST_AGENT_BASE_URL).toBe(ADDRESS.baseUrl)
    expect(grantService.issueCalls).toHaveLength(2)
  })
})

describe('HostAppGrantCoordinator revocation', () => {
  test('invalidates the grant before broker drain without awaiting file cleanup', async () => {
    const events: string[] = []
    const cleanupGate = deferred<void>()
    const grantService = new FakeGrantService()
    const broker = new FakeBroker()
    grantService.revokeImpl = () => {
      events.push('grant-revoke')
      return cleanupGate.promise
    }
    broker.revokeImpl = async () => {
      events.push('broker-revoke')
    }
    const coordinator = trackCoordinator(new HostAppGrantCoordinator({
      grantService,
      broker,
      getBrokerAddress: () => ADDRESS,
    }))
    await coordinator.issueForLaunch(launchInput('ordered-process', '/tmp/workspace'))

    const revocation = coordinator.revokeLifecycle('ordered-process')
    await waitFor(() => events.length === 2)
    expect(events).toEqual(['grant-revoke', 'broker-revoke'])
    cleanupGate.resolve()
    await revocation
  })

  test('attempts both cleanup paths on synchronous and asynchronous partial failures', async () => {
    const secret = 'sensitive-token-profile-provider-id'
    const events: string[] = []
    const grantService = new FakeGrantService()
    const broker = new FakeBroker()
    const coordinator = trackCoordinator(new HostAppGrantCoordinator({
      grantService,
      broker,
      getBrokerAddress: () => ADDRESS,
    }))
    await coordinator.issueForLaunch(launchInput('partial-failure', '/tmp/workspace'))

    grantService.revokeImpl = () => {
      events.push('grant-revoke')
      throw new Error(secret)
    }
    broker.revokeImpl = async () => {
      events.push('broker-revoke')
      throw new Error(secret)
    }

    const error = await captureError(coordinator.revokeLifecycle('partial-failure'))
    expect(events).toEqual(['grant-revoke', 'broker-revoke'])
    expect(error.message).toBe('Host App Agent access revocation failed')
    expect(error.message).not.toContain(secret)
    expect(Object.hasOwn(error, 'cause')).toBe(false)

    await coordinator.revokeLifecycle('partial-failure')
    expect(events).toEqual(['grant-revoke', 'broker-revoke'])
  })

  test('cleans a partially issued malformed grant through both owners', async () => {
    const events: string[] = []
    const grantService = new FakeGrantService()
    const broker = new FakeBroker()
    grantService.issueImpl = async () => ({
      grantId: 'ab'.repeat(16),
      tokenFilePath: 'relative/private-token',
    })
    grantService.revokeImpl = async () => {
      events.push('grant-revoke')
    }
    broker.revokeImpl = async () => {
      events.push('broker-revoke')
    }
    const coordinator = trackCoordinator(new HostAppGrantCoordinator({
      grantService,
      broker,
      getBrokerAddress: () => ADDRESS,
    }))

    const error = await captureError(coordinator.issueForLaunch(
      launchInput('malformed-issue', '/tmp/workspace'),
    ))
    expect(error.message).toBe('Host App Agent access setup failed')
    expect(error.message).not.toContain('private-token')
    expect(events).toEqual(['grant-revoke', 'broker-revoke'])
  })
})

describe('HostAppGrantCoordinator disposal', () => {
  test('revokes an issue that completes during dispose and never publishes its env', async () => {
    const issueStarted = deferred<void>()
    const issueGate = deferred<IssuedModuleGrant>()
    const events: string[] = []
    const grantService = new FakeGrantService()
    const broker = new FakeBroker()
    grantService.issueImpl = async () => {
      issueStarted.resolve()
      return await issueGate.promise
    }
    grantService.revokeImpl = async () => {
      events.push('grant-revoke')
    }
    broker.revokeImpl = async () => {
      events.push('broker-revoke')
    }
    const coordinator = trackCoordinator(new HostAppGrantCoordinator({
      grantService,
      broker,
      getBrokerAddress: () => ADDRESS,
    }))

    const issuing = coordinator.issueForLaunch(launchInput('dispose-race', '/tmp/workspace'))
    await issueStarted.promise
    const firstDispose = coordinator.dispose()
    const secondDispose = coordinator.dispose()
    expect(secondDispose).toBe(firstDispose)
    issueGate.resolve({
      grantId: 'cd'.repeat(16),
      tokenFilePath: '/tmp/proma-host-agent/cd/token',
    })

    const issueError = await captureError(issuing)
    await firstDispose
    expect(issueError.message).toBe('Host App Agent access setup failed')
    expect(events).toEqual(['grant-revoke', 'broker-revoke'])
    await expect(coordinator.issueForLaunch(
      launchInput('after-dispose', '/tmp/workspace'),
    )).rejects.toThrow('Host App Agent access setup failed')
  })

  test('disposes every grant despite partial failures and remains idempotent', async () => {
    const events: string[] = []
    const grantService = new FakeGrantService()
    const broker = new FakeBroker()
    const coordinator = trackCoordinator(new HostAppGrantCoordinator({
      grantService,
      broker,
      getBrokerAddress: () => ADDRESS,
    }))
    const first = await coordinator.issueForLaunch(launchInput('process-a', '/tmp/workspace-a'))
    const second = await coordinator.issueForLaunch(launchInput('process-b', '/tmp/workspace-b'))
    grantService.revokeImpl = async grantId => {
      events.push(`grant:${grantId}`)
      if (grantId === first.grantId) throw new Error('credential-profile-secret')
    }
    broker.revokeImpl = async grantId => {
      events.push(`broker:${grantId}`)
      if (grantId === second.grantId) throw new Error('provider-session-secret')
    }

    const firstDispose = coordinator.dispose()
    const secondDispose = coordinator.dispose()
    expect(secondDispose).toBe(firstDispose)
    const error = await captureError(firstDispose)
    expect(error.message).toBe('Host App Agent access disposal failed')
    expect(error.message).not.toContain('credential')
    expect(error.message).not.toContain('provider')
    expect(events).toEqual([
      `grant:${first.grantId}`,
      `broker:${first.grantId}`,
      `grant:${second.grantId}`,
      `broker:${second.grantId}`,
    ])
    expect(grantService.revokeCalls).toEqual([first.grantId, second.grantId])
    expect(broker.revokeCalls).toEqual([first.grantId, second.grantId])
    expect(coordinator.dispose()).toBe(firstDispose)
  })
})

describe('HostAppGrantCoordinator limits', () => {
  test('publishes frozen coordinator limits within the ModuleGrantService bound', () => {
    expect(HOST_APP_GRANT_COORDINATOR_LIMITS).toEqual({
      defaultMaxActiveGrants: 16,
      maxActiveGrants: 64,
    })
    expect(Object.isFrozen(HOST_APP_GRANT_COORDINATOR_LIMITS)).toBe(true)
    expect(() => new HostAppGrantCoordinator({
      grantService: new FakeGrantService(),
      broker: new FakeBroker(),
      getBrokerAddress: () => ADDRESS,
      maxActiveGrants: 65,
    })).toThrow('Host App Agent access setup failed')
  })
})

class FakeGrantService {
  readonly issueCalls: IssueModuleGrantInput[] = []
  readonly revokeCalls: string[] = []
  issueImpl?: (input: IssueModuleGrantInput) => Promise<IssuedModuleGrant>
  revokeImpl?: (grantId: string) => Promise<void>
  private issuedCount = 0

  async issue(input: IssueModuleGrantInput): Promise<IssuedModuleGrant> {
    this.issueCalls.push({
      ...input,
      allowedMethods: [...input.allowedMethods],
      workspaceRoots: [...input.workspaceRoots],
    })
    if (this.issueImpl) return await this.issueImpl(input)
    this.issuedCount += 1
    const grantId = this.issuedCount.toString(16).padStart(32, '0')
    return Object.freeze({
      grantId,
      tokenFilePath: `/tmp/proma-host-agent/${grantId}/token`,
    })
  }

  revoke(grantId: string): Promise<void> {
    this.revokeCalls.push(grantId)
    if (this.revokeImpl) return this.revokeImpl(grantId)
    return Promise.resolve()
  }
}

class FakeBroker {
  readonly revokeCalls: string[] = []
  revokeImpl?: (grantId: string) => Promise<void>

  revokeGrant(grantId: string): Promise<void> {
    this.revokeCalls.push(grantId)
    if (this.revokeImpl) return this.revokeImpl(grantId)
    return Promise.resolve()
  }
}

function createRealFixture(): {
  baseDir: string
  workspaceRoot: string
  grantService: ModuleGrantService
} {
  const baseDir = mkdtempSync(path.join(tmpdir(), 'proma-host-app-grant-'))
  tempDirs.push(baseDir)
  const workspaceRoot = path.join(baseDir, 'workspace')
  mkdirSync(workspaceRoot, { mode: 0o700 })
  const grantService = new ModuleGrantService({ rootDir: path.join(baseDir, 'grants') })
  realGrantServices.push(grantService)
  return { baseDir, workspaceRoot, grantService }
}

function launchInput(lifecycleId: string, workspaceRoot: string): HostAppGrantLaunchInput {
  return {
    moduleId: HOST_AGENT_OPEN_DESIGN_MODULE_ID,
    lifecycleId,
    workspaceRoots: [workspaceRoot],
  }
}

function trackCoordinator(coordinator: HostAppGrantCoordinator): HostAppGrantCoordinator {
  coordinators.push(coordinator)
  return coordinator
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T extends void ? void | undefined : T) => void
} {
  let resolve!: (value: T extends void ? void | undefined : T) => void
  const promise = new Promise<T>(done => {
    resolve = done as typeof resolve
  })
  return { promise, resolve }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return
    await new Promise<void>(resolve => setTimeout(resolve, 1))
  }
  throw new Error('Timed out waiting for test condition')
}

async function captureError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (error) {
    if (error instanceof Error) return error
  }
  throw new Error('Expected operation to reject')
}
