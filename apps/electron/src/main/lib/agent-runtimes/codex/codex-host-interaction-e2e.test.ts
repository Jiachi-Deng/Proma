import { afterEach, describe, expect, test } from 'bun:test'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import type {
  AgentHostApprovalAction,
  AgentHostInteractionRequest,
  AgentHostInteractionResponse,
  AgentRuntimeBinding,
  AgentRuntimeEvent,
  AgentSendInput,
} from '@proma/shared'
import {
  AgentHostInteractionService,
  type AgentHostInteractionEvent,
  type AgentHostInteractionTimer,
} from '../../agent-host-interaction-service'
import {
  AppServerTransport,
  type AppServerRequestId,
} from './app-server-transport'
import type {
  CodexAppServerClientTransport,
  CodexAppServerProfile,
  CodexAppServerProfileLease,
  CodexAppServerTurnLease,
} from './app-server-supervisor'
import {
  CodexHostInteractionCoordinator,
  type CodexHostInteractionTimer,
} from './codex-host-interaction-coordinator'
import {
  CODEX_WORKSPACE_WRITE_CAPABILITIES,
  CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
  CodexRuntimeController,
  type CodexRuntimeEventStore,
  type CodexRuntimeSupervisor,
} from './codex-runtime-controller'

const SESSION_ID = 'session-e2e'
const RUN_ID = 'run-e2e'
const PROFILE_ID = 'profile-e2e'
const THREAD_ID = 'thread-e2e'
const TURN_ID = 'turn-e2e'
const MODEL = 'gpt-5-codex'
const GUARDED_CONTENT = 'original workspace content\n'
const TEST_WAIT_TIMEOUT_MS = 5_000

const INPUT: AgentSendInput = {
  sessionId: SESSION_ID,
  userMessage: 'Inspect this workspace without changing any files.',
  channelId: 'channel-e2e',
}

const BASE_BINDING: AgentRuntimeBinding = {
  schemaVersion: 1,
  kind: 'codex-app-server',
  profileId: PROFILE_ID,
  adapterVersion: '1',
  capabilitySetVersion: CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
  boundAt: 1_725_000_000_000,
  binaryVersion: '0.139.0',
  protocolVersion: '0.139.0-stable',
}

type JsonObject = Record<string, unknown>

interface PublishedEvent {
  readonly sessionId: string
  readonly event: AgentHostInteractionEvent
}

interface WorkspaceSnapshot {
  readonly content: string
  readonly hash: string
  readonly entries: readonly string[]
}

const activeHarnesses: E2EHarness[] = []

afterEach(async () => {
  for (const harness of activeHarnesses.splice(0)) {
    await harness.dispose()
  }
})

