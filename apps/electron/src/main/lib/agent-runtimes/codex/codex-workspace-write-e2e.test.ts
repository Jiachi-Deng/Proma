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
  AgentRunResult,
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
  CODEX_READ_ONLY_CAPABILITIES,
  CODEX_READ_ONLY_CAPABILITY_SET_VERSION,
  CODEX_WORKSPACE_WRITE_CAPABILITIES,
  CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
} from './codex-execution-policy'
import {
  CodexHostInteractionCoordinator,
  type CodexHostInteractionTimer,
} from './codex-host-interaction-coordinator'
import {
  CodexRuntimeController,
  type CodexRuntimeControllerOptions,
  type CodexRuntimeEventStore,
  type CodexRuntimeSupervisor,
} from './codex-runtime-controller'

const SESSION_ID = 'session-workspace-write-e2e'
const RUN_ID = 'run-workspace-write-e2e'
const PROFILE_ID = 'profile-workspace-write-e2e'
const THREAD_ID = 'thread-workspace-write-e2e'
const TURN_ID = 'turn-workspace-write-e2e'
const MODEL = 'gpt-5-codex'
const GUARDED_FILE = 'guarded.txt'
const INITIAL_CONTENT = 'original workspace content\n'
const APPROVED_CONTENT = 'approved workspace content\n'
const TEST_WAIT_TIMEOUT_MS = 5_000

const INPUT: AgentSendInput = {
  sessionId: SESSION_ID,
  userMessage: 'Apply only the file change that I explicitly approve.',
  channelId: 'channel-workspace-write-e2e',
}

const BASE_BINDING = {
  schemaVersion: 1,
  kind: 'codex-app-server',
  profileId: PROFILE_ID,
  adapterVersion: '1',
  boundAt: 1_725_000_000_000,
  binaryVersion: '0.139.0',
  protocolVersion: '0.139.0-stable',
} as const

const READ_ONLY_BINDING: AgentRuntimeBinding = {
  ...BASE_BINDING,
  capabilitySetVersion: CODEX_READ_ONLY_CAPABILITY_SET_VERSION,
}

const WORKSPACE_WRITE_BINDING: AgentRuntimeBinding = {
  ...BASE_BINDING,
  capabilitySetVersion: CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
}

type JsonObject = Record<string, unknown>

interface PublishedEvent {
  readonly sessionId: string
  readonly event: AgentHostInteractionEvent
}

interface WorkspaceSnapshot {
  readonly rootPath: string
  readonly guardedPath: string
  readonly content: string
  readonly contentHash: string
  readonly entries: readonly string[]
  readonly treeHash: string
}

interface HarnessOptions {
  readonly binding: AgentRuntimeBinding
  readonly workspaceWriteEnabled: boolean
}

interface FileApprovalFixture {
  readonly itemId: string
  readonly providerRequestId: AppServerRequestId
  readonly nextContent: string
}

const activeHarnesses: WorkspaceWriteHarness[] = []

afterEach(async () => {
  for (const harness of activeHarnesses.splice(0)) {
    await withHardTimeout(harness.dispose(), 'workspace-write harness disposal')
  }
})

