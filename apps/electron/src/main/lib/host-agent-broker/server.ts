import { createHash, randomUUID as cryptoRandomUUID } from 'node:crypto'
import { lstat, realpath } from 'node:fs/promises'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import type { Socket } from 'node:net'

import {
  HOST_AGENT_API_HEADERS,
  HOST_AGENT_API_LIMITS,
  HOST_AGENT_API_SCHEMA_VERSION,
  HOST_AGENT_SSE_EVENT_NAME,
  isHostAgentCapabilitiesResponse,
  isHostAgentErrorResponse,
  isHostAgentEvent,
  isHostAgentSessionSnapshot,
  isHostAgentTurnSnapshot,
  parseHostAgentIdempotencyKey,
  parseHostAgentLastEventId,
  parseHostAgentSessionCreateInput,
  parseHostAgentTurnCreateInput,
  type AgentPresentationItem,
  type HostAgentCapabilitiesResponse,
  type HostAgentError,
  type HostAgentErrorCode,
  type HostAgentErrorResponse,
  type HostAgentEvent,
  type HostAgentSessionSnapshot,
  type HostAgentTurnSnapshot,
} from '@proma/shared'

import {
  HostAgentReplayBuffer,
  HostAgentReplayBufferError,
  type HostAgentReplayBufferOptions,
  type HostAgentReplayRecord,
} from './event-replay-buffer'
import type {
  HostAgentBrokerMethod,
  ModuleGrantView,
} from './module-grant'

const LOOPBACK_HOST = '127.0.0.1'
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8'
const SSE_CONTENT_TYPE = 'text/event-stream; charset=utf-8'
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000
const DEFAULT_MAX_HEARTBEATS = 120
const DEFAULT_REPLAY_BYTES = 16 * 1024 * 1024
const DEFAULT_MAX_SESSIONS = 64
const DEFAULT_MAX_SESSIONS_PER_GRANT = 16
const DEFAULT_MAX_TURNS_PER_SESSION = 256
const DEFAULT_MAX_IDEMPOTENCY_KEYS = 256
const DEFAULT_MAX_SSE_CLIENTS_PER_SESSION = 8
const MAX_REQUEST_TARGET_BYTES = 2_048
const SESSION_BODY_LIMIT_BYTES = (
  HOST_AGENT_API_LIMITS.maxWorkspaceRootLength
  + HOST_AGENT_API_LIMITS.maxModelIdLength
  + 1_024
) * 6
const TURN_BODY_LIMIT_BYTES = HOST_AGENT_API_LIMITS.maxMessageLength * 6 + 64 * 1024

const SECURITY_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
})

const STATIC_ERRORS = Object.freeze({
  badRequest: Object.freeze({
    status: 400,
    code: 'bad_request',
    message: 'The request is invalid.',
    retryable: false,
  }),
  unauthorized: Object.freeze({
    status: 401,
    code: 'unauthorized',
    message: 'Authentication is required.',
    retryable: false,
  }),
  forbidden: Object.freeze({
    status: 403,
    code: 'forbidden',
    message: 'This operation is not permitted.',
    retryable: false,
  }),
  notFound: Object.freeze({
    status: 404,
    code: 'not_found',
    message: 'The requested resource was not found.',
    retryable: false,
  }),
  conflict: Object.freeze({
    status: 409,
    code: 'conflict',
    message: 'The request conflicts with current broker state.',
    retryable: false,
  }),
  idempotencyConflict: Object.freeze({
    status: 409,
    code: 'idempotency_conflict',
    message: 'The idempotency key was already used for another request.',
    retryable: false,
  }),
  replayGap: Object.freeze({
    status: 409,
    code: 'conflict',
    message: 'The requested event cursor is no longer available.',
    retryable: false,
  }),
  payloadTooLarge: Object.freeze({
    status: 413,
    code: 'payload_too_large',
    message: 'The request payload is too large.',
    retryable: false,
  }),
  rateLimited: Object.freeze({
    status: 429,
    code: 'rate_limited',
    message: 'The host agent broker capacity is exhausted.',
    retryable: true,
  }),
  internal: Object.freeze({
    status: 500,
    code: 'internal_error',
    message: 'The host agent broker could not complete the request.',
    retryable: false,
  }),
  runtimeUnavailable: Object.freeze({
    status: 503,
    code: 'runtime_unavailable',
    message: 'The requested runtime is unavailable.',
    retryable: true,
  }),
} satisfies Record<string, StaticError>)

type StaticError = Readonly<{
  status: number
  code: HostAgentErrorCode
  message: string
  retryable: boolean
}>

export interface HostAgentGrantAuthenticator {
  authenticate(bearer: unknown): ModuleGrantView | null
}

export interface HostAgentBrokerExecutor {
  capabilities(input: HostAgentExecutorCapabilitiesInput):
    | HostAgentCapabilitiesResponse
    | Promise<HostAgentCapabilitiesResponse>
  createSession(input: HostAgentExecutorCreateSessionInput):
    | HostAgentExecutionSession
    | Promise<HostAgentExecutionSession>
}

export interface HostAgentExecutorCapabilitiesInput {
  readonly grant: ModuleGrantView
}

export interface HostAgentExecutorCreateSessionInput {
  readonly grant: ModuleGrantView
  readonly session: HostAgentSessionSnapshot
}

export interface HostAgentExecutionSession {
  /** Must return after scheduling work; later progress is delivered through publish. */
  startTurn(input: HostAgentExecutionStartTurnInput): void | Promise<void>
  interrupt(input: HostAgentExecutionInterruptInput): void | Promise<void>
  dispose(): void | Promise<void>
}

export interface HostAgentExecutionStartTurnInput {
  readonly turn: HostAgentTurnSnapshot
  readonly message: string
  readonly publish: HostAgentExecutionPublisher
}

export interface HostAgentExecutionInterruptInput {
  readonly turn: HostAgentTurnSnapshot
}

export type HostAgentExecutionPublisher = (event: HostAgentExecutionEvent) => boolean

export type HostAgentExecutionEvent =
  | { readonly type: 'turn.started' }
  | { readonly type: 'message.delta'; readonly delta: string }
  | { readonly type: 'reasoning.delta'; readonly delta: string }
  | { readonly type: 'presentation.item'; readonly item: AgentPresentationItem }
  | { readonly type: 'turn.completed' }
  | { readonly type: 'turn.failed'; readonly retryable?: boolean }
  | { readonly type: 'turn.interrupted' }

export interface HostAgentBrokerAddress {
  readonly host: typeof LOOPBACK_HOST
  readonly port: number
  readonly baseUrl: string
}