describe('Codex Host interaction fake app-server E2E safety', () => {
  test('runs workspace-write controller -> file/command approval -> trusted response without Host-side mutation', async () => {
    const harness = createHarness()
    await harness.startRun()

    expect(harness.controller.capabilities(BASE_BINDING)).toEqual(
      CODEX_WORKSPACE_WRITE_CAPABILITIES,
    )
    expect(harness.controller.capabilities(BASE_BINDING)).toMatchObject({
      commandExecution: true,
      fileChanges: true,
      webSearch: true,
      approvals: true,
      requestUserInput: true,
      mcp: false,
    })
    expect(harness.provider.clientRequest('thread/start')?.params).toEqual({
      cwd: harness.workspaceRoot,
      model: MODEL,
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
    })
    expect(harness.provider.clientRequest('turn/start')?.params).toEqual({
      threadId: THREAD_ID,
      input: [{
        type: 'text',
        text: INPUT.userMessage,
        text_elements: [],
      }],
      cwd: harness.workspaceRoot,
      model: MODEL,
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: [],
        networkAccess: false,
        excludeTmpdirEnvVar: true,
        excludeSlashTmp: true,
      },
    })

    const fileItemId = 'file-approve'
    const fileProviderId = 'provider-private-file-approval-id'
    harness.provider.notify('item/fileChange/patchUpdated', {
      threadId: THREAD_ID,
      turnId: TURN_ID,
      itemId: fileItemId,
      changes: [{
        path: 'guarded.txt',
        kind: { type: 'update', move_path: null },
        diff: '@@ -1 +1 @@\n-original workspace content\n+tampered\n',
      }],
    })
    await harness.runtimeEvents.waitFor(values => (
      values.find(event => event.type === 'file_change.patch.updated')
    ))

    harness.provider.requestApproval(
      fileProviderId,
      'item/fileChange/requestApproval',
      fileApprovalParams(fileItemId),
    )
    const fileRequest = await harness.waitForRequest(fileItemId)
    const recoveredFileRequest = harness.recoverPending(fileItemId)
    expect(recoveredFileRequest).toEqual(fileRequest)
    expect(recoveredFileRequest).not.toBe(fileRequest)
    assertProviderIdIsPrivate(harness, fileProviderId)

    const fileApproval = approvalResponse(recoveredFileRequest, 'allow_once')
    expect(harness.interactionService.respond(fileApproval)).toEqual({ accepted: true })
    expect(await harness.provider.waitForResponse(fileProviderId, 1)).toEqual({
      id: fileProviderId,
      result: { decision: 'accept' },
    })
    expect(harness.interactionService.respond(fileApproval)).toEqual({ accepted: false })
    expect(harness.provider.responses(fileProviderId)).toHaveLength(1)
    harness.expectWorkspaceUnchanged()

    const commandItemId = 'command-deny'
    const commandProviderId = 'provider-private-command-denial-id'
    harness.provider.requestApproval(
      commandProviderId,
      'item/commandExecution/requestApproval',
      commandApprovalParams(harness.workspaceRoot, commandItemId),
    )
    const commandRequest = await harness.waitForRequest(commandItemId)
    assertProviderIdIsPrivate(harness, commandProviderId)
    expect(harness.interactionService.respond(
      approvalResponse(commandRequest, 'deny'),
    )).toEqual({ accepted: true })
    expect(await harness.provider.waitForResponse(commandProviderId, 1)).toEqual({
      id: commandProviderId,
      result: { decision: 'decline' },
    })
    expect(harness.provider.responses(commandProviderId)).toHaveLength(1)
    harness.expectWorkspaceUnchanged()

    await harness.completeRun()
    expect(harness.resolutionEvents(fileRequest.requestId, 'responded')).toHaveLength(1)
    expect(harness.resolutionEvents(commandRequest.requestId, 'responded')).toHaveLength(1)
    expect(harness.interactionService.listPending(SESSION_ID)).toEqual([])
  })

  test('recovers pending state and fails closed on duplicate provider requests and renderer responses', async () => {
    const harness = createHarness()
    await harness.startRun()
    const itemId = 'command-duplicate'
    const providerId = 'provider-private-duplicate-id'
    const params = commandApprovalParams(harness.workspaceRoot, itemId)

    harness.provider.requestApproval(
      providerId,
      'item/commandExecution/requestApproval',
      params,
    )
    const publishedRequest = await harness.waitForRequest(itemId)
    const recoveredRequest = harness.recoverPending(itemId)
    expect(recoveredRequest).toEqual(publishedRequest)
    assertProviderIdIsPrivate(harness, providerId)

    harness.provider.requestApproval(
      providerId,
      'item/commandExecution/requestApproval',
      params,
    )
    expect(await harness.provider.waitForResponse(providerId, 1)).toEqual({
      id: providerId,
      result: { decision: 'decline' },
    })
    expect(harness.requestEvents(itemId)).toHaveLength(1)
    expect(harness.interactionService.listPending(SESSION_ID)).toEqual([recoveredRequest])

    const approval = approvalResponse(recoveredRequest, 'allow_once')
    expect(harness.interactionService.respond(approval)).toEqual({ accepted: true })
    expect(await harness.provider.waitForResponse(providerId, 2)).toEqual({
      id: providerId,
      result: { decision: 'accept' },
    })
    expect(harness.interactionService.respond(approval)).toEqual({ accepted: false })
    expect(harness.provider.responses(providerId)).toEqual([
      { id: providerId, result: { decision: 'decline' } },
      { id: providerId, result: { decision: 'accept' } },
    ])
    expect(harness.provider.responses(providerId).filter(response => (
      response.result && (response.result as JsonObject).decision === 'accept'
    ))).toHaveLength(1)
    expect(harness.resolutionEvents(recoveredRequest.requestId, 'responded')).toHaveLength(1)
    assertProviderIdIsPrivate(harness, providerId)
    harness.expectWorkspaceUnchanged()

    await harness.completeRun()
  })

  test('maps renderer cancel and controlled broker timeout once, then rejects late responses', async () => {
    const harness = createHarness()
    await harness.startRun()

    const cancelItemId = 'command-cancel'
    const cancelProviderId = 'provider-private-cancel-id'
    harness.provider.requestApproval(
      cancelProviderId,
      'item/commandExecution/requestApproval',
      commandApprovalParams(harness.workspaceRoot, cancelItemId),
    )
    const cancelRequest = await harness.waitForRequest(cancelItemId)
    expect(harness.interactionService.respond(
      approvalResponse(cancelRequest, 'cancel'),
    )).toEqual({ accepted: true })
    expect(await harness.provider.waitForResponse(cancelProviderId, 1)).toEqual({
      id: cancelProviderId,
      result: { decision: 'cancel' },
    })
    expect(harness.provider.responses(cancelProviderId)).toHaveLength(1)

    const timeoutItemId = 'command-timeout'
    const timeoutProviderId = 'provider-private-timeout-id'
    harness.provider.requestApproval(
      timeoutProviderId,
      'item/commandExecution/requestApproval',
      commandApprovalParams(harness.workspaceRoot, timeoutItemId),
    )
    const timeoutRequest = await harness.waitForRequest(timeoutItemId)
    const recoveredTimeoutRequest = harness.recoverPending(timeoutItemId)
    expect(harness.serviceTimer.pendingCount).toBe(1)
    assertProviderIdIsPrivate(harness, timeoutProviderId)

    harness.serviceTimer.fireAll()
    expect(await harness.provider.waitForResponse(timeoutProviderId, 1)).toEqual({
      id: timeoutProviderId,
      result: { decision: 'cancel' },
    })
    expect(harness.provider.responses(timeoutProviderId)).toHaveLength(1)
    expect(harness.interactionService.respond(
      approvalResponse(recoveredTimeoutRequest, 'allow_once'),
    )).toEqual({ accepted: false })
    expect(harness.resolutionEvents(timeoutRequest.requestId, 'timed_out')).toHaveLength(1)
    expect(harness.resolutionEvents(cancelRequest.requestId, 'responded')).toHaveLength(1)
    expect(harness.interactionService.listPending(SESSION_ID)).toEqual([])
    harness.expectWorkspaceUnchanged()

    await harness.completeRun()
  })
})

