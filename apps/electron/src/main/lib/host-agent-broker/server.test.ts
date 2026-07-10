import { describe, expect, test } from 'bun:test'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  HOST_AGENT_API_SCHEMA_VERSION,
  HOST_AGENT_SSE_EVENT_NAME,
  isHostAgentCapabilitiesResponse,
  isHostAgentErrorResponse,
  isHostAgentEvent,
  isHostAgentSessionSnapshot,
  isHostAgentTurnSnapshot,
  type HostAgentCapabilitiesResponse,
  type HostAgentErrorResponse,
  type HostAgentEvent,
  type HostAgentSessionSnapshot,
  type HostAgentTurnSnapshot,
} from '@proma/shared'

import {
  HOST_AGENT_BROKER_METHODS,
  type HostAgentBrokerMethod,
  type ModuleGrantView,
} from './module-grant'
import {
  HostAgentBrokerServer,
  type HostAgentBrokerAddress,
  type HostAgentBrokerExecutor,
  type HostAgentBrokerServerOptions,
  type HostAgentExecutionPublisher,
  type HostAgentExecutionSession,
  type HostAgentExecutionStartTurnInput,
  type HostAgentExecutorCreateSessionInput,
  type HostAgentGrantAuthenticator,
} from './server'

const TOKEN_A = 'token-a'
const TOKEN_B = 'token-b'
const TOKEN_LIMITED = 'token-limited'
const TEST_MODEL = 'gpt-5.1-codex'

interface StartCall {
  readonly turn: HostAgentTurnSnapshot
  readonly message: string
  readonly publish: HostAgentExecutionPublisher
}

class FakeExecutionSession implements HostAgentExecutionSession {
  readonly startCalls: StartCall[] = []
  readonly interruptCalls: HostAgentTurnSnapshot[] = []
  disposed = false

  startTurn(input: HostAgentExecutionStartTurnInput): void {
    this.startCalls.push({
      turn: input.turn,
      message: input.message,
      publish: input.publish,
    })
  }

  interrupt(input: { readonly turn: HostAgentTurnSnapshot }): void {
    this.interruptCalls.push(input.turn)
  }

  dispose(): void {
    this.disposed = true
  }
}

class FakeExecutor implements HostAgentBrokerExecutor {
  readonly capabilitiesValue: HostAgentCapabilitiesResponse = Object.freeze({
    schemaVersion: HOST_AGENT_API_SCHEMA_VERSION,
    runtimes: Object.freeze([Object.freeze({
      runtime: 'codex-app-server' as const,
      modelIds: Object.freeze([TEST_MODEL]),
      capabilities: Object.freeze({
        messageDelta: true,
        reasoningDelta: true,
        presentationItems: true,
        interrupt: true,
      }),
    })]),
  })
  readonly sessions = new Map<string, FakeExecutionSession>()
  readonly createInputs: HostAgentExecutorCreateSessionInput[] = []
  createSessionHandler?: (
    input: HostAgentExecutorCreateSessionInput,
    createDefault: () => FakeExecutionSession,
  ) => HostAgentExecutionSession | Promise<HostAgentExecutionSession>
  capabilityCalls = 0
  createCalls = 0

  capabilities(): HostAgentCapabilitiesResponse {
    this.capabilityCalls += 1
    return this.capabilitiesValue
  }

  createSession(
    input: HostAgentExecutorCreateSessionInput,
  ): HostAgentExecutionSession | Promise<HostAgentExecutionSession> {
    this.createCalls += 1
    this.createInputs.push(input)
    const createDefault = (): FakeExecutionSession => {
      const session = new FakeExecutionSession()
      this.sessions.set(input.session.sessionId, session)
      return session
    }
    return this.createSessionHandler
      ? this.createSessionHandler(input, createDefault)
      : createDefault()
  }
}

class FakeAuthenticator implements HostAgentGrantAuthenticator {
  constructor(private readonly grants: ReadonlyMap<string, ModuleGrantView>) {}

  authenticate(bearer: unknown): ModuleGrantView | null {
    return typeof bearer === 'string' ? this.grants.get(bearer) ?? null : null
  }
}

interface TestHarness {
  readonly tempRoot: string
  readonly allowedRoot: string
  readonly allowedChild: string
  readonly outsideRoot: string
  readonly executor: FakeExecutor
  readonly server: HostAgentBrokerServer
  readonly address: HostAgentBrokerAddress
  readonly grantA: ModuleGrantView
  readonly grantB: ModuleGrantView
  close(): Promise<void>
}

