import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import {
  CODEX_APP_SERVER_ARGS,
  CODEX_APP_SERVER_IDLE_TIMEOUT_MS,
  CodexAppServerSupervisor,
  codexHomesReferToSameDirectory,
  type CodexAppServerClock,
  type CodexAppServerProcess,
  type CodexAppServerProcessExit,
  type CodexAppServerProfile,
  type CodexAppServerSpawnSpec,
  type CodexRedactingRotatingLogSink,
} from './app-server-supervisor'

describe('CodexAppServerSupervisor', () => {
  let fixture: SupervisorFixture | undefined

  afterEach(async () => {
    if (!fixture) return
    await fixture.supervisor.terminateAll()
    expect(fixture.clock.pendingTimerCount()).toBe(0)
    expect(fixture.processes.every((child) => child.stderr.listenerCount('data') === 0)).toBe(true)
    fixture = undefined
  })

  test('deduplicates concurrent startup and preserves the exact safe spawn boundary', async () => {
    fixture = createFixture({
      transportPlans: [{ blockInitialize: true }],
      environment: {
        PATH: '/usr/local/bin:/usr/bin',
        HOME: '/Users/tester',
        LANG: 'en_US.UTF-8',
        OPENAI_API_KEY: 'sk-secret',
        ANTHROPIC_AUTH_TOKEN: 'anthropic-secret',
        NODE_OPTIONS: '--require=/tmp/inject.js',
      },
    })
    const profile = createProfile('primary')

    const firstPromise = fixture.supervisor.getProfileLease(profile)
    const secondPromise = fixture.supervisor.getProfileLease(profile)
    await flushMicrotasks()

    expect(fixture.binaryResolutions).toEqual(['primary'])
    expect(fixture.spawnCalls).toHaveLength(1)
    expect(fixture.transports).toHaveLength(1)
    const spawn = fixture.spawnCalls[0]!
    expect(spawn.command).toBe('/opt/proma/codex')
    expect(spawn.args).toEqual(CODEX_APP_SERVER_ARGS)
    expect(spawn.args.slice(0, 7)).toEqual([
      'app-server',
      '--listen',
      'stdio://',
      '-c',
      'cli_auth_credentials_store="keyring"',
      '-c',
      'mcp_oauth_credentials_store="keyring"',
    ])
    expect(spawn.args[7]).toBe('--strict-config')
    expect(spawn).toMatchObject({
      cwd: profile.codexHome,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    expect(spawn.env).toEqual({
      CODEX_HOME: profile.codexHome,
      HOME: '/Users/tester',
      PATH: '/usr/local/bin:/usr/bin',
      LANG: 'en_US.UTF-8',
    })
    expect(spawn.args.join(' ')).not.toContain('secret')

    fixture.processes[0]!.stderr.write('token=sk-secret\n')
    await flushMicrotasks()
    expect(fixture.loggers[0]!.output).toBe('token=[REDACTED]\n')

    fixture.transports[0]!.resolveInitialize()
    const [first, second] = await Promise.all([firstPromise, secondPromise])

    expect(first.transport).not.toBe(second.transport)
    expect(fixture.transports).toHaveLength(1)
    expect(fixture.transports[0]!.trace).toEqual([
      'request:initialize',
      'notify:initialized',
    ])
    expect(fixture.transports[0]!.requestLog[0]).toMatchObject({
      method: 'initialize',
      params: {
        clientInfo: { name: 'proma', title: 'Proma', version: 'test' },
        capabilities: { experimentalApi: false, requestAttestation: false },
      },
    })

    first.release()
    second.release()
  })

  test('treats macOS lexical and canonical temp paths as the same CODEX_HOME', () => {
    const lexicalPath = mkdtempSync(path.join(tmpdir(), 'proma-codex-home-alias-'))
    try {
      expect(codexHomesReferToSameDirectory(lexicalPath, realpathSync(lexicalPath))).toBe(true)
      expect(codexHomesReferToSameDirectory(lexicalPath, `${lexicalPath}-other`)).toBe(false)
    } finally {
      rmSync(lexicalPath, { recursive: true, force: true })
    }
  })

  test('keeps one isolated process per profile and rejects CODEX_HOME reuse', async () => {
    fixture = createFixture()
    const [primary, work] = await Promise.all([
      fixture.supervisor.getProfileLease(createProfile('primary')),
      fixture.supervisor.getProfileLease(createProfile('work')),
    ])

    expect(fixture.spawnCalls).toHaveLength(2)
    expect(fixture.spawnCalls.map((call) => call.env.CODEX_HOME)).toEqual([
      '/tmp/proma-codex-primary',
      '/tmp/proma-codex-work',
    ])
    expect(fixture.transportProfiles.map((profile) => ({ ...profile }))).toEqual([
      { id: 'primary', codexHome: '/tmp/proma-codex-primary' },
      { id: 'work', codexHome: '/tmp/proma-codex-work' },
    ])
    expect(fixture.transportProfiles.every(Object.isFrozen)).toBe(true)
    expect(fixture.transportProfiles.every((profile) => (
      Object.keys(profile).sort().join(',') === 'codexHome,id'
    ))).toBe(true)
    await expect(fixture.supervisor.getProfileLease({
      id: 'duplicate-home',
      codexHome: primary.codexHome,
    })).rejects.toMatchObject({ code: 'profile_home_conflict' })
    await expect(fixture.supervisor.getProfileLease({
      id: 'primary',
      codexHome: '/tmp/a-different-home',
    })).rejects.toMatchObject({ code: 'profile_mismatch' })

    primary.release()
    work.release()
  })

  test('admits at most two active turns per profile and drains the third in FIFO order', async () => {
    fixture = createFixture()
    const lease = await fixture.supervisor.getProfileLease(createProfile('primary'))

    const first = await lease.acquireTurn()
    const second = await lease.acquireTurn()
    let thirdResolved = false
    const thirdPromise = lease.acquireTurn().then((turn) => {
      thirdResolved = true
      return turn
    })
    await flushMicrotasks()
    expect(thirdResolved).toBe(false)
    expect(fixture.spawnCalls).toHaveLength(1)

    first.release()
    const third = await thirdPromise
    expect(thirdResolved).toBe(true)

    second.release()
    third.release()
    lease.release()
  })

  test('requires a turn lease, permits one turn start, and revokes released transport views', async () => {
    fixture = createFixture()
    const profileLease = await fixture.supervisor.getProfileLease(createProfile('guarded'))
    const rawTransport = fixture.transports[0]!

    expect('dispose' in profileLease.transport).toBe(false)
    await expect(profileLease.transport.request('turn/start', {})).rejects.toMatchObject({
      code: 'turn_lease_required',
    })
    expect(rawTransport.requestLog.some((entry) => entry.method === 'turn/start')).toBe(false)

    const turnLease = await profileLease.acquireTurn()
    await turnLease.transport.request('turn/start', { threadId: 'thread-1' })
    await expect(turnLease.transport.request('turn/start', { threadId: 'thread-2' }))
      .rejects.toMatchObject({ code: 'turn_already_started' })
    expect(rawTransport.requestLog.filter((entry) => entry.method === 'turn/start')).toHaveLength(1)

    turnLease.release()
    await expect(turnLease.transport.request('thread/list', {})).rejects.toMatchObject({
      code: 'lease_released',
    })
    profileLease.release()
    await expect(profileLease.transport.request('account/read', {})).rejects.toMatchObject({
      code: 'lease_released',
    })

    await fixture.supervisor.dispose()
  })

  test('resets the ten-minute idle deadline on reacquire and then terminates gracefully', async () => {
    fixture = createFixture()
    const profile = createProfile('primary')
    const first = await fixture.supervisor.getProfileLease(profile)
    first.release()

    await fixture.clock.advance(CODEX_APP_SERVER_IDLE_TIMEOUT_MS / 2)
    const second = await fixture.supervisor.getProfileLease(profile)
    await fixture.clock.advance(CODEX_APP_SERVER_IDLE_TIMEOUT_MS / 2)
    expect(fixture.processes[0]!.terminateSignals).toEqual([])
    expect(fixture.spawnCalls).toHaveLength(1)

    second.release()
    await fixture.clock.advance(CODEX_APP_SERVER_IDLE_TIMEOUT_MS - 1)
    expect(fixture.processes[0]!.terminateSignals).toEqual([])
    await fixture.clock.advance(1)
    expect(fixture.processes[0]!.terminateSignals).toEqual(['SIGTERM'])
    expect(fixture.processes[0]!.killTreeSignals).toEqual([])
    expect(fixture.clock.pendingTimerCount()).toBe(0)
  })

  test('escalates a stubborn idle process to one bounded process-tree kill', async () => {
    fixture = createFixture({
      idleTimeoutMs: 100,
      gracefulTerminateMs: 50,
      forceKillTimeoutMs: 25,
      processPlans: [{ exitOnTerminate: false }],
    })
    const lease = await fixture.supervisor.getProfileLease(createProfile('primary'))
    lease.release()

    await fixture.clock.advance(100)
    expect(fixture.processes[0]!.terminateSignals).toEqual(['SIGTERM'])
    expect(fixture.processes[0]!.killTreeSignals).toEqual([])

    await fixture.clock.advance(49)
    expect(fixture.processes[0]!.killTreeSignals).toEqual([])
    await fixture.clock.advance(1)
    expect(fixture.processes[0]!.killTreeSignals).toEqual(['SIGKILL'])
    expect(fixture.processes[0]!.hasExited).toBe(true)
    expect(fixture.clock.pendingTimerCount()).toBe(0)
  })

  test('fails an active turn on crash without replay and restarts only on explicit demand', async () => {
    fixture = createFixture({ transportPlans: [{ blockTurns: true }] })
    const profile = createProfile('primary')
    const staleLease = await fixture.supervisor.getProfileLease(profile)
    let operationCalls = 0
    const turn = staleLease.withTurn(async (transport) => {
      operationCalls += 1
      return transport.request('turn/start', {})
    })
    await flushMicrotasks()
    expect(fixture.transports[0]!.trace).toContain('request:turn/start')

    fixture.processes[0]!.crash(17)
    await expect(turn).rejects.toThrow(/transport closed/)
    await flushMicrotasks()
    expect(operationCalls).toBe(1)
    expect(fixture.spawnCalls).toHaveLength(1)
    await fixture.clock.advance(CODEX_APP_SERVER_IDLE_TIMEOUT_MS * 2)
    expect(fixture.spawnCalls).toHaveLength(1)
    await expect(staleLease.acquireTurn()).rejects.toMatchObject({ code: 'stale_lease' })

    const freshLease = await fixture.supervisor.getProfileLease(profile)
    expect(fixture.spawnCalls).toHaveLength(2)
    expect(fixture.transports[1]!.trace).toEqual([
      'request:initialize',
      'notify:initialized',
    ])
    expect(fixture.transports[1]!.requestLog.some((request) => request.method === 'turn/start')).toBe(false)

    staleLease.release()
    freshLease.release()
  })

  test('opens the crash circuit after the bounded budget and closes it after the window', async () => {
    fixture = createFixture({ maxCrashes: 2, crashWindowMs: 100 })
    const profile = createProfile('primary')

    for (let index = 0; index < 2; index += 1) {
      const lease = await fixture.supervisor.getProfileLease(profile)
      fixture.processes[index]!.crash(index + 1)
      await flushMicrotasks()
      lease.release()
    }

    await expect(fixture.supervisor.getProfileLease(profile)).rejects.toMatchObject({
      code: 'crash_loop',
      retryAfterMs: 100,
    })
    expect(fixture.spawnCalls).toHaveLength(2)

    await fixture.clock.advance(100)
    const recovered = await fixture.supervisor.getProfileLease(profile)
    expect(fixture.spawnCalls).toHaveLength(3)
    recovered.release()
  })

  test('does not cache a failed handshake and cleans its process before explicit retry', async () => {
    fixture = createFixture({
      transportPlans: [{ initializeError: new Error('bad initialize') }],
    })
    const profile = createProfile('primary')

    await expect(fixture.supervisor.getProfileLease(profile)).rejects.toMatchObject({
      code: 'startup_failed',
    })
    expect(fixture.processes[0]!.terminateSignals).toEqual(['SIGTERM'])
    expect(fixture.loggers[0]!.closed).toBe(true)
    expect(fixture.processes[0]!.stderr.listenerCount('data')).toBe(0)

    const retried = await fixture.supervisor.getProfileLease(profile)
    expect(fixture.spawnCalls).toHaveLength(2)
    retried.release()
  })

  test('does not charge an intentional startup cancellation to the crash budget', async () => {
    fixture = createFixture({
      maxCrashes: 1,
      transportPlans: [{ blockInitialize: true }],
    })
    const profile = createProfile('primary')
    const starting = fixture.supervisor
      .getProfileLease(profile)
      .then<unknown>((lease) => lease, (error) => error)
    await flushMicrotasks()

    await fixture.supervisor.terminateProfile(profile.id)
    expect(await starting).toMatchObject({ code: 'startup_failed' })
    expect(fixture.processes[0]!.terminateSignals).toEqual(['SIGTERM'])

    const restarted = await fixture.supervisor.getProfileLease(profile)
    expect(fixture.spawnCalls).toHaveLength(2)
    restarted.release()
  })

  test('terminates running and starting profiles idempotently without orphan handles', async () => {
    fixture = createFixture({
      transportPlans: [{}, { blockInitialize: true }],
    })
    const running = await fixture.supervisor.getProfileLease(createProfile('primary'))
    const startingPromise = fixture.supervisor
      .getProfileLease(createProfile('work'))
      .then<unknown>((lease) => lease, (error) => error)
    await flushMicrotasks()
    expect(fixture.processes).toHaveLength(2)

    const firstDispose = fixture.supervisor.terminateAll()
    const secondDispose = fixture.supervisor.terminateAll()
    expect(secondDispose).toBe(firstDispose)
    const startingOutcome = await startingPromise
    await firstDispose

    expect(startingOutcome).toMatchObject({ code: 'startup_failed' })
    expect(fixture.processes.map((child) => child.terminateSignals)).toEqual([
      ['SIGTERM'],
      ['SIGTERM'],
    ])
    expect(fixture.transports.every((transport) => transport.closed)).toBe(true)
    expect(fixture.transports.every((transport) => transport.pendingRequestCount === 0)).toBe(true)
    expect(fixture.loggers.every((logger) => logger.closed)).toBe(true)
    expect(fixture.clock.pendingTimerCount()).toBe(0)
    expect(fixture.processes.every((child) => child.stderr.listenerCount('data') === 0)).toBe(true)
    await expect(
      fixture.supervisor.getProfileLease(createProfile('late')),
    ).rejects.toMatchObject({ code: 'disposed' })

    running.release()
  })
})

interface ProcessPlan {
  exitOnTerminate?: boolean
  exitOnKillTree?: boolean
}

interface TransportPlan {
  blockInitialize?: boolean
  blockTurns?: boolean
  initializeError?: Error
}

interface FixtureOptions {
  environment?: NodeJS.ProcessEnv
  processPlans?: ProcessPlan[]
  transportPlans?: TransportPlan[]
  idleTimeoutMs?: number
  gracefulTerminateMs?: number
  forceKillTimeoutMs?: number
  maxCrashes?: number
  crashWindowMs?: number
}

interface SupervisorFixture {
  supervisor: CodexAppServerSupervisor
  clock: FakeClock
  spawnCalls: CodexAppServerSpawnSpec[]
  binaryResolutions: string[]
  processes: FakeProcess[]
  transports: FakeTransport[]
  transportProfiles: Readonly<CodexAppServerProfile>[]
  loggers: FakeRedactingLogger[]
}

function createFixture(options: FixtureOptions = {}): SupervisorFixture {
  const clock = new FakeClock()
  const spawnCalls: CodexAppServerSpawnSpec[] = []
  const binaryResolutions: string[] = []
  const processes: FakeProcess[] = []
  const transports: FakeTransport[] = []
  const transportProfiles: Readonly<CodexAppServerProfile>[] = []
  const loggers: FakeRedactingLogger[] = []
  const processPlans = [...(options.processPlans ?? [])]
  const transportPlans = [...(options.transportPlans ?? [])]

  const supervisor = new CodexAppServerSupervisor({
    resolveBinary(profile) {
      binaryResolutions.push(profile.id)
      return '/opt/proma/codex'
    },
    createProcess(spec) {
      spawnCalls.push({ ...spec, args: [...spec.args], env: { ...spec.env } })
      const child = new FakeProcess(spec, processPlans.shift())
      processes.push(child)
      return child
    },
    createTransport(io) {
      transportProfiles.push(io.profile)
      const child = processes.find((candidate) => candidate.stdin === io.stdin)
      if (!child) throw new Error('Missing fake process for transport')
      const codexHome = child.spec.env.CODEX_HOME
      if (!codexHome) throw new Error('Missing fake CODEX_HOME')
      const transport = new FakeTransport(
        codexHome,
        transportPlans.shift(),
      )
      transports.push(transport)
      return transport
    },
    createStderrLogger() {
      const logger = new FakeRedactingLogger()
      loggers.push(logger)
      return logger
    },
    clientInfo: { name: 'proma', title: 'Proma', version: 'test' },
    environment: options.environment ?? {
      PATH: '/usr/bin',
      HOME: '/Users/tester',
    },
    clock,
    idleTimeoutMs: options.idleTimeoutMs,
    gracefulTerminateMs: options.gracefulTerminateMs,
    forceKillTimeoutMs: options.forceKillTimeoutMs,
    maxCrashes: options.maxCrashes,
    crashWindowMs: options.crashWindowMs,
  })

  return {
    supervisor,
    clock,
    spawnCalls,
    binaryResolutions,
    processes,
    transports,
    transportProfiles,
    loggers,
  }
}

class FakeProcess implements CodexAppServerProcess {
  readonly pid: number
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly exited: Promise<CodexAppServerProcessExit>
  readonly terminateSignals: Array<'SIGTERM'> = []
  readonly killTreeSignals: Array<'SIGKILL'> = []
  hasExited = false
  private readonly exitDeferred = createDeferred<CodexAppServerProcessExit>()
  private readonly exitOnTerminate: boolean
  private readonly exitOnKillTree: boolean

  constructor(
    readonly spec: Readonly<CodexAppServerSpawnSpec>,
    plan: ProcessPlan = {},
  ) {
    this.pid = 10_000 + nextProcessId++
    this.exited = this.exitDeferred.promise
    this.exitOnTerminate = plan.exitOnTerminate ?? true
    this.exitOnKillTree = plan.exitOnKillTree ?? true
  }

  terminate(signal: 'SIGTERM'): void {
    this.terminateSignals.push(signal)
    if (this.exitOnTerminate) this.finish({ code: 0, signal })
  }

  async killTree(signal: 'SIGKILL'): Promise<void> {
    this.killTreeSignals.push(signal)
    if (this.exitOnKillTree) this.finish({ code: null, signal })
  }

  crash(code: number): void {
    this.finish({ code, signal: null })
  }

  private finish(exit: CodexAppServerProcessExit): void {
    if (this.hasExited) return
    this.hasExited = true
    this.exitDeferred.resolve(exit)
    this.stdin.end()
    this.stdout.end()
    this.stderr.end()
  }
}

class FakeTransport {
  readonly trace: string[] = []
  readonly requestLog: RecordedRequest[] = []
  readonly notificationLog: RecordedNotification[] = []
  closed = false
  private readonly pendingRequests = new Set<Deferred<unknown>>()

  constructor(
    private readonly codexHome: string,
    private readonly plan: TransportPlan = {},
  ) {}

  get pendingRequestCount(): number {
    return this.pendingRequests.size
  }

  request<TResponse>(method: string, params?: unknown): Promise<TResponse> {
    this.trace.push(`request:${method}`)
    this.requestLog.push({ method, params })
    if (this.closed) return Promise.reject(new Error('transport closed'))

    if (method === 'initialize') {
      if (this.plan.initializeError) return Promise.reject(this.plan.initializeError)
      if (this.plan.blockInitialize) return this.createBlockedRequest<TResponse>()
      return Promise.resolve(this.initializeResponse() as TResponse)
    }
    if (method === 'turn/start' && this.plan.blockTurns) {
      return this.createBlockedRequest<TResponse>()
    }
    return Promise.resolve({} as TResponse)
  }

  async notify(method: string, params?: unknown): Promise<void> {
    if (this.closed) throw new Error('transport closed')
    this.trace.push(`notify:${method}`)
    this.notificationLog.push({ method, params })
  }

  subscribeNotifications(): () => void {
    return () => undefined
  }

  dispose(): void {
    if (this.closed) return
    this.closed = true
    for (const pending of this.pendingRequests) {
      pending.reject(new Error('transport closed'))
    }
    this.pendingRequests.clear()
  }

  resolveInitialize(): void {
    const pending = this.pendingRequests.values().next().value as Deferred<unknown> | undefined
    if (!pending) throw new Error('No blocked initialize request')
    pending.resolve(this.initializeResponse())
  }

  private createBlockedRequest<T>(): Promise<T> {
    const pending = createDeferred<unknown>()
    this.pendingRequests.add(pending)
    return pending.promise.finally(() => {
      this.pendingRequests.delete(pending)
    }) as Promise<T>
  }

  private initializeResponse(): object {
    return {
      userAgent: 'codex-test',
      codexHome: this.codexHome,
      platformFamily: 'unix',
      platformOs: 'macos',
    }
  }
}

interface RecordedRequest {
  method: string
  params?: unknown
}

interface RecordedNotification {
  method: string
  params?: unknown
}

class FakeRedactingLogger implements CodexRedactingRotatingLogSink {
  output = ''
  closed = false

  write(chunk: string): void {
    this.output += chunk.replaceAll('sk-secret', '[REDACTED]')
  }

  close(): void {
    this.closed = true
  }
}

class FakeClock implements CodexAppServerClock {
  private time = 0
  private nextHandle = 1
  private readonly timers = new Map<number, { at: number; callback: () => void }>()

  now(): number {
    return this.time
  }

  setTimeout(callback: () => void, delayMs: number): number {
    const handle = this.nextHandle++
    this.timers.set(handle, { at: this.time + delayMs, callback })
    return handle
  }

  clearTimeout(handle: unknown): void {
    this.timers.delete(handle as number)
  }

  pendingTimerCount(): number {
    return this.timers.size
  }

  async advance(durationMs: number): Promise<void> {
    const target = this.time + durationMs
    while (true) {
      await flushMicrotasks()
      const next = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((left, right) => left[1].at - right[1].at || left[0] - right[0])[0]
      if (!next) break

      const [handle, timer] = next
      this.time = timer.at
      this.timers.delete(handle)
      timer.callback()
    }
    this.time = target
    await flushMicrotasks()
  }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
  reject(error: Error): void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, resolve, reject }
}

function createProfile(id: string): CodexAppServerProfile {
  return { id, codexHome: `/tmp/proma-codex-${id}` }
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 12; index += 1) await Promise.resolve()
}

let nextProcessId = 1