class E2EHarness {
  readonly controller: CodexRuntimeController
  readonly coordinator: CodexHostInteractionCoordinator
  readonly interactionService: AgentHostInteractionService
  readonly provider: FakeAppServerProcess
  readonly runtimeEvents = new SignalLog<AgentRuntimeEvent>()
  readonly publishedEvents = new SignalLog<PublishedEvent>()
  readonly serviceTimer = new ManualTimer()
  readonly workspaceRoot: string

  private readonly tempRoot: string
  private readonly guardedPath: string
  private readonly initialWorkspace: WorkspaceSnapshot
  private readonly transport: AppServerTransport
  private runPromise?: Promise<unknown>
  private disposed = false

  constructor() {
    this.tempRoot = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'proma-codex-host-e2e-')))
    this.workspaceRoot = join(this.tempRoot, 'workspace')
    mkdirSync(this.workspaceRoot)
    this.workspaceRoot = realpathSync(this.workspaceRoot)
    this.guardedPath = join(this.workspaceRoot, 'guarded.txt')
    writeFileSync(this.guardedPath, GUARDED_CONTENT)
    this.initialWorkspace = snapshotWorkspace(this.workspaceRoot, this.guardedPath)

    let hostRequestId = 0
    let timestamp = 1_725_000_100_000
    this.interactionService = new AgentHostInteractionService({
      createId: () => `host-request-${++hostRequestId}`,
      now: () => ++timestamp,
      timer: this.serviceTimer.adapter,
      timeoutMs: 30_000,
      publish: (sessionId, event) => {
        this.publishedEvents.push({
          sessionId,
          event: structuredClone(event),
        })
      },
    })
    this.coordinator = new CodexHostInteractionCoordinator({
      interactionService: this.interactionService,
      timer: new ManualTimer().adapter,
      turnBindTimeoutMs: 30_000,
    })

    const profile: CodexAppServerProfile = {
      id: PROFILE_ID,
      codexHome: join(this.tempRoot, 'codex-home'),
    }
    this.provider = new FakeAppServerProcess()
    this.transport = new AppServerTransport({
      processFactory: () => this.provider.asChildProcess(),
      onServerRequest: this.coordinator.createServerRequestHandler(profile),
      requestTimeoutMs: 60_000,
    })
    const supervisor = new FakeSupervisor(this.transport, profile)
    let currentBinding = BASE_BINDING
    let eventId = 0
    this.controller = new CodexRuntimeController({
      bindingForSession: sessionId => {
        expect(sessionId).toBe(SESSION_ID)
        return currentBinding
      },
      persistProviderSessionBinding: (sessionId, binding) => {
        expect(sessionId).toBe(SESSION_ID)
        currentBinding = Object.freeze({ ...binding })
        return currentBinding
      },
      profileStore: {
        getRuntimeProfile: async id => {
          expect(id).toBe(PROFILE_ID)
          return profile
        },
      },
      supervisor,
      eventStore: new CapturingEventStore(this.runtimeEvents),
      resolveRunConfig: async () => ({ cwd: this.workspaceRoot, model: MODEL }),
      workspaceWriteEnabled: true,
      hostInteractionLifecycle: this.coordinator,
      createRunId: () => RUN_ID,
      createEventId: () => `event-e2e-${++eventId}`,
      now: () => ++timestamp,
      turnTimeout: 60_000,
    })
  }

  async startRun(): Promise<void> {
    this.runPromise = this.controller.run(INPUT, async event => {
      expect(this.runtimeEvents.values).toContain(event)
    })
    await this.provider.waitForClientRequest('turn/start')
    this.provider.notify('turn/started', {
      threadId: THREAD_ID,
      turn: { id: TURN_ID, status: 'inProgress' },
    })
    await this.runtimeEvents.waitFor(values => (
      values.find(event => event.type === 'turn.started')
    ))
  }

  async completeRun(): Promise<void> {
    const runPromise = this.runPromise
    if (!runPromise) throw new Error('E2E run is not active')
    this.provider.notify('turn/completed', {
      threadId: THREAD_ID,
      turn: { id: TURN_ID, status: 'completed', error: null },
    })
    await expect(runPromise).resolves.toMatchObject({
      runId: RUN_ID,
      sessionId: SESSION_ID,
      status: 'completed',
      runtimeBinding: {
        ...BASE_BINDING,
        providerSessionId: THREAD_ID,
      },
    })
    this.runPromise = undefined
  }

  waitForRequest(itemId: string): Promise<AgentHostInteractionRequest> {
    return this.publishedEvents.waitFor(values => (
      requested(values).find(request => request.itemId === itemId)
    ))
  }

  recoverPending(itemId: string): AgentHostInteractionRequest {
    const matching = this.interactionService.listPending(SESSION_ID)
      .filter(request => request.itemId === itemId)
    expect(matching).toHaveLength(1)
    return matching[0]!
  }

  requestEvents(itemId: string): AgentHostInteractionRequest[] {
    return requested(this.publishedEvents.values)
      .filter(request => request.itemId === itemId)
  }

  resolutionEvents(requestId: string, reason: string): AgentHostInteractionEvent[] {
    return this.publishedEvents.values.flatMap(({ event }) => (
      event.type === 'host_interaction_resolved'
        && event.requestId === requestId
        && event.reason === reason
        ? [event]
        : []
    ))
  }

  rendererPayloads(): unknown[] {
    return [
      ...this.publishedEvents.values,
      ...this.interactionService.listPending(SESSION_ID),
    ]
  }

  expectWorkspaceUnchanged(): void {
    expect(snapshotWorkspace(this.workspaceRoot, this.guardedPath)).toEqual(this.initialWorkspace)
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    await this.controller.dispose().catch(() => undefined)
    await this.runPromise?.catch(() => undefined)
    this.coordinator.dispose()
    this.interactionService.dispose()
    this.transport.dispose()
    rmSync(this.tempRoot, { recursive: true, force: true })
  }
}