export interface HostAgentBrokerServerOptions {
  readonly authenticator: HostAgentGrantAuthenticator
  readonly executor: HostAgentBrokerExecutor
  readonly heartbeatIntervalMs?: number
  readonly maxHeartbeatsPerConnection?: number
  readonly replay?: Pick<HostAgentReplayBufferOptions<HostAgentEvent>, 'maxEvents' | 'maxBytes'>
  readonly maxSessions?: number
  readonly maxSessionsPerGrant?: number
  readonly maxTurnsPerSession?: number
  readonly maxIdempotencyKeysPerSession?: number
  readonly maxSseClientsPerSession?: number
  readonly now?: () => number
  readonly randomUUID?: () => string
}

type ServerState = 'dormant' | 'starting' | 'listening' | 'closed'

type RouteName =
  | 'capabilities'
  | 'session-create'
  | 'turn-create'
  | 'events-read'
  | 'turn-interrupt'
  | 'session-delete'

interface MatchedRoute {
  readonly name: RouteName
  readonly grantMethod: HostAgentBrokerMethod
  readonly sessionId?: string
  readonly turnId?: string
}

interface BrokerTurnRecord {
  readonly turnId: string
  readonly acceptedSnapshot: HostAgentTurnSnapshot
  currentSnapshot: HostAgentTurnSnapshot
}

interface IdempotencyRecord {
  readonly messageHash: string
  readonly snapshot: HostAgentTurnSnapshot
}

interface SseClient {
  readonly request: IncomingMessage
  readonly response: ServerResponse
  readonly onClose: () => void
  readonly onError: () => void
  timer?: ReturnType<typeof setInterval>
  heartbeatCount: number
  closed: boolean
}

interface BrokerSessionRecord {
  readonly grantId: string
  readonly snapshot: HostAgentSessionSnapshot
  readonly execution: HostAgentExecutionSession
  readonly replay: HostAgentReplayBuffer<HostAgentEvent>
  readonly turns: Map<string, BrokerTurnRecord>
  readonly idempotency: Map<string, IdempotencyRecord>
  readonly clients: Set<SseClient>
  closed: boolean
  disposePromise?: Promise<void>
}

interface PendingSessionCreate {
  readonly grantId: string
  readonly sessionId: string
  readonly settled: Promise<void>
  readonly resolveSettled: () => void
  finished: boolean
}

type StripEventEnvelope<T> = T extends HostAgentEvent
  ? Omit<T, 'schemaVersion' | 'eventId' | 'sequence' | 'timestamp' | 'sessionId'>
  : never

type BrokerEventBody = StripEventEnvelope<HostAgentEvent>

class BrokerHttpError extends Error {
  constructor(readonly detail: StaticError) {
    super(detail.message)
    this.name = 'BrokerHttpError'
  }
}

/**
 * Dormant loopback broker. Construction never opens a socket; callers must
 * explicitly start it after feature policy and module grants are ready.
 */
export class HostAgentBrokerServer {
  private readonly authenticator: HostAgentGrantAuthenticator
  private readonly executor: HostAgentBrokerExecutor
  private readonly heartbeatIntervalMs: number
  private readonly maxHeartbeatsPerConnection: number
  private readonly replayOptions: Pick<
    HostAgentReplayBufferOptions<HostAgentEvent>,
    'maxEvents' | 'maxBytes'
  >
  private readonly maxSessions: number
  private readonly maxSessionsPerGrant: number
  private readonly maxTurnsPerSession: number
  private readonly maxIdempotencyKeysPerSession: number
  private readonly maxSseClientsPerSession: number
  private readonly now: () => number
  private readonly randomUUID: () => string
  private readonly sessions = new Map<string, BrokerSessionRecord>()
  private readonly sockets = new Set<Socket>()
  private readonly pendingRequests = new Set<Promise<void>>()
  private readonly pendingSessionIds = new Set<string>()
  private readonly pendingSessionCreatesByGrant = new Map<
    string,
    Set<PendingSessionCreate>
  >()
  private readonly revokedGrantIds = new Set<string>()
  private readonly grantRevocations = new Map<string, Promise<void>>()
  private state: ServerState = 'dormant'
  private server?: Server
  private address?: HostAgentBrokerAddress
  private startPromise?: Promise<HostAgentBrokerAddress>
  private closePromise?: Promise<void>

  constructor(options: HostAgentBrokerServerOptions) {
    if (!options || typeof options !== 'object') throw new TypeError('Broker options are required')
    if (!options.authenticator || typeof options.authenticator.authenticate !== 'function') {
      throw new TypeError('A grant authenticator is required')
    }
    if (!options.executor
      || typeof options.executor.capabilities !== 'function'
      || typeof options.executor.createSession !== 'function') {
      throw new TypeError('A host agent executor is required')
    }

    this.authenticator = options.authenticator
    this.executor = options.executor
    this.heartbeatIntervalMs = boundedInteger(
      options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
      'heartbeatIntervalMs',
      1,
      60_000,
    )
    this.maxHeartbeatsPerConnection = boundedInteger(
      options.maxHeartbeatsPerConnection ?? DEFAULT_MAX_HEARTBEATS,
      'maxHeartbeatsPerConnection',
      1,
      10_000,
    )
    this.replayOptions = Object.freeze({
      maxEvents: options.replay?.maxEvents,
      maxBytes: options.replay?.maxBytes ?? DEFAULT_REPLAY_BYTES,
    })
    this.maxSessions = boundedInteger(
      options.maxSessions ?? DEFAULT_MAX_SESSIONS,
      'maxSessions',
      1,
      1_024,
    )
    this.maxSessionsPerGrant = boundedInteger(
      options.maxSessionsPerGrant ?? DEFAULT_MAX_SESSIONS_PER_GRANT,
      'maxSessionsPerGrant',
      1,
      this.maxSessions,
    )
    this.maxTurnsPerSession = boundedInteger(
      options.maxTurnsPerSession ?? DEFAULT_MAX_TURNS_PER_SESSION,
      'maxTurnsPerSession',
      1,
      10_000,
    )
    this.maxIdempotencyKeysPerSession = boundedInteger(
      options.maxIdempotencyKeysPerSession ?? DEFAULT_MAX_IDEMPOTENCY_KEYS,
      'maxIdempotencyKeysPerSession',
      1,
      10_000,
    )
    this.maxSseClientsPerSession = boundedInteger(
      options.maxSseClientsPerSession ?? DEFAULT_MAX_SSE_CLIENTS_PER_SESSION,
      'maxSseClientsPerSession',
      1,
      128,
    )
    this.now = options.now ?? Date.now
    this.randomUUID = options.randomUUID ?? cryptoRandomUUID
  }