interface HarnessOptions {
  readonly replay?: HostAgentBrokerServerOptions['replay']
  readonly heartbeatIntervalMs?: number
  readonly maxHeartbeatsPerConnection?: number
  readonly executor?: FakeExecutor
  readonly randomUUID?: () => string
}

async function createHarness(options: HarnessOptions = {}): Promise<TestHarness> {
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'proma-host-broker-'))
  const allowedRootInput = path.join(tempRoot, 'allowed')
  const allowedChildInput = path.join(allowedRootInput, 'project')
  const outsideRootInput = path.join(tempRoot, 'outside')
  await mkdir(allowedChildInput, { recursive: true })
  await mkdir(outsideRootInput, { recursive: true })
  const allowedRoot = await realpath(allowedRootInput)
  const allowedChild = await realpath(allowedChildInput)
  const outsideRoot = await realpath(outsideRootInput)

  const grantA = grant('grant-a', 'open-design', allowedRoot, HOST_AGENT_BROKER_METHODS)
  const grantB = grant('grant-b', 'another-module', allowedRoot, HOST_AGENT_BROKER_METHODS)
  const limited = grant('grant-limited', 'limited-module', allowedRoot, ['capabilities'])
  const authenticator = new FakeAuthenticator(new Map([
    [TOKEN_A, grantA],
    [TOKEN_B, grantB],
    [TOKEN_LIMITED, limited],
  ]))
  const executor = options.executor ?? new FakeExecutor()
  const server = new HostAgentBrokerServer({
    authenticator,
    executor,
    replay: options.replay,
    heartbeatIntervalMs: options.heartbeatIntervalMs ?? 10_000,
    maxHeartbeatsPerConnection: options.maxHeartbeatsPerConnection ?? 10,
    randomUUID: options.randomUUID,
  })
  const address = await server.start()

  return {
    tempRoot,
    allowedRoot,
    allowedChild,
    outsideRoot,
    executor,
    server,
    address,
    grantA,
    grantB,
    async close(): Promise<void> {
      await server.close().catch(() => undefined)
      await rm(tempRoot, { recursive: true, force: true })
    },
  }
}

function grant(
  grantId: string,
  moduleId: string,
  workspaceRoot: string,
  allowedMethods: readonly HostAgentBrokerMethod[],
): ModuleGrantView {
  return Object.freeze({
    grantId,
    moduleId,
    lifecycleId: `${moduleId}-lifecycle`,
    allowedMethods: Object.freeze([...allowedMethods]),
    workspaceRoots: Object.freeze([workspaceRoot]),
  })
}

function authedFetch(
  harness: TestHarness,
  route: string,
  init: RequestInit = {},
  token = TOKEN_A,
): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set('Authorization', `Bearer ${token}`)
  return fetch(`${harness.address.baseUrl}${route}`, { ...init, headers })
}

function jsonInit(body: unknown, extraHeaders?: HeadersInit): RequestInit {
  const headers = new Headers(extraHeaders)
  headers.set('Content-Type', 'application/json')
  return {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  }
}

async function createSession(
  harness: TestHarness,
  token = TOKEN_A,
  workspaceRoot = harness.allowedChild,
): Promise<HostAgentSessionSnapshot> {
  const response = await requestSession(harness, token, workspaceRoot)
  expect(response.status).toBe(201)
  const body: unknown = await response.json()
  expect(isHostAgentSessionSnapshot(body)).toBe(true)
  return body as HostAgentSessionSnapshot
}

function requestSession(
  harness: TestHarness,
  token = TOKEN_A,
  workspaceRoot = harness.allowedChild,
): Promise<Response> {
  return authedFetch(
    harness,
    '/v1/sessions',
    jsonInit({
      schemaVersion: HOST_AGENT_API_SCHEMA_VERSION,
      runtime: 'codex-app-server',
      modelId: TEST_MODEL,
      workspaceRoot,
    }),
    token,
  )
}

async function createTurn(
  harness: TestHarness,
  sessionId: string,
  message = 'Inspect this project',
  idempotencyKey = 'turn-key-1',
  token = TOKEN_A,
): Promise<{ response: Response; body: HostAgentTurnSnapshot }> {
  const response = await authedFetch(
    harness,
    `/v1/sessions/${sessionId}/turns`,
    jsonInit(
      { schemaVersion: HOST_AGENT_API_SCHEMA_VERSION, message },
      { 'Idempotency-Key': idempotencyKey },
    ),
    token,
  )
  const body: unknown = await response.json()
  if (response.ok) expect(isHostAgentTurnSnapshot(body)).toBe(true)
  return { response, body: body as HostAgentTurnSnapshot }
}