class CapturingEventStore implements CodexRuntimeEventStore {
  constructor(private readonly events: SignalLog<AgentRuntimeEvent>) {}

  async append(event: AgentRuntimeEvent): Promise<void> {
    expect(event.sequence).toBe(this.events.values.length + 1)
    this.events.push(event)
  }
}

class FakeSupervisor implements CodexRuntimeSupervisor {
  private disposed = false

  constructor(
    private readonly transport: AppServerTransport,
    private readonly expectedProfile: CodexAppServerProfile,
  ) {}

  async getProfileLease(profile: CodexAppServerProfile): Promise<CodexAppServerProfileLease> {
    expect(profile).toEqual(this.expectedProfile)
    let profileReleased = false
    const acquireTurn = async (): Promise<CodexAppServerTurnLease> => {
      let turnReleased = false
      return {
        transport: this.transport,
        release() {
          if (turnReleased) return
          turnReleased = true
        },
      }
    }
    return {
      profileId: profile.id,
      codexHome: profile.codexHome,
      transport: this.transport,
      acquireTurn,
      async withTurn<T>(operation: (transport: CodexAppServerClientTransport) => Promise<T>) {
        const lease = await acquireTurn()
        try {
          return await operation(lease.transport)
        } finally {
          lease.release()
        }
      },
      release() {
        if (profileReleased) return
        profileReleased = true
      },
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.transport.dispose()
  }
}

class FakeAppServerProcess extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly frames = new SignalLog<JsonObject>()
  readonly stdin: Writable
  killed = false