  start(): Promise<HostAgentBrokerAddress> {
    if (this.state === 'closed') {
      return Promise.reject(new Error('Host Agent broker is closed'))
    }
    if (this.address) return Promise.resolve(this.address)
    if (this.startPromise) return this.startPromise

    this.state = 'starting'
    this.startPromise = new Promise<HostAgentBrokerAddress>((resolve, reject) => {
      const server = createServer((request, response) => {
        const task = this.serveRequest(request, response)
        this.pendingRequests.add(task)
        void task.then(
          () => this.pendingRequests.delete(task),
          () => this.pendingRequests.delete(task),
        )
      })
      this.server = server
      server.maxHeadersCount = 64
      server.headersTimeout = 5_000
      server.requestTimeout = 15_000
      server.keepAliveTimeout = 5_000
      server.on('clientError', (_error, socket) => socket.destroy())
      server.on('connection', (socket) => {
        this.sockets.add(socket)
        socket.once('close', () => this.sockets.delete(socket))
      })

      const onStartupError = (error: Error): void => {
        server.removeListener('listening', onListening)
        this.server = undefined
        this.startPromise = undefined
        this.state = 'dormant'
        reject(error)
      }
      const onListening = (): void => {
        server.removeListener('error', onStartupError)
        server.on('error', () => undefined)
        const rawAddress = server.address()
        if (!rawAddress || typeof rawAddress === 'string') {
          void closeNodeServer(server)
          this.server = undefined
          this.startPromise = undefined
          this.state = 'dormant'
          reject(new Error('Host Agent broker did not receive a TCP address'))
          return
        }
        const port = (rawAddress as AddressInfo).port
        const address = Object.freeze({
          host: LOOPBACK_HOST,
          port,
          baseUrl: `http://${LOOPBACK_HOST}:${port}`,
        })
        this.address = address
        this.state = 'listening'
        resolve(address)
      }

      server.once('error', onStartupError)
      server.once('listening', onListening)
      server.listen({ host: LOOPBACK_HOST, port: 0, exclusive: true })
    })
    return this.startPromise
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise

    this.closePromise = (async () => {
      this.state = 'closed'

      if (this.startPromise) {
        await this.startPromise.catch(() => undefined)
      }
      this.state = 'closed'

      const server = this.server
      this.server = undefined
      this.address = undefined

      const grantIds = new Set([
        ...[...this.sessions.values()].map(session => session.grantId),
        ...this.pendingSessionCreatesByGrant.keys(),
      ])
      const grantRevocations = [...grantIds].map(grantId => this.revokeGrant(grantId))

      const serverClose = server ? closeNodeServer(server) : Promise.resolve()
      server?.closeIdleConnections?.()
      server?.closeAllConnections?.()
      for (const socket of this.sockets) socket.destroy()
      this.sockets.clear()

      await Promise.allSettled([...this.pendingRequests])
      const disposalResults = await Promise.allSettled(grantRevocations)
      await serverClose
      this.pendingSessionIds.clear()
      this.pendingSessionCreatesByGrant.clear()

      const errors = disposalResults
        .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        .map(result => result.reason)
      if (errors.length > 0) {
        throw new AggregateError(errors, 'Host Agent broker session disposal failed')
      }
    })()

    return this.closePromise
  }

  /**
   * Permanently tombstones a grant for this broker process and drains every
   * execution it owns. The API accepts only a grant ID, never bearer material.
   */
  revokeGrant(grantId: string): Promise<void> {
    if (!isBrokerId(grantId)) {
      return Promise.reject(new TypeError('A valid grant ID is required'))
    }
    const existing = this.grantRevocations.get(grantId)
    if (existing) return existing

    this.revokedGrantIds.add(grantId)
    const sessions = [...this.sessions.values()]
      .filter(session => session.grantId === grantId)
    for (const session of sessions) this.sessions.delete(session.snapshot.sessionId)
    const pending = [...(this.pendingSessionCreatesByGrant.get(grantId) ?? [])]

    const revocation = (async () => {
      const results = await Promise.allSettled([
        ...sessions.map(session => this.disposeSession(session)),
        ...pending.map(create => create.settled),
      ])
      const errors = results
        .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        .map(result => result.reason)
      if (errors.length > 0) {
        throw new AggregateError(errors, 'Host Agent grant revocation failed')
      }
    })()
    this.grantRevocations.set(grantId, revocation)
    return revocation
  }

  private async serveRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      if (this.state !== 'listening') throw new BrokerHttpError(STATIC_ERRORS.notFound)
      const route = this.matchRequest(request)
      const grant = this.authenticate(request)
      if (this.revokedGrantIds.has(grant.grantId)) {
        throw new BrokerHttpError(STATIC_ERRORS.notFound)
      }
      if (!grant.allowedMethods.includes(route.grantMethod)) {
        throw new BrokerHttpError(STATIC_ERRORS.forbidden)
      }