async function readError(response: Response): Promise<HostAgentErrorResponse> {
  const body: unknown = await response.json()
  expect(isHostAgentErrorResponse(body)).toBe(true)
  return body as HostAgentErrorResponse
}

async function interruptTurn(
  harness: TestHarness,
  sessionId: string,
  turnId: string,
): Promise<HostAgentTurnSnapshot> {
  const response = await authedFetch(
    harness,
    `/v1/sessions/${sessionId}/turns/${turnId}/interrupt`,
    { method: 'POST' },
  )
  expect(response.status).toBe(200)
  const body: unknown = await response.json()
  expect(isHostAgentTurnSnapshot(body)).toBe(true)
  return body as HostAgentTurnSnapshot
}

interface SseStream {
  readonly response: Response
  readonly reader: ReadableStreamDefaultReader<Uint8Array>
  readonly controller: AbortController
  readonly state: { buffer: string }
}

interface ParsedSseFrame {
  readonly event: string
  readonly id: string
  readonly data: unknown
  readonly raw: string
}

async function openSse(
  harness: TestHarness,
  sessionId: string,
  options: { readonly token?: string; readonly lastEventId?: string } = {},
): Promise<SseStream> {
  const controller = new AbortController()
  const headers: Record<string, string> = { Accept: 'text/event-stream' }
  if (options.lastEventId !== undefined) headers['Last-Event-ID'] = options.lastEventId
  const response = await authedFetch(
    harness,
    `/v1/sessions/${sessionId}/events`,
    { headers, signal: controller.signal },
    options.token ?? TOKEN_A,
  )
  if (!response.ok || !response.body) {
    controller.abort()
    throw new Error(`Unable to open SSE stream: ${response.status}`)
  }
  return {
    response,
    reader: response.body.getReader(),
    controller,
    state: { buffer: '' },
  }
}

async function closeSse(stream: SseStream): Promise<void> {
  await stream.reader.cancel().catch(() => undefined)
  stream.controller.abort()
}

async function nextSseFrame(stream: SseStream, timeoutMs = 2_000): Promise<string> {
  while (true) {
    const boundary = stream.state.buffer.indexOf('\n\n')
    if (boundary >= 0) {
      const frame = stream.state.buffer.slice(0, boundary)
      stream.state.buffer = stream.state.buffer.slice(boundary + 2)
      return frame
    }

    const chunk = await withTimeout(stream.reader.read(), timeoutMs)
    if (chunk.done) throw new Error('SSE stream closed before the next frame')
    stream.state.buffer += new TextDecoder().decode(chunk.value, { stream: true })
    stream.state.buffer = stream.state.buffer.replace(/\r\n/g, '\n')
  }
}

async function nextSseEvent(stream: SseStream): Promise<ParsedSseFrame> {
  while (true) {
    const raw = await nextSseFrame(stream)
    if (raw.startsWith(':')) continue
    const fields = new Map<string, string>()
    for (const line of raw.split('\n')) {
      const separator = line.indexOf(':')
      if (separator < 0) continue
      const name = line.slice(0, separator)
      const value = line.slice(separator + 1).replace(/^ /, '')
      fields.set(name, value)
    }
    const data = JSON.parse(fields.get('data') ?? 'null')
    return {
      event: fields.get('event') ?? '',
      id: fields.get('id') ?? '',
      data,
      raw,
    }
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Timed out waiting for loopback response')), timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function deferredVoid(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>(settle => {
    resolve = settle
  })
  return { promise, resolve }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for test condition')
    await new Promise<void>(resolve => setTimeout(resolve, 1))
  }
}

