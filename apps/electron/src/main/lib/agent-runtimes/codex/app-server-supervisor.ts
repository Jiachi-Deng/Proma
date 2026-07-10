import path from 'node:path'
import { realpathSync } from 'node:fs'
import type { Readable, Writable } from 'node:stream'
import type { AppServerTransport } from './app-server-transport'
import type { ClientInfo } from './protocol/0.139.0/ClientInfo'
import type { InitializeResponse } from './protocol/0.139.0/InitializeResponse'

export const CODEX_APP_SERVER_IDLE_TIMEOUT_MS = 10 * 60 * 1_000
export const CODEX_APP_SERVER_MAX_ACTIVE_TURNS = 2

export const CODEX_APP_SERVER_ARGS = Object.freeze([
  'app-server',
  '--listen',
  'stdio://',
  '-c',
  'cli_auth_credentials_store="keyring"',
  '-c',
  'mcp_oauth_credentials_store="keyring"',
  '--strict-config',
  '-c',
  'analytics.enabled=false',
  '-c',
  'otel.exporter="none"',
  '-c',
  'check_for_update_on_startup=false',
  '-c',
  'shell_environment_policy.inherit="core"',
] as const)

const DEFAULT_GRACEFUL_TERMINATE_MS = 5_000
const DEFAULT_FORCE_KILL_TIMEOUT_MS = 3_000
const DEFAULT_MAX_CRASHES = 3
const DEFAULT_CRASH_WINDOW_MS = 60_000
const PROFILE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/

const ENV_ALLOWLIST = Object.freeze([
  'HOME',
  'PATH',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'SystemRoot',
  'SYSTEMROOT',
  'WINDIR',
  'ComSpec',
  'COMSPEC',
  'PATHEXT',
  'USERPROFILE',
] as const)

export interface CodexAppServerProfile {
  id: string
  codexHome: string
}

export interface CodexAppServerSpawnSpec {
  command: string
  args: readonly string[]
  cwd: string
  env: Readonly<Record<string, string>>
  shell: false
  stdio: readonly ['pipe', 'pipe', 'pipe']
}

export interface CodexAppServerProcessExit {
  code: number | null
  signal: NodeJS.Signals | null
}

export interface CodexAppServerProcess {
  readonly pid: number | undefined
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  readonly exited: Promise<CodexAppServerProcessExit>
  terminate(signal: 'SIGTERM'): void
  killTree(signal: 'SIGKILL'): void | Promise<void>
}

export type CodexAppServerBinaryResolver = (
  profile: Readonly<CodexAppServerProfile>,
) => string | Promise<string>

export type CodexAppServerProcessFactory = (
  spec: Readonly<CodexAppServerSpawnSpec>,
) => CodexAppServerProcess | Promise<CodexAppServerProcess>

export type CodexAppServerClientTransport = Pick<
  AppServerTransport,
  'request' | 'notify' | 'subscribeNotifications'
>

export type CodexAppServerTransport = CodexAppServerClientTransport & Pick<
  AppServerTransport,
  'dispose'
>

export interface CodexAppServerTransportContext {
  readonly profile: Readonly<CodexAppServerProfile>
  process: CodexAppServerProcess
  stdin: Writable
  stdout: Readable
}

export type CodexAppServerTransportFactory = (
  context: Readonly<CodexAppServerTransportContext>,
) => CodexAppServerTransport

export interface CodexRedactingRotatingLogSink {
  write(chunk: string): void | Promise<void>
  close(): void | Promise<void>
}

export type CodexRedactingRotatingLoggerFactory = (
  profile: Readonly<CodexAppServerProfile>,
) => CodexRedactingRotatingLogSink | Promise<CodexRedactingRotatingLogSink>

export interface CodexAppServerClock {
  now(): number
  setTimeout(callback: () => void, delayMs: number): unknown
  clearTimeout(handle: unknown): void
}

export interface CodexAppServerSupervisorOptions {
  resolveBinary: CodexAppServerBinaryResolver
  createProcess: CodexAppServerProcessFactory
  createTransport: CodexAppServerTransportFactory
  createStderrLogger: CodexRedactingRotatingLoggerFactory
  clientInfo: Readonly<ClientInfo>
  environment?: Readonly<NodeJS.ProcessEnv>
  clock?: CodexAppServerClock
  idleTimeoutMs?: number
  gracefulTerminateMs?: number
  forceKillTimeoutMs?: number
  maxCrashes?: number
  crashWindowMs?: number
}