      switch (route.name) {
        case 'capabilities':
          await this.handleCapabilities(request, response, grant)
          return
        case 'session-create':
          await this.handleCreateSession(request, response, grant)
          return
        case 'turn-create':
          await this.handleCreateTurn(request, response, grant, route.sessionId!)
          return
        case 'events-read':
          this.handleEvents(request, response, grant, route.sessionId!)
          return
        case 'turn-interrupt':
          await this.handleInterrupt(
            request,
            response,
            grant,
            route.sessionId!,
            route.turnId!,
          )
          return
        case 'session-delete':
          await this.handleDeleteSession(request, response, grant, route.sessionId!)
          return
      }
    } catch (error) {
      if (response.headersSent) {
        response.destroy()
        return
      }
      const detail = error instanceof BrokerHttpError
        ? error.detail
        : STATIC_ERRORS.internal
      sendError(response, detail)
    }
  }

  private matchRequest(request: IncomingMessage): MatchedRoute {
    const method = request.method
    const target = request.url
    if (!method || !target || !target.startsWith('/') || target.startsWith('//')) {
      throw new BrokerHttpError(STATIC_ERRORS.badRequest)
    }
    if (Buffer.byteLength(target, 'utf8') > MAX_REQUEST_TARGET_BYTES) {
      throw new BrokerHttpError(STATIC_ERRORS.badRequest)
    }

    let url: URL
    try {
      url = new URL(target, 'http://127.0.0.1')
    } catch {
      throw new BrokerHttpError(STATIC_ERRORS.badRequest)
    }
    if (url.search !== '' || url.hash !== '' || url.pathname.includes('%')) {
      throw new BrokerHttpError(STATIC_ERRORS.badRequest)
    }

    this.assertExpectedHost(request)

    if (method === 'GET' && url.pathname === '/v1/capabilities') {
      return { name: 'capabilities', grantMethod: 'capabilities' }
    }
    if (method === 'POST' && url.pathname === '/v1/sessions') {
      return { name: 'session-create', grantMethod: 'session-create' }
    }

    const turnCreate = /^\/v1\/sessions\/([A-Za-z0-9][A-Za-z0-9._:-]{0,255})\/turns$/
      .exec(url.pathname)
    if (method === 'POST' && turnCreate) {
      return {
        name: 'turn-create',
        grantMethod: 'turn-create',
        sessionId: turnCreate[1],
      }
    }

    const events = /^\/v1\/sessions\/([A-Za-z0-9][A-Za-z0-9._:-]{0,255})\/events$/
      .exec(url.pathname)
    if (method === 'GET' && events) {
      return {
        name: 'events-read',
        grantMethod: 'events-read',
        sessionId: events[1],
      }
    }

    const interrupt = /^\/v1\/sessions\/([A-Za-z0-9][A-Za-z0-9._:-]{0,255})\/turns\/([A-Za-z0-9][A-Za-z0-9._:-]{0,255})\/interrupt$/
      .exec(url.pathname)
    if (method === 'POST' && interrupt) {
      return {
        name: 'turn-interrupt',
        grantMethod: 'turn-interrupt',
        sessionId: interrupt[1],
        turnId: interrupt[2],
      }
    }

    const deleteSession = /^\/v1\/sessions\/([A-Za-z0-9][A-Za-z0-9._:-]{0,255})$/
      .exec(url.pathname)
    if (method === 'DELETE' && deleteSession) {
      return {
        name: 'session-delete',
        grantMethod: 'session-delete',
        sessionId: deleteSession[1],
      }
    }

    throw new BrokerHttpError(STATIC_ERRORS.notFound)
  }

  private assertExpectedHost(request: IncomingMessage): void {
    const host = singleHeader(request, 'host')
    const address = this.address
    if (!address || host !== `${LOOPBACK_HOST}:${address.port}`) {
      throw new BrokerHttpError(STATIC_ERRORS.badRequest)
    }
  }

  private authenticate(request: IncomingMessage): ModuleGrantView {
    const authorizationValues = rawHeaderValues(request, 'authorization')
    if (authorizationValues.length !== 1) {
      throw new BrokerHttpError(STATIC_ERRORS.unauthorized)
    }
    const authorization = authorizationValues[0]!
    if (!authorization || authorization.length > 4_103) {
      throw new BrokerHttpError(STATIC_ERRORS.unauthorized)
    }
    const match = /^Bearer ([^\s\x00-\x1f\x7f]{1,4096})$/.exec(authorization)
    if (!match) throw new BrokerHttpError(STATIC_ERRORS.unauthorized)

    let grant: ModuleGrantView | null
    try {
      grant = this.authenticator.authenticate(match[1])
    } catch {
      grant = null
    }
    if (!grant) throw new BrokerHttpError(STATIC_ERRORS.unauthorized)
    return grant
  }

  private async handleCapabilities(
    request: IncomingMessage,
    response: ServerResponse,
    grant: ModuleGrantView,
  ): Promise<void> {
    await assertNoBody(request)

    let capabilities: HostAgentCapabilitiesResponse
    try {
      capabilities = await this.executor.capabilities({ grant })
    } catch {
      throw new BrokerHttpError(STATIC_ERRORS.runtimeUnavailable)
    }
    if (!isHostAgentCapabilitiesResponse(capabilities)) {
      throw new BrokerHttpError(STATIC_ERRORS.internal)
    }
    sendJson(response, 200, capabilities, isHostAgentCapabilitiesResponse)
  }

  private async handleCreateSession(
    request: IncomingMessage,
    response: ServerResponse,
    grant: ModuleGrantView,
  ): Promise<void> {
    const body = await readJsonBody(request, SESSION_BODY_LIMIT_BYTES)
    const input = parseHostAgentSessionCreateInput(body)
    if (!input) throw new BrokerHttpError(STATIC_ERRORS.badRequest)

    const pendingCreate = this.beginSessionCreate(grant.grantId)
    try {
      const workspaceRoot = await canonicalizeWorkspaceRoot(
        input.workspaceRoot,
        grant.workspaceRoots,
      )
      if (this.state !== 'listening' || this.revokedGrantIds.has(grant.grantId)) {
        throw new BrokerHttpError(STATIC_ERRORS.notFound)
      }

      const sessionId = pendingCreate.sessionId
      const createdAt = this.timestamp()
      const snapshot = Object.freeze({
        schemaVersion: HOST_AGENT_API_SCHEMA_VERSION,
        sessionId,
        runtime: input.runtime,
        modelId: input.modelId,
        workspaceRoot,
        state: 'active' as const,
        createdAt,
      })
      if (!isHostAgentSessionSnapshot(snapshot)) {
        throw new BrokerHttpError(STATIC_ERRORS.internal)
      }

      let execution: HostAgentExecutionSession
      try {
        execution = await this.executor.createSession({ grant, session: snapshot })
      } catch {
        throw new BrokerHttpError(STATIC_ERRORS.runtimeUnavailable)
      }
      if (!isExecutionSession(execution)) {
        await disposeUnknownExecution(execution)
        throw new BrokerHttpError(STATIC_ERRORS.internal)
      }
      if (this.state !== 'listening'
        || this.revokedGrantIds.has(grant.grantId)
        || !this.pendingSessionIds.has(sessionId)
        || this.sessions.has(sessionId)) {
        await Promise.resolve().then(() => execution.dispose()).catch(() => undefined)
        throw new BrokerHttpError(STATIC_ERRORS.notFound)
      }

      const session: BrokerSessionRecord = {
        grantId: grant.grantId,
        snapshot,
        execution,
        replay: new HostAgentReplayBuffer<HostAgentEvent>({
          ...this.replayOptions,
          encode: event => JSON.stringify(event),
        }),
        turns: new Map(),
        idempotency: new Map(),
        clients: new Set(),
        closed: false,
      }
      this.sessions.set(sessionId, session)
      try {
        this.appendEvent(session, {
          type: 'session.created',
          data: { session: snapshot },
        })
      } catch (error) {
        this.sessions.delete(sessionId)
        await this.disposeSession(session).catch(() => undefined)
        throw error
      }
      sendJson(response, 201, snapshot, isHostAgentSessionSnapshot)
    } finally {
      this.finishSessionCreate(pendingCreate)
    }
  }

  private async handleCreateTurn(
    request: IncomingMessage,
    response: ServerResponse,
    grant: ModuleGrantView,
    sessionId: string,
  ): Promise<void> {
    const session = this.ownedSession(sessionId, grant.grantId)
    const idempotencyKey = parseSingleIdempotencyKey(request)
    const body = await readJsonBody(request, TURN_BODY_LIMIT_BYTES)
    const input = parseHostAgentTurnCreateInput(body)
    if (!input) throw new BrokerHttpError(STATIC_ERRORS.badRequest)
    if (this.ownedSession(sessionId, grant.grantId) !== session) {
      throw new BrokerHttpError(STATIC_ERRORS.notFound)
    }

    const messageHash = createHash('sha256').update(input.message, 'utf8').digest('hex')
    const existing = session.idempotency.get(idempotencyKey)
    if (existing) {
      if (existing.messageHash !== messageHash) {
        throw new BrokerHttpError(STATIC_ERRORS.idempotencyConflict)
      }
      sendJson(response, 202, existing.snapshot, isHostAgentTurnSnapshot)
      return
    }
    if ([...session.turns.values()].some(turn => (
      turn.currentSnapshot.state === 'accepted' || turn.currentSnapshot.state === 'running'
    ))) {
      throw new BrokerHttpError(STATIC_ERRORS.conflict)
    }
    if (session.turns.size >= this.maxTurnsPerSession
      || session.idempotency.size >= this.maxIdempotencyKeysPerSession) {
      throw new BrokerHttpError(STATIC_ERRORS.rateLimited)
    }

    const turnId = this.allocateTurnId(session)
    const createdAt = this.timestamp()
    const acceptedSnapshot = Object.freeze({
      schemaVersion: HOST_AGENT_API_SCHEMA_VERSION,
      sessionId,
      turnId,
      state: 'accepted' as const,
      createdAt,
      updatedAt: createdAt,
    })
    if (!isHostAgentTurnSnapshot(acceptedSnapshot)) {
      throw new BrokerHttpError(STATIC_ERRORS.internal)
    }

    const turn: BrokerTurnRecord = {
      turnId,
      acceptedSnapshot,
      currentSnapshot: acceptedSnapshot,
    }
    session.turns.set(turnId, turn)
    session.idempotency.set(idempotencyKey, Object.freeze({
      messageHash,
      snapshot: acceptedSnapshot,
    }))

    const publish: HostAgentExecutionPublisher = event => (
      this.publishExecutionEvent(session, turn, event)
    )
    try {
      const acceptance = session.execution.startTurn({
        turn: acceptedSnapshot,
        message: input.message,
        publish,
      })
      void Promise.resolve(acceptance).catch(() => {
        this.failTurn(session, turn, true)
      })
    } catch {
      this.failTurn(session, turn, true)
    }

    sendJson(response, 202, acceptedSnapshot, isHostAgentTurnSnapshot)
  }

  private handleEvents(
    request: IncomingMessage,
    response: ServerResponse,
    grant: ModuleGrantView,
    sessionId: string,
  ): void {
    const session = this.ownedSession(sessionId, grant.grantId)
    assertNoBodyFraming(request)
    const accept = optionalSingleHeader(request, 'accept')
    if (accept !== undefined && accept !== 'text/event-stream') {
      throw new BrokerHttpError(STATIC_ERRORS.badRequest)
    }
    const lastEventId = parseOptionalLastEventId(request)

    let records: readonly HostAgentReplayRecord<HostAgentEvent>[]
    try {
      records = session.replay.readAfter(lastEventId)
    } catch (error) {
      if (error instanceof HostAgentReplayBufferError) {
        if (error.code === 'replay_gap') throw new BrokerHttpError(STATIC_ERRORS.replayGap)
        if (error.code === 'invalid_cursor') throw new BrokerHttpError(STATIC_ERRORS.badRequest)
      }
      throw new BrokerHttpError(STATIC_ERRORS.internal)
    }
    if (session.clients.size >= this.maxSseClientsPerSession) {
      throw new BrokerHttpError(STATIC_ERRORS.rateLimited)
    }

    response.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': SSE_CONTENT_TYPE,
      Connection: 'keep-alive',
    })
    response.flushHeaders()
    response.socket?.setNoDelay(true)
    response.socket?.setTimeout(0)

    const client = this.createSseClient(session, request, response)
    session.clients.add(client)
    for (const record of records) {
      if (!this.writeSseRecord(session, client, record)) return
    }
    this.startHeartbeat(session, client)
  }

  private async handleInterrupt(
    request: IncomingMessage,
    response: ServerResponse,
    grant: ModuleGrantView,
    sessionId: string,
    turnId: string,
  ): Promise<void> {
    const session = this.ownedSession(sessionId, grant.grantId)
    const turn = session.turns.get(turnId)
    if (!turn) throw new BrokerHttpError(STATIC_ERRORS.notFound)
    await assertNoBody(request)
    if (this.ownedSession(sessionId, grant.grantId) !== session) {
      throw new BrokerHttpError(STATIC_ERRORS.notFound)
    }

    if (turn.currentSnapshot.state === 'accepted' || turn.currentSnapshot.state === 'running') {
      try {
        await session.execution.interrupt({ turn: turn.currentSnapshot })
      } catch {
        throw new BrokerHttpError(STATIC_ERRORS.runtimeUnavailable)
      }
      if (turn.currentSnapshot.state === 'accepted' || turn.currentSnapshot.state === 'running') {
        this.publishExecutionEvent(session, turn, { type: 'turn.interrupted' })
      }
    }
    sendJson(response, 200, turn.currentSnapshot, isHostAgentTurnSnapshot)
  }

  private async handleDeleteSession(
    request: IncomingMessage,
    response: ServerResponse,
    grant: ModuleGrantView,
    sessionId: string,
  ): Promise<void> {
    const session = this.ownedSession(sessionId, grant.grantId)
    await assertNoBody(request)
    if (this.ownedSession(sessionId, grant.grantId) !== session) {
      throw new BrokerHttpError(STATIC_ERRORS.notFound)
    }
    this.sessions.delete(sessionId)
    try {
      await this.disposeSession(session)
    } catch {
      throw new BrokerHttpError(STATIC_ERRORS.internal)
    }
    sendNoContent(response)
  }

  private beginSessionCreate(grantId: string): PendingSessionCreate {
    if (this.state !== 'listening' || this.revokedGrantIds.has(grantId)) {
      throw new BrokerHttpError(STATIC_ERRORS.notFound)
    }
    const pendingForGrant = this.pendingSessionCreatesByGrant.get(grantId)?.size ?? 0
    const activeForGrant = [...this.sessions.values()]
      .filter(session => session.grantId === grantId && !session.closed)
      .length
    if (this.sessions.size + this.pendingSessionIds.size >= this.maxSessions
      || activeForGrant + pendingForGrant >= this.maxSessionsPerGrant) {
      throw new BrokerHttpError(STATIC_ERRORS.rateLimited)
    }

    const sessionId = this.reserveSessionId()
    let resolveSettled!: () => void
    const settled = new Promise<void>(resolve => {
      resolveSettled = resolve
    })
    const pendingCreate: PendingSessionCreate = {
      grantId,
      sessionId,
      settled,
      resolveSettled,
      finished: false,
    }
    const creates = this.pendingSessionCreatesByGrant.get(grantId) ?? new Set()
    creates.add(pendingCreate)
    this.pendingSessionCreatesByGrant.set(grantId, creates)
    return pendingCreate
  }

  private finishSessionCreate(pendingCreate: PendingSessionCreate): void {
    if (pendingCreate.finished) return
    pendingCreate.finished = true
    this.pendingSessionIds.delete(pendingCreate.sessionId)
    const creates = this.pendingSessionCreatesByGrant.get(pendingCreate.grantId)
    creates?.delete(pendingCreate)
    if (creates?.size === 0) {
      this.pendingSessionCreatesByGrant.delete(pendingCreate.grantId)
    }
    pendingCreate.resolveSettled()
  }

  private ownedSession(sessionId: string, grantId: string): BrokerSessionRecord {
    const session = this.sessions.get(sessionId)
    if (!session || session.closed || session.grantId !== grantId) {
      throw new BrokerHttpError(STATIC_ERRORS.notFound)
    }
    return session
  }

  private reserveSessionId(): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = this.randomUUID()
      if (isBrokerId(id) && !this.sessions.has(id) && !this.pendingSessionIds.has(id)) {
        this.pendingSessionIds.add(id)
        return id
      }
    }
    throw new BrokerHttpError(STATIC_ERRORS.internal)
  }

  private allocateTurnId(session: BrokerSessionRecord): string {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const id = this.randomUUID()
      if (isBrokerId(id) && !session.turns.has(id)) return id
    }
    throw new BrokerHttpError(STATIC_ERRORS.internal)
  }

  private timestamp(): number {
    const value = this.now()
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new BrokerHttpError(STATIC_ERRORS.internal)
    }
    return value
  }

  private publishExecutionEvent(
    session: BrokerSessionRecord,
    turn: BrokerTurnRecord,
    rawEvent: HostAgentExecutionEvent,
  ): boolean {
    if (session.closed || this.sessions.get(session.snapshot.sessionId) !== session) return false
    const event = snapshotExecutionEvent(rawEvent)
    if (!event || isTerminalTurn(turn.currentSnapshot.state)) {
      if (!isTerminalTurn(turn.currentSnapshot.state)) this.failTurn(session, turn, false)
      return false
    }

    try {
      switch (event.type) {
        case 'turn.started':
          if (turn.currentSnapshot.state !== 'accepted') {
            this.failTurn(session, turn, false)
            return false
          }
          turn.currentSnapshot = this.transitionTurn(turn, 'running')
          this.appendEvent(session, {
            type: 'turn.started',
            turnId: turn.turnId,
            data: { turn: turn.currentSnapshot },
          })
          return true
        case 'message.delta':
        case 'reasoning.delta':
          if (turn.currentSnapshot.state !== 'running') {
            this.failTurn(session, turn, false)
            return false
          }
          this.appendEvent(session, {
            type: event.type,
            turnId: turn.turnId,
            data: { delta: event.delta },
          })
          return true
        case 'presentation.item':
          if (turn.currentSnapshot.state !== 'running') {
            this.failTurn(session, turn, false)
            return false
          }
          this.appendEvent(session, {
            type: 'presentation.item',
            turnId: turn.turnId,
            data: { item: event.item },
          })
          return true
        case 'turn.completed':
          if (turn.currentSnapshot.state !== 'running') {
            this.failTurn(session, turn, false)
            return false
          }
          turn.currentSnapshot = this.transitionTurn(turn, 'completed')
          this.appendEvent(session, {
            type: 'turn.completed',
            turnId: turn.turnId,
            data: { turn: turn.currentSnapshot },
          })
          return true
        case 'turn.failed':
          if (turn.currentSnapshot.state !== 'accepted'
            && turn.currentSnapshot.state !== 'running') return false
          turn.currentSnapshot = this.transitionTurn(turn, 'failed')
          this.appendEvent(session, {
            type: 'turn.failed',
            turnId: turn.turnId,
            data: {
              turn: turn.currentSnapshot,
              error: staticTurnFailure(event.retryable),
            },
          })
          return true
        case 'turn.interrupted':
          if (turn.currentSnapshot.state !== 'accepted'
            && turn.currentSnapshot.state !== 'running') return false
          turn.currentSnapshot = this.transitionTurn(turn, 'interrupted')
          this.appendEvent(session, {
            type: 'turn.interrupted',
            turnId: turn.turnId,
            data: { turn: turn.currentSnapshot },
          })
          return true
      }
    } catch {
      this.failTurn(session, turn, false)
      return false
    }
  }

  private failTurn(
    session: BrokerSessionRecord,
    turn: BrokerTurnRecord,
    retryable: boolean,
  ): void {
    if (session.closed || isTerminalTurn(turn.currentSnapshot.state)) return
    try {
      turn.currentSnapshot = this.transitionTurn(turn, 'failed')
      this.appendEvent(session, {
        type: 'turn.failed',
        turnId: turn.turnId,
        data: {
          turn: turn.currentSnapshot,
          error: staticTurnFailure(retryable),
        },
      })
    } catch {
      // The broker is already fail-closed; never surface provider details here.
    }
  }

  private transitionTurn(
    turn: BrokerTurnRecord,
    state: HostAgentTurnSnapshot['state'],
  ): HostAgentTurnSnapshot {
    const updatedAt = Math.max(this.timestamp(), turn.currentSnapshot.updatedAt)
    const snapshot = Object.freeze({
      ...turn.currentSnapshot,
      state,
      updatedAt,
    })
    if (!isHostAgentTurnSnapshot(snapshot)) {
      throw new BrokerHttpError(STATIC_ERRORS.internal)
    }
    return snapshot
  }

  private appendEvent(
    session: BrokerSessionRecord,
    eventBody: BrokerEventBody,
  ): HostAgentReplayRecord<HostAgentEvent> {
    const minimumTimestamp = eventBody.type === 'session.created'
      ? eventBody.data.session.createdAt
      : 'turn' in eventBody.data
        ? eventBody.data.turn.updatedAt
        : 0
    const timestamp = Math.max(this.timestamp(), minimumTimestamp)
    const record = session.replay.appendWithId((eventId, sequence) => {
      const event = {
        schemaVersion: HOST_AGENT_API_SCHEMA_VERSION,
        eventId,
        sequence,
        timestamp,
        sessionId: session.snapshot.sessionId,
        ...eventBody,
      } as HostAgentEvent
      if (!isHostAgentEvent(event)) {
        throw new BrokerHttpError(STATIC_ERRORS.internal)
      }
      return Object.freeze(event)
    })
    for (const client of [...session.clients]) {
      this.writeSseRecord(session, client, record)
    }
    return record
  }

  private createSseClient(
    session: BrokerSessionRecord,
    request: IncomingMessage,
    response: ServerResponse,
  ): SseClient {
    const client = {} as SseClient
    const cleanup = (): void => this.closeSseClient(session, client, false)
    Object.assign(client, {
      request,
      response,
      onClose: cleanup,
      onError: cleanup,
      heartbeatCount: 0,
      closed: false,
    })
    request.once('close', client.onClose)
    response.once('close', client.onClose)
    response.once('error', client.onError)
    return client
  }

  private startHeartbeat(session: BrokerSessionRecord, client: SseClient): void {
    if (client.closed) return
    client.timer = setInterval(() => {
      if (client.closed || session.closed) {
        this.closeSseClient(session, client, false)
        return
      }
      client.heartbeatCount += 1
      const writable = client.response.write(': heartbeat\n\n')
      if (!writable) {
        this.closeSseClient(session, client, true)
        return
      }
      if (client.heartbeatCount >= this.maxHeartbeatsPerConnection) {
        client.response.end()
        this.closeSseClient(session, client, false)
      }
    }, this.heartbeatIntervalMs)
    client.timer.unref?.()
  }

  private writeSseRecord(
    session: BrokerSessionRecord,
    client: SseClient,
    record: HostAgentReplayRecord<HostAgentEvent>,
  ): boolean {
    if (client.closed || session.closed) return false
    const frame = `event: ${HOST_AGENT_SSE_EVENT_NAME}\nid: ${record.id}\ndata: ${record.encoded}\n\n`
    const writable = client.response.write(frame)
    if (!writable) {
      this.closeSseClient(session, client, true)
      return false
    }
    return true
  }

  private closeSseClient(
    session: BrokerSessionRecord,
    client: SseClient,
    destroy: boolean,
  ): void {
    if (client.closed) return
    client.closed = true
    if (client.timer) clearInterval(client.timer)
    client.request.removeListener('close', client.onClose)
    client.response.removeListener('close', client.onClose)
    client.response.removeListener('error', client.onError)
    session.clients.delete(client)
    if (destroy) client.response.destroy()
  }

  private disposeSession(session: BrokerSessionRecord): Promise<void> {
    if (session.disposePromise) return session.disposePromise
    session.closed = true
    for (const client of [...session.clients]) {
      if (!client.response.destroyed) client.response.end()
      this.closeSseClient(session, client, false)
    }
    session.replay.dispose()
    session.turns.clear()
    session.idempotency.clear()
    session.disposePromise = Promise.resolve().then(() => session.execution.dispose())
    return session.disposePromise
  }
}