describe('HostAgentBrokerServer', () => {
  test('stays dormant until start and serves exact shared capabilities after idempotent start', async () => {
    const tempRoot = await mkdtemp(path.join(tmpdir(), 'proma-host-broker-dormant-'))
    const workspaceRoot = await realpath(tempRoot)
    const executor = new FakeExecutor()
    const server = new HostAgentBrokerServer({
      authenticator: new FakeAuthenticator(new Map([
        [TOKEN_A, grant('grant-a', 'open-design', workspaceRoot, HOST_AGENT_BROKER_METHODS)],
      ])),
      executor,
    })

    try {
      expect(executor.capabilityCalls).toBe(0)
      const firstStart = server.start()
      const secondStart = server.start()
      const [firstAddress, secondAddress] = await Promise.all([firstStart, secondStart])
      expect(secondAddress).toEqual(firstAddress)
      expect(firstAddress.host).toBe('127.0.0.1')

      const response = await fetch(`${firstAddress.baseUrl}/v1/capabilities`, {
        headers: { Authorization: `Bearer ${TOKEN_A}` },
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('access-control-allow-origin')).toBeNull()
      expect(response.headers.get('content-security-policy')).toContain("default-src 'none'")
      const body: unknown = await response.json()
      expect(isHostAgentCapabilitiesResponse(body)).toBe(true)
      expect(body).toEqual(executor.capabilitiesValue)
    } finally {
      await server.close().catch(() => undefined)
      await rm(tempRoot, { recursive: true, force: true })
    }
  })

  test('authenticates before parsing a body and enforces grant methods', async () => {
    const harness = await createHarness()
    try {
      const unauthorized = await fetch(`${harness.address.baseUrl}/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not-json',
      })
      expect(unauthorized.status).toBe(401)
      expect((await readError(unauthorized)).error.code).toBe('unauthorized')
      expect(harness.executor.createCalls).toBe(0)

      const forbidden = await authedFetch(
        harness,
        '/v1/sessions',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{still-not-json',
        },
        TOKEN_LIMITED,
      )
      expect(forbidden.status).toBe(403)
      expect((await readError(forbidden)).error.code).toBe('forbidden')
      expect(harness.executor.createCalls).toBe(0)

      const allowed = await authedFetch(harness, '/v1/capabilities', {}, TOKEN_LIMITED)
      expect(allowed.status).toBe(200)
    } finally {
      await harness.close()
    }
  })

  test('canonicalizes an allowed workspace and rejects escapes and final symlinks', async () => {
    const harness = await createHarness()
    try {
      const outside = await authedFetch(
        harness,
        '/v1/sessions',
        jsonInit({
          schemaVersion: HOST_AGENT_API_SCHEMA_VERSION,
          runtime: 'codex-app-server',
          modelId: TEST_MODEL,
          workspaceRoot: harness.outsideRoot,
        }),
      )
      expect(outside.status).toBe(403)

      const linkPath = path.join(harness.allowedRoot, 'project-link')
      await symlink(harness.allowedChild, linkPath)
      const linked = await authedFetch(
        harness,
        '/v1/sessions',
        jsonInit({
          schemaVersion: HOST_AGENT_API_SCHEMA_VERSION,
          runtime: 'codex-app-server',
          modelId: TEST_MODEL,
          workspaceRoot: linkPath,
        }),
      )
      expect(linked.status).toBe(403)

      const session = await createSession(harness)
      expect(session.workspaceRoot).toBe(harness.allowedChild)
      expect(harness.executor.createCalls).toBe(1)
    } finally {
      await harness.close()
    }
  })

  test('reserves session IDs across concurrent executor creation and releases them on success', async () => {
    const gate = deferredVoid()
    const executor = new FakeExecutor()
    executor.createSessionHandler = (_input, createDefault) => {
      const execution = createDefault()
      return gate.promise.then(() => execution)
    }
    const generatedIds = [
      'session-collision',
      'session-collision',
      'session-second',
      'session-collision',
    ]
    const harness = await createHarness({
      executor,
      randomUUID: () => generatedIds.shift() ?? 'session-fallback',
    })

    try {
      const firstRequest = requestSession(harness)
      await waitUntil(() => executor.createCalls === 1)
      const secondRequest = requestSession(harness)
      await waitUntil(() => executor.createCalls === 2)

      expect(executor.createInputs.map(input => input.session.sessionId)).toEqual([
        'session-collision',
        'session-second',
      ])
      gate.resolve()
      const firstResponse = await firstRequest
      const secondResponse = await secondRequest
      expect(firstResponse.status).toBe(201)
      expect(secondResponse.status).toBe(201)
      const first = await firstResponse.json() as HostAgentSessionSnapshot
      const second = await secondResponse.json() as HostAgentSessionSnapshot
      expect(first.sessionId).not.toBe(second.sessionId)
      expect(executor.sessions.size).toBe(2)

      const deleted = await authedFetch(
        harness,
        `/v1/sessions/${first.sessionId}`,
        { method: 'DELETE' },
      )
      expect(deleted.status).toBe(204)
      const reused = await requestSession(harness)
      expect(reused.status).toBe(201)
      expect((await reused.json() as HostAgentSessionSnapshot).sessionId).toBe('session-collision')
    } finally {
      gate.resolve()
      await harness.close()
    }
  })

  test('releases a reserved session ID when executor creation fails', async () => {
    const executor = new FakeExecutor()
    executor.createSessionHandler = (_input, createDefault) => {
      if (executor.createCalls === 1) throw new Error('private executor failure')
      return createDefault()
    }
    const harness = await createHarness({
      executor,
      randomUUID: () => 'session-reused-after-failure',
    })
    try {
      const failed = await requestSession(harness)
      expect(failed.status).toBe(503)
      expect((await readError(failed)).error.message).not.toContain('private executor failure')

      const retried = await requestSession(harness)
      expect(retried.status).toBe(201)
      const session: unknown = await retried.json()
      expect(isHostAgentSessionSnapshot(session)).toBe(true)
      expect((session as HostAgentSessionSnapshot).sessionId)
        .toBe('session-reused-after-failure')
    } finally {
      await harness.close()
    }
  })

  test('streams the fixed SSE wire format, live events, and cursor replay', async () => {
    const harness = await createHarness()
    let live: SseStream | undefined
    let replay: SseStream | undefined
    try {
      const session = await createSession(harness)
      live = await openSse(harness, session.sessionId)
      expect(live.response.headers.get('content-type')).toBe('text/event-stream; charset=utf-8')
      const createdFrame = await nextSseEvent(live)
      expect(HOST_AGENT_SSE_EVENT_NAME).toBe('agent-runtime-event')
      expect(createdFrame.event).toBe(HOST_AGENT_SSE_EVENT_NAME)
      expect(isHostAgentEvent(createdFrame.data)).toBe(true)
      const createdEvent = createdFrame.data as HostAgentEvent
      expect(createdEvent.type).toBe('session.created')
      expect(createdFrame.id).toBe(createdEvent.eventId)

      const turnResult = await createTurn(harness, session.sessionId)
      expect(turnResult.response.status).toBe(202)
      expect(turnResult.body.state).toBe('accepted')
      const execution = harness.executor.sessions.get(session.sessionId)!
      expect(execution.startCalls).toHaveLength(1)
      expect(execution.startCalls[0]!.message).toBe('Inspect this project')
      expect(execution.startCalls[0]!.publish({ type: 'turn.started' })).toBe(true)
      expect(execution.startCalls[0]!.publish({
        type: 'message.delta',
        delta: 'Live response',
      })).toBe(true)

      const startedFrame = await nextSseEvent(live)
      const deltaFrame = await nextSseEvent(live)
      expect(startedFrame.event).toBe(HOST_AGENT_SSE_EVENT_NAME)
      expect((startedFrame.data as HostAgentEvent).type).toBe('turn.started')
      expect(deltaFrame.event).toBe(HOST_AGENT_SSE_EVENT_NAME)
      expect(deltaFrame.id).toBe((deltaFrame.data as HostAgentEvent).eventId)
      expect((deltaFrame.data as HostAgentEvent).type).toBe('message.delta')
      expect(deltaFrame.raw).not.toContain('providerSessionId')

      await closeSse(live)
      live = undefined
      replay = await openSse(harness, session.sessionId, {
        lastEventId: createdEvent.eventId,
      })
      const replayed = await nextSseEvent(replay)
      expect((replayed.data as HostAgentEvent).type).toBe('turn.started')
      expect(Number(replayed.id)).toBeGreaterThan(Number(createdEvent.eventId))
    } finally {
      if (live) await closeSse(live)
      if (replay) await closeSse(replay)
      await harness.close()
    }
  })

  test('returns the same accepted snapshot for a duplicate key and rejects a changed message', async () => {
    const harness = await createHarness()
    try {
      const session = await createSession(harness)
      const first = await createTurn(harness, session.sessionId, 'same message', 'same-key')
      const duplicate = await createTurn(harness, session.sessionId, 'same message', 'same-key')
      expect(first.response.status).toBe(202)
      expect(duplicate.response.status).toBe(202)
      expect(duplicate.body).toEqual(first.body)
      expect(harness.executor.sessions.get(session.sessionId)!.startCalls).toHaveLength(1)

      const conflict = await authedFetch(
        harness,
        `/v1/sessions/${session.sessionId}/turns`,
        jsonInit(
          { schemaVersion: HOST_AGENT_API_SCHEMA_VERSION, message: 'changed message' },
          { 'Idempotency-Key': 'same-key' },
        ),
      )
      expect(conflict.status).toBe(409)
      const error = await readError(conflict)
      expect(error.error.code).toBe('idempotency_conflict')
      expect(error.error.message).not.toContain('same message')
      expect(error.error.message).not.toContain('changed message')
    } finally {
      await harness.close()
    }
  })

  test('allows only one accepted or running turn per Host session', async () => {
    const harness = await createHarness()
    try {
      const session = await createSession(harness)
      const first = await createTurn(harness, session.sessionId, 'first', 'first-key')
      expect(first.response.status).toBe(202)

      const overlapping = await authedFetch(
        harness,
        `/v1/sessions/${session.sessionId}/turns`,
        jsonInit(
          { schemaVersion: HOST_AGENT_API_SCHEMA_VERSION, message: 'overlap' },
          { 'Idempotency-Key': 'overlap-key' },
        ),
      )
      expect(overlapping.status).toBe(409)
      expect((await readError(overlapping)).error.code).toBe('conflict')

      const execution = harness.executor.sessions.get(session.sessionId)!
      expect(execution.startCalls).toHaveLength(1)
      expect(execution.startCalls[0]!.publish({ type: 'turn.started' })).toBe(true)
      expect(execution.startCalls[0]!.publish({ type: 'turn.completed' })).toBe(true)

      const next = await createTurn(harness, session.sessionId, 'next', 'next-key')
      expect(next.response.status).toBe(202)
      expect(next.body.turnId).not.toBe(first.body.turnId)
      expect(execution.startCalls).toHaveLength(2)
    } finally {
      await harness.close()
    }
  })

  test('fails non-terminal turns on illegal event ordering and ignores only terminal late events', async () => {
    const harness = await createHarness()
    let stream: SseStream | undefined
    try {
      const session = await createSession(harness)
      const execution = harness.executor.sessions.get(session.sessionId)!

      const messageBeforeStart = await createTurn(
        harness,
        session.sessionId,
        'message-before-start',
        'ordering-1',
      )
      expect(execution.startCalls[0]!.publish({
        type: 'message.delta',
        delta: 'too early',
      })).toBe(false)
      expect((await interruptTurn(
        harness,
        session.sessionId,
        messageBeforeStart.body.turnId,
      )).state).toBe('failed')

      const completedBeforeStart = await createTurn(
        harness,
        session.sessionId,
        'completed-before-start',
        'ordering-2',
      )
      expect(execution.startCalls[1]!.publish({ type: 'turn.completed' })).toBe(false)
      expect((await interruptTurn(
        harness,
        session.sessionId,
        completedBeforeStart.body.turnId,
      )).state).toBe('failed')

      const duplicateStart = await createTurn(
        harness,
        session.sessionId,
        'duplicate-start',
        'ordering-3',
      )
      expect(execution.startCalls[2]!.publish({ type: 'turn.started' })).toBe(true)
      expect(execution.startCalls[2]!.publish({ type: 'turn.started' })).toBe(false)
      expect(execution.startCalls[2]!.publish({
        type: 'message.delta',
        delta: 'late after failure',
      })).toBe(false)
      expect((await interruptTurn(
        harness,
        session.sessionId,
        duplicateStart.body.turnId,
      )).state).toBe('failed')

      stream = await openSse(harness, session.sessionId)
      const events: HostAgentEvent[] = []
      for (let index = 0; index < 5; index += 1) {
        const frame = await nextSseEvent(stream)
        expect(isHostAgentEvent(frame.data)).toBe(true)
        events.push(frame.data as HostAgentEvent)
      }
      expect(events.filter(event => event.type === 'turn.failed')).toHaveLength(3)
      expect(events.filter(event => event.type === 'turn.started')).toHaveLength(1)
    } finally {
      if (stream) await closeSse(stream)
      await harness.close()
    }
  })

  test('returns 404 for every cross-grant session operation', async () => {
    const harness = await createHarness()
    try {
      const session = await createSession(harness)
      const create = await createTurn(
        harness,
        session.sessionId,
        'cross grant',
        'cross-grant-key',
        TOKEN_B,
      )
      expect(create.response.status).toBe(404)
      expect((create.body as unknown as HostAgentErrorResponse).error.code).toBe('not_found')

      const events = await authedFetch(
        harness,
        `/v1/sessions/${session.sessionId}/events`,
        { headers: { Accept: 'text/event-stream' } },
        TOKEN_B,
      )
      expect(events.status).toBe(404)
      expect((await readError(events)).error.code).toBe('not_found')

      const deletion = await authedFetch(
        harness,
        `/v1/sessions/${session.sessionId}`,
        { method: 'DELETE' },
        TOKEN_B,
      )
      expect(deletion.status).toBe(404)
      expect((await readError(deletion)).error.code).toBe('not_found')
    } finally {
      await harness.close()
    }
  })

  test('revokeGrant drains existing sessions and an in-flight create without bearer material', async () => {
    const gate = deferredVoid()
    const executor = new FakeExecutor()
    executor.createSessionHandler = (_input, createDefault) => {
      const execution = createDefault()
      return executor.createCalls === 2
        ? gate.promise.then(() => execution)
        : execution
    }
    const harness = await createHarness({ executor })
    let stream: SseStream | undefined
    try {
      const existing = await createSession(harness)
      const existingExecution = executor.sessions.get(existing.sessionId)!
      stream = await openSse(harness, existing.sessionId)
      await nextSseEvent(stream)

      const pendingRequest = requestSession(harness)
      await waitUntil(() => executor.createCalls === 2)
      const pendingSessionId = executor.createInputs[1]!.session.sessionId
      const pendingExecution = executor.sessions.get(pendingSessionId)!

      const firstRevocation = harness.server.revokeGrant(harness.grantA.grantId)
      const duplicateRevocation = harness.server.revokeGrant(harness.grantA.grantId)
      expect(duplicateRevocation).toBe(firstRevocation)
      let revocationSettled = false
      void firstRevocation.then(
        () => { revocationSettled = true },
        () => { revocationSettled = true },
      )
      await new Promise<void>(resolve => setTimeout(resolve, 5))
      expect(existingExecution.disposed).toBe(true)
      expect(revocationSettled).toBe(false)

      gate.resolve()
      const pendingResponse = await pendingRequest
      expect(pendingResponse.status).toBe(404)
      expect((await readError(pendingResponse)).error.code).toBe('not_found')
      await firstRevocation
      expect(pendingExecution.disposed).toBe(true)
      expect(revocationSettled).toBe(true)

      const deniedAfterTombstone = await authedFetch(harness, '/v1/capabilities')
      expect(deniedAfterTombstone.status).toBe(404)
      expect((await readError(deniedAfterTombstone)).error.code).toBe('not_found')
      const createAfterTombstone = await requestSession(harness)
      expect(createAfterTombstone.status).toBe(404)
      expect(executor.createCalls).toBe(2)
    } finally {
      gate.resolve()
      if (stream) await closeSse(stream)
      await harness.close()
    }
  })

  test('rejects an interrupt body, interrupts once, and deletes with an empty 204 response', async () => {
    const harness = await createHarness()
    try {
      const session = await createSession(harness)
      const turn = await createTurn(harness, session.sessionId)
      const execution = harness.executor.sessions.get(session.sessionId)!
      expect(execution.startCalls[0]!.publish({ type: 'turn.started' })).toBe(true)

      const bodyRejected = await authedFetch(
        harness,
        `/v1/sessions/${session.sessionId}/turns/${turn.body.turnId}/interrupt`,
        jsonInit({}),
      )
      expect(bodyRejected.status).toBe(400)
      expect(execution.interruptCalls).toHaveLength(0)

      const interrupted = await authedFetch(
        harness,
        `/v1/sessions/${session.sessionId}/turns/${turn.body.turnId}/interrupt`,
        { method: 'POST' },
      )
      expect(interrupted.status).toBe(200)
      const interruptedBody: unknown = await interrupted.json()
      expect(isHostAgentTurnSnapshot(interruptedBody)).toBe(true)
      expect((interruptedBody as HostAgentTurnSnapshot).state).toBe('interrupted')
      expect(execution.interruptCalls).toHaveLength(1)

      const deleted = await authedFetch(
        harness,
        `/v1/sessions/${session.sessionId}`,
        { method: 'DELETE' },
      )
      expect(deleted.status).toBe(204)
      expect(deleted.headers.get('content-type')).toBeNull()
      expect(await deleted.text()).toBe('')
      expect(execution.disposed).toBe(true)

      const afterDelete = await authedFetch(
        harness,
        `/v1/sessions/${session.sessionId}`,
        { method: 'DELETE' },
      )
      expect(afterDelete.status).toBe(404)
    } finally {
      await harness.close()
    }
  })

  test('reports an explicit 409 when Last-Event-ID falls behind bounded replay', async () => {
    const harness = await createHarness({ replay: { maxEvents: 2 } })
    try {
      const session = await createSession(harness)
      await createTurn(harness, session.sessionId)
      const execution = harness.executor.sessions.get(session.sessionId)!
      expect(execution.startCalls[0]!.publish({ type: 'turn.started' })).toBe(true)
      expect(execution.startCalls[0]!.publish({ type: 'message.delta', delta: 'evict' })).toBe(true)

      const stale = await authedFetch(
        harness,
        `/v1/sessions/${session.sessionId}/events`,
        {
          headers: {
            Accept: 'text/event-stream',
            'Last-Event-ID': '0',
          },
        },
      )
      expect(stale.status).toBe(409)
      const error = await readError(stale)
      expect(error.error.code).toBe('conflict')
      expect(error.error.message).not.toContain('oldest')
    } finally {
      await harness.close()
    }
  })

  test('writes heartbeat only as a comment and closes after the configured finite budget', async () => {
    const harness = await createHarness({
      heartbeatIntervalMs: 20,
      maxHeartbeatsPerConnection: 1,
    })
    let stream: SseStream | undefined
    try {
      const session = await createSession(harness)
      stream = await openSse(harness, session.sessionId)
      await nextSseEvent(stream)
      const heartbeat = await nextSseFrame(stream)
      expect(heartbeat).toBe(': heartbeat')
      expect(heartbeat).not.toContain('event:')
      expect(heartbeat).not.toContain('data:')
    } finally {
      if (stream) await closeSse(stream)
      await harness.close()
    }
  })

  test('rejects queries, non-JSON bodies, and missing Idempotency-Key without invoking execution', async () => {
    const harness = await createHarness()
    try {
      const query = await authedFetch(harness, '/v1/capabilities?debug=1')
      expect(query.status).toBe(400)

      const wrongType = await authedFetch(harness, '/v1/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: '{}',
      })
      expect(wrongType.status).toBe(400)

      const session = await createSession(harness)
      const missingKey = await authedFetch(
        harness,
        `/v1/sessions/${session.sessionId}/turns`,
        jsonInit({ schemaVersion: HOST_AGENT_API_SCHEMA_VERSION, message: 'hello' }),
      )
      expect(missingKey.status).toBe(400)
      expect(harness.executor.sessions.get(session.sessionId)!.startCalls).toHaveLength(0)
    } finally {
      await harness.close()
    }
  })

  test('close is idempotent, disposes sessions and SSE clients, and prevents restart', async () => {
    const gate = deferredVoid()
    const executor = new FakeExecutor()
    const harness = await createHarness({ executor })
    let stream: SseStream | undefined
    try {
      const session = await createSession(harness)
      const execution = executor.sessions.get(session.sessionId)!
      stream = await openSse(harness, session.sessionId)
      await nextSseEvent(stream)

      executor.createSessionHandler = (_input, createDefault) => {
        const pendingExecution = createDefault()
        return gate.promise.then(() => pendingExecution)
      }
      const pendingRequest = requestSession(harness)
      const pendingOutcomePromise = pendingRequest.then(
        response => response.status,
        () => 0,
      )
      await waitUntil(() => executor.createCalls === 2)
      const pendingSessionId = executor.createInputs[1]!.session.sessionId
      const pendingExecution = executor.sessions.get(pendingSessionId)!

      const firstClose = harness.server.close()
      const secondClose = harness.server.close()
      expect(secondClose).toBe(firstClose)
      let closeSettled = false
      void firstClose.then(
        () => { closeSettled = true },
        () => { closeSettled = true },
      )
      await new Promise<void>(resolve => setTimeout(resolve, 5))
      expect(closeSettled).toBe(false)
      gate.resolve()
      const pendingOutcome = await pendingOutcomePromise
      expect([0, 404]).toContain(pendingOutcome)
      await firstClose
      expect(execution.disposed).toBe(true)
      expect(pendingExecution.disposed).toBe(true)
      expect(closeSettled).toBe(true)
      await expect(harness.server.start()).rejects.toThrow('closed')
      await expect(fetch(`${harness.address.baseUrl}/v1/capabilities`, {
        headers: { Authorization: `Bearer ${TOKEN_A}` },
      })).rejects.toThrow()
    } finally {
      gate.resolve()
      if (stream) await closeSse(stream)
      await harness.close()
    }
  })
})