export interface CodexAppServerTurnLease {
  readonly transport: CodexAppServerClientTransport
  release(): void
}

export interface CodexAppServerProfileLease {
  readonly profileId: string
  readonly codexHome: string
  readonly transport: CodexAppServerClientTransport
  acquireTurn(): Promise<CodexAppServerTurnLease>
  withTurn<T>(operation: (transport: CodexAppServerClientTransport) => Promise<T>): Promise<T>
  release(): void
}

export type CodexAppServerSupervisorErrorCode =
  | 'disposed'
  | 'invalid_profile'
  | 'profile_home_conflict'
  | 'profile_mismatch'
  | 'stale_lease'
  | 'lease_released'
  | 'turn_lease_required'
  | 'turn_already_started'
  | 'crash_loop'
  | 'startup_failed'

export class CodexAppServerSupervisorError extends Error {
  constructor(
    readonly code: CodexAppServerSupervisorErrorCode,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message)
    this.name = 'CodexAppServerSupervisorError'
  }
}

type GenerationStatus = 'starting' | 'running' | 'stopping' | 'stopped' | 'crashed'

interface ProfileRecord {
  readonly id: string
  readonly codexHome: string
  generationNumber: number
  crashTimestamps: number[]
  current?: ServerGeneration
  startPromise?: Promise<ServerGeneration>
}

interface ServerGeneration {
  readonly number: number
  readonly profile: ProfileRecord
  readonly process: CodexAppServerProcess
  readonly logger: CodexRedactingRotatingLogSink
  transport?: CodexAppServerTransport
  status: GenerationStatus
  leaseCount: number
  activeTurns: number
  turnWaiters: TurnWaiter[]
  idleTimer?: unknown
  stderrListener?: (chunk: unknown) => void
  stderrWrites: Promise<void>
  crashRecorded: boolean
  transportClosePromise?: Promise<void>
  cleanupPromise?: Promise<void>
  terminatePromise?: Promise<void>
}

interface ProfileLeaseState {
  readonly generation: ServerGeneration
  closeTransportView?: () => void
  released: boolean
}

interface TurnWaiter {
  readonly owner: ProfileLeaseState
  readonly resolve: (lease: CodexAppServerTurnLease) => void
  readonly reject: (error: Error) => void
}