function snapshotExecutionEvent(value: unknown): HostAgentExecutionEvent | null {
  const record = snapshotPlainRecord(value)
  if (!record) return null
  const type = record.get('type')
  switch (type) {
    case 'turn.started':
    case 'turn.completed':
    case 'turn.interrupted':
      return record.size === 1 ? { type } : null
    case 'message.delta':
    case 'reasoning.delta': {
      const delta = record.get('delta')
      return record.size === 2 && typeof delta === 'string'
        ? { type, delta }
        : null
    }
    case 'presentation.item': {
      const item = record.get('item')
      return record.size === 2 && item && typeof item === 'object'
        ? { type, item: item as AgentPresentationItem }
        : null
    }
    case 'turn.failed': {
      const retryable = record.get('retryable')
      if (record.size === 1) return { type }
      return record.size === 2 && typeof retryable === 'boolean'
        ? { type, retryable }
        : null
    }
    default:
      return null
  }
}

function snapshotPlainRecord(value: unknown): ReadonlyMap<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return null
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const keys = Reflect.ownKeys(descriptors)
  if (keys.some(key => typeof key !== 'string')) return null
  const record = new Map<string, unknown>()
  for (const key of keys) {
    if (typeof key !== 'string') return null
    const descriptor = descriptors[key]
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return null
    record.set(key, descriptor.value)
  }
  return record
}