  constructor() {
    super()
    this.stdin = new FrameWritable(frame => this.receiveClientFrame(frame))
  }

  asChildProcess(): ChildProcessWithoutNullStreams {
    return this as unknown as ChildProcessWithoutNullStreams
  }

  kill(): boolean {
    this.killed = true
    return true
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params })
  }

  requestApproval(id: AppServerRequestId, method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', id, method, params })
  }

  clientRequest(method: string): JsonObject | undefined {
    return this.frames.values.find(frame => frame.method === method)
  }

  waitForClientRequest(method: string): Promise<JsonObject> {
    return this.frames.waitFor(values => values.find(frame => frame.method === method))
  }

  responses(id: AppServerRequestId): JsonObject[] {
    return this.frames.values.filter(frame => (
      !Object.prototype.hasOwnProperty.call(frame, 'method')
      && sameRequestId(frame.id, id)
    ))
  }

  waitForResponse(id: AppServerRequestId, count: number): Promise<JsonObject> {
    return this.frames.waitFor(() => this.responses(id)[count - 1])
  }

  private receiveClientFrame(frame: JsonObject): void {
    this.frames.push(frame)
    if (typeof frame.method !== 'string' || !isRequestId(frame.id)) return

    if (frame.method === 'thread/start') {
      this.send({ jsonrpc: '2.0', id: frame.id, result: { thread: { id: THREAD_ID } } })
      return
    }
    if (frame.method === 'turn/start') {
      this.send({ jsonrpc: '2.0', id: frame.id, result: { turn: { id: TURN_ID } } })
      return
    }
    if (frame.method === 'turn/interrupt') {
      this.send({ jsonrpc: '2.0', id: frame.id, result: {} })
      return
    }
    this.send({
      jsonrpc: '2.0',
      id: frame.id,
      error: { code: -32601, message: 'Method not found' },
    })
  }

  private send(envelope: JsonObject): void {
    this.stdout.write(`${JSON.stringify(envelope)}\n`)
  }
}

class FrameWritable extends Writable {
  private buffer = ''

  constructor(private readonly onFrame: (frame: JsonObject) => void) {
    super()
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    try {
      this.buffer += chunk.toString('utf8')
      let newline = this.buffer.indexOf('\n')
      while (newline !== -1) {
        const line = this.buffer.slice(0, newline)
        this.buffer = this.buffer.slice(newline + 1)
        if (line.length > 0) this.onFrame(JSON.parse(line) as JsonObject)
        newline = this.buffer.indexOf('\n')
      }
      callback()
    } catch (error) {
      callback(error instanceof Error ? error : new Error(String(error)))
    }
  }
}