const DEFAULT_CLOCK: CodexAppServerClock = {
  now: Date.now,
  setTimeout(callback, delayMs) {
    const handle = setTimeout(callback, delayMs)
    handle.unref?.()
    return handle
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

/** Owns one deterministic Codex app-server process generation per profile. */
export class CodexAppServerSupervisor {
  private readonly profiles = new Map<string, ProfileRecord>()
  private readonly homeOwners = new Map<string, string>()
  private readonly clock: CodexAppServerClock
  private readonly environment: Readonly<NodeJS.ProcessEnv>
  private readonly idleTimeoutMs: number
  private readonly gracefulTerminateMs: number
  private readonly forceKillTimeoutMs: number
  private readonly maxCrashes: number
  private readonly crashWindowMs: number
  private readonly timerHandles = new Set<unknown>()
  private disposed = false
  private disposePromise?: Promise<void>

  constructor(private readonly options: CodexAppServerSupervisorOptions) {
    this.clock = options.clock ?? DEFAULT_CLOCK
    this.environment = options.environment ?? process.env
    this.idleTimeoutMs = positiveDuration(
      options.idleTimeoutMs,
      CODEX_APP_SERVER_IDLE_TIMEOUT_MS,
      'idleTimeoutMs',
    )
    this.gracefulTerminateMs = positiveDuration(
      options.gracefulTerminateMs,
      DEFAULT_GRACEFUL_TERMINATE_MS,
      'gracefulTerminateMs',
    )
    this.forceKillTimeoutMs = positiveDuration(
      options.forceKillTimeoutMs,
      DEFAULT_FORCE_KILL_TIMEOUT_MS,
      'forceKillTimeoutMs',
    )
    this.maxCrashes = positiveInteger(options.maxCrashes, DEFAULT_MAX_CRASHES, 'maxCrashes')
    this.crashWindowMs = positiveDuration(
      options.crashWindowMs,
      DEFAULT_CRASH_WINDOW_MS,
      'crashWindowMs',
    )
  }

  async getProfileLease(profile: CodexAppServerProfile): Promise<CodexAppServerProfileLease> {
    this.assertNotDisposed()
    const record = this.getOrCreateProfile(profile)
    const generation = await this.ensureRunning(record)
    this.assertNotDisposed()
    if (generation.status !== 'running' || record.current !== generation) {
      throw staleLeaseError(record.id)
    }

    this.clearIdleTimer(generation)
    generation.leaseCount += 1
    return this.createProfileLease(generation)
  }

  async terminateProfile(profileId: string): Promise<void> {
    const record = this.profiles.get(profileId)
    if (!record?.current) return
    await this.terminateGeneration(record.current)
  }

  terminateAll(): Promise<void> {
    if (this.disposePromise) return this.disposePromise

    this.disposed = true
    this.disposePromise = this.performTerminateAll()
    return this.disposePromise
  }

  dispose(): Promise<void> {
    return this.terminateAll()
  }

  private async performTerminateAll(): Promise<void> {
    const terminating = new Set<Promise<void>>()

    while (true) {
      for (const record of this.profiles.values()) {
        if (record.current) terminating.add(this.terminateGeneration(record.current))
      }

      const starts = [...this.profiles.values()]
        .map((record) => record.startPromise)
        .filter((start): start is Promise<ServerGeneration> => start !== undefined)
      if (starts.length === 0) break
      await Promise.allSettled(starts)
    }

    await Promise.allSettled(terminating)
    for (const handle of [...this.timerHandles]) this.clearTimer(handle)
    this.profiles.clear()
    this.homeOwners.clear()
  }

  private getOrCreateProfile(profile: CodexAppServerProfile): ProfileRecord {
    if (!PROFILE_ID_PATTERN.test(profile.id)) {
      throw new CodexAppServerSupervisorError(
        'invalid_profile',
        `Invalid Codex profile id: ${profile.id}`,
      )
    }
    if (!path.isAbsolute(profile.codexHome)) {
      throw new CodexAppServerSupervisorError(
        'invalid_profile',
        `Codex profile ${profile.id} requires an absolute CODEX_HOME`,
      )
    }

    const codexHome = path.normalize(profile.codexHome)
    const existing = this.profiles.get(profile.id)
    if (existing) {
      if (existing.codexHome !== codexHome) {
        throw new CodexAppServerSupervisorError(
          'profile_mismatch',
          `Codex profile ${profile.id} is already bound to a different CODEX_HOME`,
        )
      }
      return existing
    }

    const owner = this.homeOwners.get(codexHome)
    if (owner && owner !== profile.id) {
      throw new CodexAppServerSupervisorError(
        'profile_home_conflict',
        `CODEX_HOME is already isolated for Codex profile ${owner}`,
      )
    }

    const record: ProfileRecord = {
      id: profile.id,
      codexHome,
      generationNumber: 0,
      crashTimestamps: [],
    }
    this.homeOwners.set(codexHome, profile.id)
    this.profiles.set(profile.id, record)
    return record
  }

  private async ensureRunning(record: ProfileRecord): Promise<ServerGeneration> {
    if (record.startPromise) return record.startPromise
    if (record.current?.status === 'running') return record.current
    if (record.current?.status === 'stopping') {
      await record.current.terminatePromise
      this.assertNotDisposed()
      return this.ensureRunning(record)
    }

    this.assertRestartAllowed(record)
    const startPromise = this.startGeneration(record)
    record.startPromise = startPromise
    try {
      return await startPromise
    } finally {
      if (record.startPromise === startPromise) record.startPromise = undefined
    }
  }

  private async startGeneration(record: ProfileRecord): Promise<ServerGeneration> {
    const profile = Object.freeze({ id: record.id, codexHome: record.codexHome })
    const binary = await this.options.resolveBinary(profile)
    this.assertNotDisposed()
    if (typeof binary !== 'string' || binary.trim() === '') {
      throw new CodexAppServerSupervisorError(
        'startup_failed',
        `Codex binary resolver returned no binary for profile ${record.id}`,
      )
    }

    const logger = await this.options.createStderrLogger(profile)
    let child: CodexAppServerProcess | undefined
    let generation: ServerGeneration | undefined

    try {
      this.assertNotDisposed()
      child = await this.options.createProcess(Object.freeze({
        command: binary,
        args: CODEX_APP_SERVER_ARGS,
        cwd: record.codexHome,
        env: createMinimalEnvironment(this.environment, record.codexHome),
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'] as const,
      }))

      generation = {
        number: ++record.generationNumber,
        profile: record,
        process: child,
        logger,
        status: 'starting',
        leaseCount: 0,
        activeTurns: 0,
        turnWaiters: [],
        stderrWrites: Promise.resolve(),
        crashRecorded: false,
      }
      record.current = generation
      this.attachStderr(generation)
      void child.exited.then(
        (exit) => this.handleProcessExit(generation!, exit),
        (error) => this.handleProcessExit(generation!, {
          code: null,
          signal: null,
        }, error),
      ).catch(() => undefined)

      this.assertNotDisposed()
      generation.transport = this.options.createTransport(Object.freeze({
        profile,
        process: child,
        stdin: child.stdin,
        stdout: child.stdout,
      }))
      await this.handshake(generation)

      if (this.disposed || generation.status !== 'starting') {
        throw staleLeaseError(record.id)
      }
      generation.status = 'running'
      return generation
    } catch (error) {
      if (generation) {
        const intentionallyStopping = this.disposed
          || generation.status === 'stopping'
          || generation.status === 'stopped'
        if (!intentionallyStopping) this.recordCrash(generation)
        await this.terminateGeneration(generation)
      } else {
        await Promise.resolve(logger.close()).catch(() => undefined)
      }
      if (record.current === generation) record.current = undefined
      throw asStartupError(record.id, error)
    }
  }

  private async handshake(generation: ServerGeneration): Promise<void> {
    const transport = requireTransport(generation)
    const response = await transport.request<InitializeResponse>('initialize', {
      clientInfo: { ...this.options.clientInfo },
      capabilities: {
        experimentalApi: false,
        requestAttestation: false,
      },
    })
    if (!codexHomesReferToSameDirectory(response.codexHome, generation.profile.codexHome)) {
      throw new Error(`Codex app-server initialized with an unexpected CODEX_HOME`)
    }

    await transport.notify('initialized')
  }

  private createProfileLease(generation: ServerGeneration): CodexAppServerProfileLease {
    const owner: ProfileLeaseState = { generation, released: false }
    const transportView = this.createTransportView(
      generation,
      () => this.profileLeaseError(owner),
      false,
    )
    owner.closeTransportView = transportView.close

    return Object.freeze({
      profileId: generation.profile.id,
      codexHome: generation.profile.codexHome,
      transport: transportView.transport,
      acquireTurn: async () => this.acquireTurn(owner),
      withTurn: async <T>(operation: (value: CodexAppServerClientTransport) => Promise<T>) => {
        const turn = await this.acquireTurn(owner)
        try {
          return await operation(turn.transport)
        } finally {
          turn.release()
        }
      },
      release: () => this.releaseProfileLease(owner),
    })
  }

  private acquireTurn(owner: ProfileLeaseState): Promise<CodexAppServerTurnLease> {
    const generation = owner.generation
    if (owner.released) return Promise.reject(leaseReleasedError(generation.profile.id))
    if (generation.status !== 'running' || generation.profile.current !== generation) {
      return Promise.reject(staleLeaseError(generation.profile.id))
    }

    this.clearIdleTimer(generation)
    if (generation.activeTurns < CODEX_APP_SERVER_MAX_ACTIVE_TURNS) {
      generation.activeTurns += 1
      return Promise.resolve(this.createTurnLease(generation))
    }

    return new Promise<CodexAppServerTurnLease>((resolve, reject) => {
      generation.turnWaiters.push({ owner, resolve, reject })
    }).then((lease) => {
      if (!owner.released) return lease
      lease.release()
      throw leaseReleasedError(generation.profile.id)
    })
  }

  private createTurnLease(generation: ServerGeneration): CodexAppServerTurnLease {
    let released = false
    const transportView = this.createTransportView(
      generation,
      () => released
        ? leaseReleasedError(generation.profile.id)
        : this.generationError(generation),
      true,
    )
    return Object.freeze({
      transport: transportView.transport,
      release: () => {
        if (released) return
        released = true
        transportView.close()
        generation.activeTurns = Math.max(0, generation.activeTurns - 1)
        this.drainTurnWaiters(generation)
        this.scheduleIdleIfUnused(generation)
      },
    })
  }

  private drainTurnWaiters(generation: ServerGeneration): void {
    while (
      generation.status === 'running'
      && generation.activeTurns < CODEX_APP_SERVER_MAX_ACTIVE_TURNS
      && generation.turnWaiters.length > 0
    ) {
      const waiter = generation.turnWaiters.shift()!
      if (waiter.owner.released) {
        waiter.reject(leaseReleasedError(generation.profile.id))
        continue
      }
      generation.activeTurns += 1
      waiter.resolve(this.createTurnLease(generation))
    }
  }

  private releaseProfileLease(owner: ProfileLeaseState): void {
    if (owner.released) return
    owner.released = true
    owner.closeTransportView?.()
    const generation = owner.generation
    generation.leaseCount = Math.max(0, generation.leaseCount - 1)

    const retained: TurnWaiter[] = []
    for (const waiter of generation.turnWaiters) {
      if (waiter.owner === owner) waiter.reject(leaseReleasedError(generation.profile.id))
      else retained.push(waiter)
    }
    generation.turnWaiters = retained
    this.scheduleIdleIfUnused(generation)
  }

  private createTransportView(
    generation: ServerGeneration,
    leaseError: () => Error | undefined,
    allowTurnStart: boolean,
  ): { transport: CodexAppServerClientTransport; close(): void } {
    const source = requireTransport(generation)
    const subscriptions = new Set<() => void>()
    let turnStarted = false

    const request: CodexAppServerClientTransport['request'] = async <TResult = unknown>(
      method: string,
      params?: unknown,
      options?: Parameters<CodexAppServerTransport['request']>[2],
    ): Promise<TResult> => {
      const unavailable = leaseError()
      if (unavailable) throw unavailable
      if (method !== 'turn/start') return source.request<TResult>(method, params, options)
      if (!allowTurnStart) {
        throw new CodexAppServerSupervisorError(
          'turn_lease_required',
          'Codex turn/start requires an acquired turn lease',
        )
      }
      if (turnStarted) {
        throw new CodexAppServerSupervisorError(
          'turn_already_started',
          'Codex turn lease may start only one turn',
        )
      }

      turnStarted = true
      try {
        return await source.request<TResult>(method, params, options)
      } catch (error) {
        turnStarted = false
        throw error
      }
    }

    const transport: CodexAppServerClientTransport = Object.freeze({
      request,
      notify: (method, params) => {
        const unavailable = leaseError()
        return unavailable
          ? Promise.reject(unavailable)
          : source.notify(method, params)
      },
      subscribeNotifications: (handler) => {
        const unavailable = leaseError()
        if (unavailable) throw unavailable
        const unsubscribe = source.subscribeNotifications(handler)
        subscriptions.add(unsubscribe)
        let subscribed = true
        return () => {
          if (!subscribed) return
          subscribed = false
          subscriptions.delete(unsubscribe)
          unsubscribe()
        }
      },
    })

    return {
      transport,
      close: () => {
        for (const unsubscribe of subscriptions) unsubscribe()
        subscriptions.clear()
      },
    }
  }

  private profileLeaseError(owner: ProfileLeaseState): Error | undefined {
    if (owner.released) return leaseReleasedError(owner.generation.profile.id)
    return this.generationError(owner.generation)
  }

  private generationError(generation: ServerGeneration): Error | undefined {
    if (generation.status === 'running' && generation.profile.current === generation) return undefined
    return staleLeaseError(generation.profile.id)
  }

  private scheduleIdleIfUnused(generation: ServerGeneration): void {
    if (
      generation.status !== 'running'
      || generation.profile.current !== generation
      || generation.leaseCount !== 0
      || generation.activeTurns !== 0
      || generation.turnWaiters.length !== 0
      || generation.idleTimer !== undefined
    ) return

    generation.idleTimer = this.setTimer(() => {
      generation.idleTimer = undefined
      if (
        generation.status === 'running'
        && generation.leaseCount === 0
        && generation.activeTurns === 0
        && generation.turnWaiters.length === 0
      ) {
        void this.terminateGeneration(generation).catch(() => undefined)
      }
    }, this.idleTimeoutMs)
  }

  private clearIdleTimer(generation: ServerGeneration): void {
    if (generation.idleTimer === undefined) return
    this.clearTimer(generation.idleTimer)
    generation.idleTimer = undefined
  }

  private attachStderr(generation: ServerGeneration): void {
    const listener = (chunk: unknown) => {
      const text = Buffer.isBuffer(chunk)
        ? chunk.toString('utf8')
        : typeof chunk === 'string'
          ? chunk
          : String(chunk)
      generation.stderrWrites = generation.stderrWrites
        .then(() => generation.logger.write(text))
        .then(() => undefined)
        .catch(() => undefined)
    }
    generation.stderrListener = listener
    generation.process.stderr.on('data', listener)
  }

  private async handleProcessExit(
    generation: ServerGeneration,
    _exit: CodexAppServerProcessExit,
    _waitError?: unknown,
  ): Promise<void> {
    if (generation.status === 'stopped') return
    if (generation.status === 'stopping') {
      await this.cleanupGeneration(generation)
      return
    }

    generation.status = 'crashed'
    this.recordCrash(generation)
    this.clearIdleTimer(generation)
    this.rejectTurnWaiters(generation, staleLeaseError(generation.profile.id))
    if (generation.profile.current === generation) generation.profile.current = undefined
    await this.cleanupGeneration(generation)
  }

  private terminateGeneration(generation: ServerGeneration): Promise<void> {
    if (generation.terminatePromise) return generation.terminatePromise
    generation.terminatePromise = this.performTerminateGeneration(generation)
    return generation.terminatePromise
  }

  private async performTerminateGeneration(generation: ServerGeneration): Promise<void> {
    if (generation.status === 'stopped') return
    if (generation.status === 'crashed') {
      await this.cleanupGeneration(generation)
      return
    }

    generation.status = 'stopping'
    this.clearIdleTimer(generation)
    this.rejectTurnWaiters(generation, staleLeaseError(generation.profile.id))

    try {
      generation.process.terminate('SIGTERM')
    } catch {
      // The process may have exited between the state transition and signal.
    }
    const closePromise = this.closeTransport(generation)

    const exitedGracefully = await this.settlesWithin(
      generation.process.exited,
      this.gracefulTerminateMs,
    )
    if (!exitedGracefully) {
      const killTree = Promise.resolve()
        .then(() => generation.process.killTree('SIGKILL'))
        .then(() => undefined)
      await this.settlesWithin(killTree, this.forceKillTimeoutMs)
      await this.settlesWithin(generation.process.exited, this.forceKillTimeoutMs)
    }

    await closePromise
    await this.cleanupGeneration(generation)
    generation.status = 'stopped'
    if (generation.profile.current === generation) generation.profile.current = undefined
  }

  private cleanupGeneration(generation: ServerGeneration): Promise<void> {
    if (generation.cleanupPromise) return generation.cleanupPromise
    generation.cleanupPromise = (async () => {
      if (generation.stderrListener) {
        generation.process.stderr.off('data', generation.stderrListener)
        generation.stderrListener = undefined
      }
      await generation.stderrWrites
      await this.closeTransport(generation)
      await Promise.resolve(generation.logger.close()).catch(() => undefined)
    })()
    return generation.cleanupPromise
  }

  private closeTransport(generation: ServerGeneration): Promise<void> {
    if (generation.transportClosePromise) return generation.transportClosePromise
    generation.transportClosePromise = Promise.resolve()
      .then(() => generation.transport?.dispose())
      .then(() => undefined)
      .catch(() => undefined)
    return generation.transportClosePromise
  }

  private rejectTurnWaiters(generation: ServerGeneration, error: Error): void {
    const waiters = generation.turnWaiters
    generation.turnWaiters = []
    for (const waiter of waiters) waiter.reject(error)
  }

  private recordCrash(generation: ServerGeneration): void {
    if (generation.crashRecorded) return
    generation.crashRecorded = true
    const now = this.clock.now()
    const record = generation.profile
    record.crashTimestamps = record.crashTimestamps
      .filter((timestamp) => now - timestamp < this.crashWindowMs)
    record.crashTimestamps.push(now)
  }

  private assertRestartAllowed(record: ProfileRecord): void {
    const now = this.clock.now()
    record.crashTimestamps = record.crashTimestamps
      .filter((timestamp) => now - timestamp < this.crashWindowMs)
    if (record.crashTimestamps.length < this.maxCrashes) return

    const oldestCrash = record.crashTimestamps[0]!
    const retryAfterMs = Math.max(
      1,
      this.crashWindowMs - (now - oldestCrash),
    )
    throw new CodexAppServerSupervisorError(
      'crash_loop',
      `Codex profile ${record.id} exceeded its crash restart budget`,
      retryAfterMs,
    )
  }

  private settlesWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false
      const finish = (value: boolean) => {
        if (settled) return
        settled = true
        this.clearTimer(timer)
        resolve(value)
      }
      const timer = this.setTimer(() => finish(false), timeoutMs)
      promise.then(
        () => finish(true),
        () => finish(true),
      )
    })
  }

  private setTimer(callback: () => void, delayMs: number): unknown {
    let handle: unknown
    handle = this.clock.setTimeout(() => {
      this.timerHandles.delete(handle)
      callback()
    }, delayMs)
    this.timerHandles.add(handle)
    return handle
  }

  private clearTimer(handle: unknown): void {
    if (!this.timerHandles.delete(handle)) return
    this.clock.clearTimeout(handle)
  }

  private assertNotDisposed(): void {
    if (!this.disposed) return
    throw new CodexAppServerSupervisorError(
      'disposed',
      'Codex app-server supervisor has been disposed',
    )
  }
}