describe('Codex workspace-write fake app-server E2E', () => {
  test('uses the exact write policy and applies one allow_once through the trusted Host path', async () => {
    expect(CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION).toBe('codex-workspace-write-v1')
    const harness = createHarness({
      binding: WORKSPACE_WRITE_BINDING,
      workspaceWriteEnabled: true,
    })

    expect(harness.controller.capabilities(WORKSPACE_WRITE_BINDING)).toEqual(
      CODEX_WORKSPACE_WRITE_CAPABILITIES,
    )
    harness.expectWorkspaceState(INITIAL_CONTENT, 0)

    await harness.startRun()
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

    const allowed = await harness.requestFileApproval({
      itemId: 'file-allow-once',
      providerRequestId: 'provider-file-allow-once',
      nextContent: APPROVED_CONTENT,
    })
    expect(allowed.interaction).toMatchObject({
      kind: 'file_change',
      changes: [{
        kind: 'update',
        path: harness.guardedPath,
      }],
    })
    const allowOnce = approvalResponse(allowed, 'allow_once')
    expect(harness.interactionService.respond(allowOnce)).toEqual({ accepted: true })
    expect(await harness.provider.waitForResponse('provider-file-allow-once', 1)).toEqual({
      id: 'provider-file-allow-once',
      result: { decision: 'accept' },
    })
    harness.expectWorkspaceState(APPROVED_CONTENT, 1)

    expect(harness.interactionService.respond(allowOnce)).toEqual({ accepted: false })
    expect(harness.provider.responses('provider-file-allow-once')).toHaveLength(1)
    harness.expectWorkspaceState(APPROVED_CONTENT, 1)

    const denied = await harness.requestFileApproval({
      itemId: 'file-deny',
      providerRequestId: 'provider-file-deny',
      nextContent: 'denied content must not be written\n',
    })
    expect(harness.interactionService.respond(
      approvalResponse(denied, 'deny'),
    )).toEqual({ accepted: true })
    expect(await harness.provider.waitForResponse('provider-file-deny', 1)).toEqual({
      id: 'provider-file-deny',
      result: { decision: 'decline' },
    })
    harness.expectWorkspaceState(APPROVED_CONTENT, 1)

    const cancelled = await harness.requestFileApproval({
      itemId: 'file-cancel',
      providerRequestId: 'provider-file-cancel',
      nextContent: 'cancelled content must not be written\n',
    })
    expect(harness.interactionService.respond(
      approvalResponse(cancelled, 'cancel'),
    )).toEqual({ accepted: true })
    expect(await harness.provider.waitForResponse('provider-file-cancel', 1)).toEqual({
      id: 'provider-file-cancel',
      result: { decision: 'cancel' },
    })
    harness.expectWorkspaceState(APPROVED_CONTENT, 1)

    const timedOut = await harness.requestFileApproval({
      itemId: 'file-timeout',
      providerRequestId: 'provider-file-timeout',
      nextContent: 'timed out content must not be written\n',
    })
    const recoveredTimedOut = harness.recoverPending(timedOut.itemId)
    expect(recoveredTimedOut).toEqual(timedOut)
    expect(recoveredTimedOut).not.toBe(timedOut)
    expect(harness.serviceTimer.pendingCount).toBe(1)
    harness.serviceTimer.fireAll()
    expect(await harness.provider.waitForResponse('provider-file-timeout', 1)).toEqual({
      id: 'provider-file-timeout',
      result: { decision: 'cancel' },
    })
    expect(harness.interactionService.respond(
      approvalResponse(recoveredTimedOut, 'allow_once'),
    )).toEqual({ accepted: false })
    expect(harness.provider.responses('provider-file-timeout')).toHaveLength(1)
    harness.expectWorkspaceState(APPROVED_CONTENT, 1)

    const duplicate = await harness.requestFileApproval({
      itemId: 'file-duplicate-provider',
      providerRequestId: 'provider-file-duplicate',
      nextContent: 'duplicate content must not be written\n',
    })
    harness.provider.requestApproval(
      'provider-file-duplicate',
      'item/fileChange/requestApproval',
      fileApprovalParams(duplicate.itemId),
    )
    expect(await harness.provider.waitForResponse('provider-file-duplicate', 1)).toEqual({
      id: 'provider-file-duplicate',
      result: { decision: 'decline' },
    })
    expect(harness.requestEvents(duplicate.itemId)).toHaveLength(1)
    expect(harness.interactionService.respond(
      approvalResponse(duplicate, 'deny'),
    )).toEqual({ accepted: true })
    expect(await harness.provider.waitForResponse('provider-file-duplicate', 2)).toEqual({
      id: 'provider-file-duplicate',
      result: { decision: 'decline' },
    })
    expect(harness.provider.responses('provider-file-duplicate')).toHaveLength(2)
    harness.expectWorkspaceState(APPROVED_CONTENT, 1)

    expect(harness.interactionService.listPending(SESSION_ID)).toEqual([])
    await harness.completeRun(WORKSPACE_WRITE_BINDING)
    harness.expectWorkspaceState(APPROVED_CONTENT, 1)
  })

  test('fails a write binding closed before profile acquire, process spawn, or turn start when disabled', async () => {
    const harness = createHarness({
      binding: WORKSPACE_WRITE_BINDING,
      workspaceWriteEnabled: false,
    })

    await expect(harness.runExpectingFailure()).rejects.toThrow(
      'Codex workspace-write execution policy is disabled',
    )
    expect(harness.supervisor.profileLeaseCount).toBe(0)
    expect(harness.supervisor.acquireTurnCount).toBe(0)
    expect(harness.processSpawnCount).toBe(0)
    expect(harness.provider.clientRequests('thread/start')).toEqual([])
    expect(harness.provider.clientRequests('thread/resume')).toEqual([])
    expect(harness.provider.clientRequests('turn/start')).toEqual([])
    expect(harness.controller.isActive(SESSION_ID)).toBe(false)
    expect(harness.publishedEvents.values).toEqual([])
    harness.expectWorkspaceState(INITIAL_CONTENT, 0)
  })

  test('keeps a read-only binding read-only and rejects forged approvals when the global switch is on', async () => {
    const harness = createHarness({
      binding: READ_ONLY_BINDING,
      workspaceWriteEnabled: true,
    })

    expect(harness.controller.capabilities(READ_ONLY_BINDING)).toEqual(
      CODEX_READ_ONLY_CAPABILITIES,
    )
    await harness.startRun()
    expect(harness.provider.clientRequest('thread/start')?.params).toEqual({
      cwd: harness.workspaceRoot,
      model: MODEL,
      approvalPolicy: 'never',
      sandbox: 'read-only',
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
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    })

    harness.provider.requestApproval(
      'provider-forged-read-only',
      'item/commandExecution/requestApproval',
      commandApprovalParams(harness.workspaceRoot, 'forged-read-only-item'),
    )
    expect(await harness.provider.waitForResponse('provider-forged-read-only', 1)).toEqual({
      id: 'provider-forged-read-only',
      error: { code: -32602, message: 'Invalid params' },
    })
    expect(harness.publishedEvents.values).toEqual([])
    expect(harness.interactionService.listPending(SESSION_ID)).toEqual([])
    expect(harness.controller.capabilities(READ_ONLY_BINDING)).toEqual(
      CODEX_READ_ONLY_CAPABILITIES,
    )
    harness.expectWorkspaceState(INITIAL_CONTENT, 0)

    await harness.completeRun(READ_ONLY_BINDING)
    harness.expectWorkspaceState(INITIAL_CONTENT, 0)
  })
})