function staticTurnFailure(retryable: boolean | undefined): HostAgentError {
  return Object.freeze({
    code: 'runtime_unavailable',
    message: 'The agent turn failed.',
    retryable: retryable === true,
  })
}

function isTerminalTurn(state: HostAgentTurnSnapshot['state']): boolean {
  return state === 'completed' || state === 'failed' || state === 'interrupted'
}

function isExecutionSession(value: unknown): value is HostAgentExecutionSession {
  return Boolean(value)
    && typeof value === 'object'
    && typeof (value as HostAgentExecutionSession).startTurn === 'function'
    && typeof (value as HostAgentExecutionSession).interrupt === 'function'
    && typeof (value as HostAgentExecutionSession).dispose === 'function'
}

async function disposeUnknownExecution(value: unknown): Promise<void> {
  if (!value || typeof value !== 'object') return
  const dispose = (value as { dispose?: unknown }).dispose
  if (typeof dispose !== 'function') return
  await Promise.resolve().then(() => dispose.call(value)).catch(() => undefined)
}

async function canonicalizeWorkspaceRoot(
  requestedRoot: string,
  allowedRoots: readonly string[],
): Promise<string> {
  try {
    const requestedStat = await lstat(requestedRoot)
    if (requestedStat.isSymbolicLink() || !requestedStat.isDirectory()) {
      throw new BrokerHttpError(STATIC_ERRORS.forbidden)
    }
    const canonical = await realpath(requestedRoot)
    const canonicalStat = await lstat(canonical)
    if (canonicalStat.isSymbolicLink() || !canonicalStat.isDirectory()) {
      throw new BrokerHttpError(STATIC_ERRORS.forbidden)
    }
    const allowed = allowedRoots.some(root => isEqualOrDescendant(canonical, root))
    if (!allowed) throw new BrokerHttpError(STATIC_ERRORS.forbidden)
    return canonical
  } catch (error) {
    if (error instanceof BrokerHttpError) throw error
    throw new BrokerHttpError(STATIC_ERRORS.forbidden)
  }
}