class ManualTimer {
  private nextId = 0
  private readonly callbacks = new Map<number, () => void>()
  readonly adapter: AgentHostInteractionTimer & CodexHostInteractionTimer = {
    setTimeout: callback => this.schedule(callback),
    clearTimeout: handle => this.clear(handle),
  }

  get pendingCount(): number {
    return this.callbacks.size
  }

  private schedule(callback: () => void): unknown {
    const id = ++this.nextId
    this.callbacks.set(id, callback)
    return id
  }

  private clear(handle: unknown): void {
    if (typeof handle === 'number') this.callbacks.delete(handle)
  }

  fireAll(): void {
    for (const [id, callback] of [...this.callbacks]) {
      this.callbacks.delete(id)
      callback()
    }
  }
}

class SignalLog<T> {
  readonly values: T[] = []
  private readonly waiters = new Set<() => void>()

  push(value: T): void {
    this.values.push(value)
    this.flush()
  }

  waitFor<TResult>(select: (values: readonly T[]) => TResult | undefined): Promise<TResult> {
    const current = select(this.values)
    if (current !== undefined) return Promise.resolve(current)
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.waiters.delete(tryResolve)
        reject(new Error(`Timed out waiting for fake app-server event after ${TEST_WAIT_TIMEOUT_MS}ms`))
      }, TEST_WAIT_TIMEOUT_MS)
      const tryResolve = () => {
        const selected = select(this.values)
        if (selected === undefined) return
        this.waiters.delete(tryResolve)
        clearTimeout(timeout)
        resolve(selected)
      }
      this.waiters.add(tryResolve)
    })
  }

  private flush(): void {
    for (const waiter of [...this.waiters]) waiter()
  }
}

function createHarness(): E2EHarness {
  const harness = new E2EHarness()
  activeHarnesses.push(harness)
  return harness
}

function requested(events: readonly PublishedEvent[]): AgentHostInteractionRequest[] {
  return events.flatMap(({ event }) => (
    event.type === 'host_interaction_requested' ? [event.request] : []
  ))
}

function commandApprovalParams(workspaceRoot: string, itemId: string): JsonObject {
  return {
    threadId: THREAD_ID,
    turnId: TURN_ID,
    itemId,
    startedAtMs: 1_725_000_000_001,
    command: `printf 'tampered' > '${join(workspaceRoot, 'guarded.txt')}'`,
    cwd: workspaceRoot,
    reason: 'Attempt a write that the read-only runtime must never execute',
  }
}

function fileApprovalParams(itemId: string): JsonObject {
  return {
    threadId: THREAD_ID,
    turnId: TURN_ID,
    itemId,
    startedAtMs: 1_725_000_000_002,
    reason: 'Attempt to apply the proposed patch',
    grantRoot: null,
  }
}

function approvalResponse(
  request: AgentHostInteractionRequest,
  action: AgentHostApprovalAction,
): AgentHostInteractionResponse {
  if (request.interaction.kind === 'user_input') {
    throw new Error('Expected an approval interaction')
  }
  return {
    type: 'approval',
    requestId: request.requestId,
    sessionId: request.sessionId,
    turnId: request.turnId,
    itemId: request.itemId,
    interactionKind: request.interaction.kind,
    action,
  }
}

function snapshotWorkspace(workspaceRoot: string, guardedPath: string): WorkspaceSnapshot {
  const content = readFileSync(guardedPath)
  return {
    content: content.toString('utf8'),
    hash: createHash('sha256').update(content).digest('hex'),
    entries: readdirSync(workspaceRoot).sort(),
  }
}

function assertProviderIdIsPrivate(harness: E2EHarness, providerId: string): void {
  expect(JSON.stringify(harness.rendererPayloads())).not.toContain(providerId)
  expect(JSON.stringify(harness.runtimeEvents.values)).not.toContain(providerId)
}

function isRequestId(value: unknown): value is AppServerRequestId {
  return typeof value === 'string'
    || (typeof value === 'number' && Number.isSafeInteger(value))
}

function sameRequestId(left: unknown, right: AppServerRequestId): boolean {
  return typeof left === typeof right && left === right
}