export function codexHomesReferToSameDirectory(left: string, right: string): boolean {
  if (path.normalize(left) === path.normalize(right)) return true
  try {
    return realpathSync(left) === realpathSync(right)
  } catch {
    return false
  }
}

export function createMinimalEnvironment(
  source: Readonly<NodeJS.ProcessEnv>,
  codexHome: string,
): Readonly<Record<string, string>> {
  const env: Record<string, string> = { CODEX_HOME: codexHome }
  for (const key of ENV_ALLOWLIST) {
    const value = source[key]
    if (typeof value === 'string' && value.length > 0) env[key] = value
  }
  return Object.freeze(env)
}

function requireTransport(generation: ServerGeneration): CodexAppServerTransport {
  if (generation.transport) return generation.transport
  throw new CodexAppServerSupervisorError(
    'startup_failed',
    `Codex profile ${generation.profile.id} has no protocol transport`,
  )
}

function positiveDuration(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback
  if (Number.isFinite(value) && value > 0) return value
  throw new TypeError(`${name} must be a positive finite number`)
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback
  if (Number.isInteger(value) && value > 0) return value
  throw new TypeError(`${name} must be a positive integer`)
}

function staleLeaseError(profileId: string): CodexAppServerSupervisorError {
  return new CodexAppServerSupervisorError(
    'stale_lease',
    `Codex profile ${profileId} lease is stale after process termination`,
  )
}

function leaseReleasedError(profileId: string): CodexAppServerSupervisorError {
  return new CodexAppServerSupervisorError(
    'lease_released',
    `Codex profile ${profileId} lease has already been released`,
  )
}

function asStartupError(profileId: string, error: unknown): Error {
  if (error instanceof CodexAppServerSupervisorError) return error
  const message = error instanceof Error ? error.message : String(error)
  return new CodexAppServerSupervisorError(
    'startup_failed',
    `Codex profile ${profileId} failed to start: ${message}`,
  )
}