function isEqualOrDescendant(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  )
}

async function readJsonBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const contentType = singleHeader(request, 'content-type')
  if (contentType !== 'application/json' && contentType !== JSON_CONTENT_TYPE) {
    throw new BrokerHttpError(STATIC_ERRORS.badRequest)
  }
  if (optionalSingleHeader(request, 'content-encoding') !== undefined
    || optionalSingleHeader(request, 'expect') !== undefined) {
    throw new BrokerHttpError(STATIC_ERRORS.badRequest)
  }
  assertBodyFraming(request, maxBytes)
  const chunks: Buffer[] = []
  let bytes = 0
  try {
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buffer.byteLength
      if (bytes > maxBytes) {
        request.resume()
        throw new BrokerHttpError(STATIC_ERRORS.payloadTooLarge)
      }
      chunks.push(buffer)
    }
  } catch (error) {
    if (error instanceof BrokerHttpError) throw error
    throw new BrokerHttpError(STATIC_ERRORS.badRequest)
  }
  if (bytes === 0) throw new BrokerHttpError(STATIC_ERRORS.badRequest)

  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes))
  } catch {
    throw new BrokerHttpError(STATIC_ERRORS.badRequest)
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new BrokerHttpError(STATIC_ERRORS.badRequest)
  }
}