class WorkspaceWriteHarness {
  readonly controller: CodexRuntimeController
  readonly coordinator: CodexHostInteractionCoordinator
  readonly interactionService: AgentHostInteractionService
  readonly provider: FakeAppServerProcess
  readonly supervisor: FakeSupervisor
  readonly runtimeEvents = new SignalLog<AgentRuntimeEvent>()
  readonly publishedEvents = new SignalLog<PublishedEvent>()
  readonly serviceTimer = new ManualTimer()
  readonly workspaceRoot: string
  readonly guardedPath: string

  processSpawnCount = 0

  private readonly tempRoot: string
  private readonly initialWorkspace: WorkspaceSnapshot
  private readonly binding: AgentRuntimeBinding
  private runPromise?: Promise<AgentRunResult>
  private disposed = false

  constructor(options: HarnessOptions) {
    this.binding = Object.freeze({ ...options.binding })
    this.tempRoot = realpathSync(mkdtempSync(
      join(realpathSync(tmpdir()), 'proma-codex-write-e2e-'),
    ))
    const workspaceRoot = join(this.tempRoot, 'workspace')
    mkdirSync(workspaceRoot)
    this.workspaceRoot = realpathSync(workspaceRoot)
    this.guardedPath = join(this.workspaceRoot, GUARDED_FILE)
    writeFileSync(this.guardedPath, INITIAL_CONTENT)
    this.guardedPath = realpathSync(this.guardedPath)
    this.initialWorkspace = snapshotWorkspace(this.workspaceRoot, this.guardedPath)

    let hostRequestId = 0
    let timestamp = 1_725_000_100_000
    this.interactionService = new AgentHostInteractionService({
      createId: () => `host-write-request-${++hostRequestId}`,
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
    this.supervisor = new FakeSupervisor(profile, () => new AppServerTransport({
      processFactory: () => {
        this.processSpawnCount += 1
        return this.provider.asChildProcess()
      },
      onServerRequest: this.coordinator.createServerRequestHandler(profile),
      requestTimeoutMs: 60_000,
    }))

    let currentBinding = this.binding
    let eventId = 0
    const controllerOptions: CodexRuntimeControllerOptions = {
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
      supervisor: this.supervisor,
      eventStore: new CapturingEventStore(this.runtimeEvents),
      resolveRunConfig: async () => ({ cwd: this.workspaceRoot, model: MODEL }),
      hostInteractionLifecycle: this.coordinator,
      workspaceWriteEnabled: options.workspaceWriteEnabled,
      createRunId: () => RUN_ID,
      createEventId: () => `event-write-e2e-${++eventId}`,
      now: () => ++timestamp,
      turnTimeout: 60_000,
    }
    this.controller = new CodexRuntimeController(controllerOptions)
  }

  async startRun(): Promise<void> {
    if (this.runPromise) throw new Error('Workspace-write E2E run is already active')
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

  async runExpectingFailure(): Promise<AgentRunResult> {
    if (this.runPromise) throw new Error('Workspace-write E2E run is already active')
    const runPromise = this.controller.run(INPUT, event => {
      this.runtimeEvents.push(event)
    })
    this.runPromise = runPromise
    try {
      return await withHardTimeout(runPromise, 'disabled workspace-write run rejection')
    } finally {
      this.runPromise = undefined
    }
  }

  async completeRun(expectedBinding: AgentRuntimeBinding): Promise<void> {
    const runPromise = this.runPromise
    if (!runPromise) throw new Error('Workspace-write E2E run is not active')
    this.provider.notify('turn/completed', {
      threadId: THREAD_ID,
      turn: { id: TURN_ID, status: 'completed', error: null },
    })
    await expect(withHardTimeout(runPromise, 'workspace-write run completion')).resolves.toEqual({
      runId: RUN_ID,
      sessionId: SESSION_ID,
      status: 'completed',
      runtimeBinding: {
        ...expectedBinding,
        providerSessionId: THREAD_ID,
      },
    })
    this.runPromise = undefined
  }

  async requestFileApproval(
    fixture: FileApprovalFixture,
  ): Promise<AgentHostInteractionRequest> {
    const currentContent = readFileSync(this.guardedPath, 'utf8')
    this.provider.registerAcceptedWrite(
      fixture.providerRequestId,
      this.guardedPath,
      fixture.nextContent,
    )
    this.provider.notify('item/fileChange/patchUpdated', {
      threadId: THREAD_ID,
      turnId: TURN_ID,
      itemId: fixture.itemId,
      changes: [{
        path: GUARDED_FILE,
        kind: { type: 'update', move_path: null },
        diff: unifiedDiff(currentContent, fixture.nextContent),
      }],
    })
    await this.runtimeEvents.waitFor(values => values.find(event => (
      event.type === 'file_change.patch.updated' && event.itemId === fixture.itemId
    )))
    this.provider.requestApproval(
      fixture.providerRequestId,
      'item/fileChange/requestApproval',
      fileApprovalParams(fixture.itemId),
    )
    return this.waitForRequest(fixture.itemId)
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

  expectWorkspaceState(content: string, acceptedMutationCount: number): void {
    const current = snapshotWorkspace(this.workspaceRoot, this.guardedPath)
    const expectedContentHash = sha256(content)
    expect(current.rootPath).toBe(this.initialWorkspace.rootPath)
    expect(current.rootPath).toBe(this.workspaceRoot)
    expect(current.guardedPath).toBe(this.initialWorkspace.guardedPath)
    expect(current.guardedPath).toBe(this.guardedPath)
    expect(current.entries).toEqual(this.initialWorkspace.entries)
    expect(current.content).toBe(content)
    expect(current.contentHash).toBe(expectedContentHash)
    expect(current.treeHash).toBe(sha256(`${GUARDED_FILE}\0${expectedContentHash}`))
    expect(this.provider.acceptedMutationCount).toBe(acceptedMutationCount)
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    await this.controller.dispose().catch(() => undefined)
    await this.runPromise?.catch(() => undefined)
    this.coordinator.dispose()
    this.interactionService.dispose()
    this.supervisor.disposeTransport()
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
  profileLeaseCount = 0
  acquireTurnCount = 0

  private transport?: AppServerTransport
  private disposed = false

  constructor(
    private readonly expectedProfile: CodexAppServerProfile,
    private readonly createTransport: () => AppServerTransport,
  ) {}

  async getProfileLease(profile: CodexAppServerProfile): Promise<CodexAppServerProfileLease> {
    this.profileLeaseCount += 1
    expect(profile).toEqual(this.expectedProfile)
    const transport = this.transport ??= this.createTransport()
    let profileReleased = false
    const acquireTurn = async (): Promise<CodexAppServerTurnLease> => {
      this.acquireTurnCount += 1
      let turnReleased = false
      return {
        transport,
        release() {
          if (turnReleased) return
          turnReleased = true
        },
      }
    }
    return {
      profileId: profile.id,
      codexHome: profile.codexHome,
      transport,
      acquireTurn,
      async withTurn<T>(operation: (client: CodexAppServerClientTransport) => Promise<T>) {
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
    this.disposeTransport()
  }

  disposeTransport(): void {
    this.transport?.dispose()
    this.transport = undefined
  }
}

interface AcceptedWrite {
  readonly path: string
  readonly content: string
}

class FakeAppServerProcess extends EventEmitter {
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly frames = new SignalLog<JsonObject>()
  readonly stdin: Writable

  acceptedMutationCount = 0
  killed = false

  private readonly acceptedWrites = new Map<string, AcceptedWrite>()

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

  registerAcceptedWrite(id: AppServerRequestId, path: string, content: string): void {
    this.acceptedWrites.set(requestIdKey(id), { path, content })
  }

  clientRequest(method: string): JsonObject | undefined {
    return this.clientRequests(method)[0]
  }

  clientRequests(method: string): JsonObject[] {
    return this.frames.values.filter(frame => frame.method === method)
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
    if (typeof frame.method !== 'string') {
      this.applyAcceptedWrite(frame)
      this.frames.push(frame)
      return
    }

    this.frames.push(frame)
    if (!isRequestId(frame.id)) return

    if (frame.method === 'thread/start' || frame.method === 'thread/resume') {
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

  private applyAcceptedWrite(frame: JsonObject): void {
    if (!isRequestId(frame.id)) return
    const result = isJsonObject(frame.result) ? frame.result : undefined
    if (result?.decision !== 'accept') return
    const acceptedWrite = this.acceptedWrites.get(requestIdKey(frame.id))
    if (!acceptedWrite) return

    this.acceptedMutationCount += 1
    writeFileSync(acceptedWrite.path, acceptedWrite.content)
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

function createHarness(options: HarnessOptions): WorkspaceWriteHarness {
  const harness = new WorkspaceWriteHarness(options)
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
    command: `printf 'forged' > '${join(workspaceRoot, GUARDED_FILE)}'`,
    cwd: workspaceRoot,
    reason: 'A read-only binding must reject this forged approval request',
  }
}

function fileApprovalParams(itemId: string): JsonObject {
  return {
    threadId: THREAD_ID,
    turnId: TURN_ID,
    itemId,
    startedAtMs: 1_725_000_000_002,
    reason: 'Apply the proposed workspace file change',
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

function unifiedDiff(before: string, after: string): string {
  return [
    '--- a/guarded.txt',
    '+++ b/guarded.txt',
    '@@ -1 +1 @@',
    `-${before.trimEnd()}`,
    `+${after.trimEnd()}`,
    '',
  ].join('\n')
}

function snapshotWorkspace(workspaceRoot: string, guardedPath: string): WorkspaceSnapshot {
  const rootPath = realpathSync(workspaceRoot)
  const canonicalGuardedPath = realpathSync(guardedPath)
  const content = readFileSync(canonicalGuardedPath, 'utf8')
  const contentHash = sha256(content)
  const entries = readdirSync(rootPath).sort()
  return {
    rootPath,
    guardedPath: canonicalGuardedPath,
    content,
    contentHash,
    entries,
    treeHash: sha256(entries.map(entry => (
      `${entry}\0${sha256(readFileSync(join(rootPath, entry)))}`
    )).join('\n')),
  }
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function requestIdKey(value: AppServerRequestId): string {
  return `${typeof value}:${String(value)}`
}

function isRequestId(value: unknown): value is AppServerRequestId {
  return typeof value === 'string'
    || (typeof value === 'number' && Number.isSafeInteger(value))
}

function sameRequestId(left: unknown, right: AppServerRequestId): boolean {
  return typeof left === typeof right && left === right
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function withHardTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      reject(new Error(`${label} exceeded ${TEST_WAIT_TIMEOUT_MS}ms`))
    }, TEST_WAIT_TIMEOUT_MS)
  })
  try {
    return await Promise.race([promise, deadline])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}