async function assertNoBody(request: IncomingMessage): Promise<void> {
  if (optionalSingleHeader(request, 'content-type') !== undefined
    || optionalSingleHeader(request, 'content-encoding') !== undefined
    || optionalSingleHeader(request, 'expect') !== undefined) {
    throw new BrokerHttpError(STATIC_ERRORS.badRequest)
  }
  assertBodyFraming(request, 0)
  let bytes = 0
  try {
    for await (const chunk of request) {
      bytes += Buffer.byteLength(chunk)
      if (bytes > 0) throw new BrokerHttpError(STATIC_ERRORS.badRequest)
    }
  } catch (error) {
    if (error instanceof BrokerHttpError) throw error
    throw new BrokerHttpError(STATIC_ERRORS.badRequest)
  }
}

function assertNoBodyFraming(request: IncomingMessage): void {
  if (optionalSingleHeader(request, 'content-type') !== undefined
    || optionalSingleHeader(request, 'content-encoding') !== undefined
    || optionalSingleHeader(request, 'expect') !== undefined) {
    throw new BrokerHttpError(STATIC_ERRORS.badRequest)
  }
  assertBodyFraming(request, 0)
}

function assertBodyFraming(request: IncomingMessage, maxBytes: number): void {
  const contentLength = optionalSingleHeader(request, 'content-length')
  const transferEncoding = optionalSingleHeader(request, 'transfer-encoding')
  if (contentLength !== undefined && transferEncoding !== undefined) {
    throw new BrokerHttpError(STATIC_ERRORS.badRequest)
  }
  if (contentLength !== undefined) {
    if (!/^(?:0|[1-9]\d*)$/.test(contentLength)) {
      throw new BrokerHttpError(STATIC_ERRORS.badRequest)
    }
    const length = Number(contentLength)
    if (!Number.isSafeInteger(length)) throw new BrokerHttpError(STATIC_ERRORS.badRequest)
    if (length > maxBytes) throw new BrokerHttpError(STATIC_ERRORS.payloadTooLarge)
    if (maxBytes === 0 && length !== 0) throw new BrokerHttpError(STATIC_ERRORS.badRequest)
  }
  if (transferEncoding !== undefined && transferEncoding.toLowerCase() !== 'chunked') {
    throw new BrokerHttpError(STATIC_ERRORS.badRequest)
  }
  if (maxBytes === 0 && transferEncoding !== undefined) {
    throw new BrokerHttpError(STATIC_ERRORS.badRequest)
  }
}

function parseSingleIdempotencyKey(request: IncomingMessage): string {
  const raw = singleHeader(request, HOST_AGENT_API_HEADERS.idempotencyKey)
  const parsed = parseHostAgentIdempotencyKey(raw)
  if (!parsed) throw new BrokerHttpError(STATIC_ERRORS.badRequest)
  return parsed
}

function parseOptionalLastEventId(request: IncomingMessage): string | undefined {
  const raw = optionalSingleHeader(request, HOST_AGENT_API_HEADERS.lastEventId)
  if (raw === undefined) return undefined
  const parsed = parseHostAgentLastEventId(raw)
  if (!parsed) throw new BrokerHttpError(STATIC_ERRORS.badRequest)
  return parsed
}

function singleHeader(request: IncomingMessage, name: string): string {
  const values = rawHeaderValues(request, name)
  if (values.length !== 1) throw new BrokerHttpError(STATIC_ERRORS.badRequest)
  return values[0]!
}

function optionalSingleHeader(request: IncomingMessage, name: string): string | undefined {
  const values = rawHeaderValues(request, name)
  if (values.length > 1) throw new BrokerHttpError(STATIC_ERRORS.badRequest)
  return values[0]
}

function rawHeaderValues(request: IncomingMessage, name: string): string[] {
  const expected = name.toLowerCase()
  const values: string[] = []
  for (let index = 0; index < request.rawHeaders.length; index += 2) {
    if (request.rawHeaders[index]?.toLowerCase() === expected) {
      values.push(request.rawHeaders[index + 1] ?? '')
    }
  }
  return values
}

function sendJson<T>(
  response: ServerResponse,
  status: number,
  body: T,
  guard: (value: unknown) => value is T,
): void {
  if (!guard(body)) throw new BrokerHttpError(STATIC_ERRORS.internal)
  const encoded = JSON.stringify(body)
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': JSON_CONTENT_TYPE,
    'Content-Length': Buffer.byteLength(encoded, 'utf8'),
  })
  response.end(encoded)
}

function sendError(response: ServerResponse, detail: StaticError): void {
  const body: HostAgentErrorResponse = Object.freeze({
    schemaVersion: HOST_AGENT_API_SCHEMA_VERSION,
    error: Object.freeze({
      code: detail.code,
      message: detail.message,
      retryable: detail.retryable,
    }),
  })
  if (!isHostAgentErrorResponse(body)) {
    response.destroy()
    return
  }
  const encoded = JSON.stringify(body)
  response.writeHead(detail.status, {
    ...SECURITY_HEADERS,
    'Content-Type': JSON_CONTENT_TYPE,
    'Content-Length': Buffer.byteLength(encoded, 'utf8'),
  })
  response.end(encoded)
}

function sendNoContent(response: ServerResponse): void {
  response.writeHead(204, SECURITY_HEADERS)
  response.end()
}

function isBrokerId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= HOST_AGENT_API_LIMITS.maxIdLength
    && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
}

function boundedInteger(
  value: number,
  name: string,
  minimum: number,
  maximum: number,
): number {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(`${name} must be an integer between ${minimum} and ${maximum}`)
  }
  return value
}

function closeNodeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve()
  return new Promise((resolve, reject) => {
    server.close(error => {
      if (error) reject(error)
      else resolve()
    })
  })
}
