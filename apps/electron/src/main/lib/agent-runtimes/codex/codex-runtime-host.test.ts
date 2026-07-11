import { afterEach, describe, expect, test } from 'bun:test'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import type {
  AgentHostInteractionRequest,
  AgentRuntimeBinding,
  AgentRuntimeEvent,
} from '@proma/shared'
import {
  AgentHostInteractionService,
  type AgentHostInteractionEvent,
} from '../../agent-host-interaction-service'
import type {
  AppServerRequest,
  AppServerRequestHandler,
  AppServerRequestId,
} from './app-server-transport'
import type {
  CodexAppServerSupervisorOptions,
  CodexAppServerTransport,
} from './app-server-supervisor'
import { CodexHostInteractionCoordinator } from './codex-host-interaction-coordinator'
import {
  CODEX_READ_ONLY_CAPABILITY_SET_VERSION,
  CODEX_WORKSPACE_WRITE_CAPABILITIES,
  CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
} from './codex-runtime-controller'
import { CODEX_COMPAT_PROJECTION_VERSION } from './codex-compat-projector'
import {
  createCodexRuntimeHost,
  type CodexRuntimeHost,
  type CodexRuntimeHostOptions,
} from './codex-runtime-host'
import type { NodeCodexAppServerProcess } from './node-process-adapter'

let root = ''

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = ''
})

describe('Codex runtime host composition', () => {
  test('composes private runtime services without spawning or exposing a transport', async () => {
    const { binding, host } = createHost()

    expect(host.distribution).not.toBeNull()
    expect(host.controller.capabilities(binding)).toMatchObject({
      textStreaming: true,
      interrupt: true,
      commandExecution: false,
      fileChanges: false,
      approvals: false,
      mcp: false,
    })
    const snapshot = await host.setup.snapshot()
    expect(snapshot).toMatchObject({
      installed: false,
      installAvailable: true,
      loginStatus: 'unknown',
    })
    expect(snapshot).not.toHaveProperty('entrypointPath')
    expect(snapshot).not.toHaveProperty('transport')
    expect(host.mcp.toJSON()).toEqual({ type: 'codex-runtime-mcp-service' })

    const firstDispose = host.dispose()
    expect(host.dispose()).toBe(firstDispose)
    await firstDispose
    await expect(host.controller.run({
      sessionId: 'session-1',
      channelId: 'codex-internal',
      userMessage: 'hello',
    }, () => undefined)).rejects.toThrow('disposed')
  })

  test('keeps the app-server handler absent while Host interactions are disabled', async () => {
    const interactionService = createInteractionService()
    const { host } = createHost({}, { interactionService })
    const transport = createHostTransport(host, 'disabled-profile')

    try {
      expect(readHostInternals(host).hostInteractionLifecycle).toBeUndefined()
      expect(transport.serverRequestHandler).toBeUndefined()
      expect(() => host.controller.capabilities({
        ...createBinding(),
        capabilitySetVersion: CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
      })).toThrow('workspace-write execution policy is disabled')

      transport.send({
        id: 'disabled-request',
        method: 'item/commandExecution/requestApproval',
        params: {},
      })
      expect(await transport.waitForFrame('disabled-request')).toEqual({
        id: 'disabled-request',
        error: {
          code: -32601,
          message: 'App-server request is not supported',
        },
      })
    } finally {
      transport.dispose()
      await host.dispose()
      interactionService.dispose()
    }
  })

  test('injects a distinct profile-aware handler only when explicitly enabled', async () => {
    const published: PublishedInteraction[] = []
    const interactionService = createInteractionService(published, true)
    const { binding, host } = createHost({}, {
      hostInteractionsEnabled: true,
      interactionService,
    })
    const coordinator = requireHostInteractionCoordinator(host)
    const primaryWorkspace = createCanonicalDirectory('workspace-primary')
    const workWorkspace = createCanonicalDirectory('workspace-work')
    const primary = createHostTransport(host, 'primary')
    const work = createHostTransport(host, 'work')

    coordinator.beginRun({
      profileId: 'primary',
      sessionId: 'session-primary',
      runId: 'run-primary',
      workspaceRoot: primaryWorkspace,
    })
    coordinator.bindThread('run-primary', 'thread-primary')
    coordinator.bindTurn('run-primary', 'turn-primary')
    coordinator.beginRun({
      profileId: 'work',
      sessionId: 'session-work',
      runId: 'run-work',
      workspaceRoot: workWorkspace,
    })
    coordinator.bindThread('run-work', 'thread-work')
    coordinator.bindTurn('run-work', 'turn-work')

    try {
      expect(host.controller.capabilities(binding)).toMatchObject({
        commandExecution: false,
        fileChanges: false,
        approvals: false,
      })
      expect(host.controller.capabilities({
        ...binding,
        capabilitySetVersion: CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
      })).toEqual(CODEX_WORKSPACE_WRITE_CAPABILITIES)
      expect(primary.serverRequestHandler).toBeFunction()
      expect(work.serverRequestHandler).toBeFunction()
      expect(primary.serverRequestHandler).not.toBe(work.serverRequestHandler)

      primary.send(commandApprovalRequest(
        'approval-primary',
        'thread-primary',
        'turn-primary',
        primaryWorkspace,
      ))
      work.send(commandApprovalRequest(
        'approval-work',
        'thread-work',
        'turn-work',
        workWorkspace,
      ))

      expect(await primary.waitForFrame('approval-primary')).toEqual({
        id: 'approval-primary',
        result: { decision: 'accept' },
      })
      expect(await work.waitForFrame('approval-work')).toEqual({
        id: 'approval-work',
        result: { decision: 'accept' },
      })
      expect(requestedInteractions(published).map(({ sessionId, request }) => ({
        sessionId,
        runId: request.runId,
        providerSessionId: request.providerSessionId,
      }))).toEqual([
        {
          sessionId: 'session-primary',
          runId: 'run-primary',
          providerSessionId: 'thread-primary',
        },
        {
          sessionId: 'session-work',
          runId: 'run-work',
          providerSessionId: 'thread-work',
        },
      ])
    } finally {
      primary.dispose()
      work.dispose()
      await host.dispose()
      interactionService.dispose()
    }
  })

  test('fails closed when Host interactions are enabled without the app-wide service', () => {
    expect(() => createHost({}, { hostInteractionsEnabled: true })).toThrow(
      'Codex Host interactions require an app-wide interaction service',
    )
  })

  test('releases MCP leases before controller and coordinator without taking ownership of the service', async () => {
    const interactionService = createInteractionService()
    const { host } = createHost({}, {
      hostInteractionsEnabled: true,
      interactionService,
    })
    const coordinator = requireHostInteractionCoordinator(host)
    const order: string[] = []
    let controllerDisposeCount = 0
    let mcpDisposeCount = 0
    let coordinatorDisposeCount = 0
    let serviceDisposeCount = 0
    const originalControllerDispose = host.controller.dispose.bind(host.controller)
    const originalMcpDispose = host.mcp.dispose.bind(host.mcp)
    const originalCoordinatorDispose = coordinator.dispose.bind(coordinator)
    const originalServiceDispose = interactionService.dispose.bind(interactionService)

    host.controller.dispose = async () => {
      controllerDisposeCount += 1
      order.push('controller')
      await originalControllerDispose()
    }
    host.mcp.dispose = () => {
      mcpDisposeCount += 1
      order.push('mcp')
      originalMcpDispose()
    }
    coordinator.dispose = () => {
      coordinatorDisposeCount += 1
      order.push('coordinator')
      originalCoordinatorDispose()
    }
    interactionService.dispose = () => {
      serviceDisposeCount += 1
      originalServiceDispose()
    }

    const firstDispose = host.dispose()
    expect(host.dispose()).toBe(firstDispose)
    await firstDispose

    expect(order).toEqual(['mcp', 'controller', 'coordinator'])
    expect(mcpDisposeCount).toBe(1)
    expect(controllerDisposeCount).toBe(1)
    expect(coordinatorDisposeCount).toBe(1)
    expect(serviceDisposeCount).toBe(0)

    interactionService.dispose()
    expect(serviceDisposeCount).toBe(1)
  })

  test('applies an explicit release catalog override to the distribution', async () => {
    const { host } = createHost({
      PROMA_CODEX_RUNTIME_CATALOG_URL: 'https://example.test/catalog.json',
    })
    expect(host.distribution).not.toBeNull()
    expect(host.config.distribution?.catalogUrl).toBe('https://example.test/catalog.json')
    expect((await host.setup.snapshot()).installAvailable).toBe(true)
    await host.dispose()
  })

  test('wires recovery to the host runtime event store', async () => {
    const { calls, host } = createHost()
    await host.eventStore.append(userEvent('session-1', 'run-1', 'hello'))

    const recovered = await host.recoverSession('session-1')

    expect(recovered.runIds).toEqual(['run-1'])
    expect(recovered.messages).toHaveLength(1)
    expect(recovered.messages[0]).toMatchObject({
      type: 'user',
      message: { content: [{ type: 'text', text: 'hello' }] },
      session_id: 'thread-run-1',
      _codexProjectionVersion: CODEX_COMPAT_PROJECTION_VERSION,
    })
    expect(calls).toEqual({ persistMessages: 0, emit: 0 })
    await host.dispose()
  })

  test('returns an empty recovery for a session without persisted runs', async () => {
    const { calls, host } = createHost()

    expect(await host.recoverSession('empty-session')).toEqual({
      messages: [],
      runIds: [],
    })
    await expect(host.recoverSession('')).rejects.toThrow('non-empty string')
    expect(calls).toEqual({ persistMessages: 0, emit: 0 })
    await host.dispose()
  })

  test('fails closed when any persisted run log is corrupt', async () => {
    const { calls, host } = createHost()
    const sessionId = 'session-corrupt'
    await host.eventStore.append(userEvent(sessionId, 'run-good', 'good'))
    writeRunLog(
      host,
      sessionId,
      'run-bad',
      `${JSON.stringify(userEvent(sessionId, 'run-bad', 'bad'))}\n{not-json}\n`,
    )

    const error = await rejectionOf(host.recoverSession(sessionId))

    expect(error).toMatchObject({
      name: 'RuntimeEventStoreError',
      code: 'corrupt_log',
      message: expect.stringContaining('line 2'),
    })
    expect(calls).toEqual({ persistMessages: 0, emit: 0 })
    await host.dispose()
  })

  test('fails closed when a listed run has no complete events', async () => {
    const { calls, host } = createHost()
    const sessionId = 'session-empty-run'
    await host.eventStore.append(userEvent(sessionId, 'run-good', 'good'))
    writeRunLog(host, sessionId, 'run-empty', '')

    const error = await rejectionOf(host.recoverSession(sessionId))

    expect(error).toMatchObject({
      message: expect.stringContaining('run run-empty has no complete events'),
    })
    expect(calls).toEqual({ persistMessages: 0, emit: 0 })
    await host.dispose()
  })
})

type HostInteractionOptions = Pick<
  CodexRuntimeHostOptions,
  'hostInteractionsEnabled' | 'interactionService'
>

interface PublishedInteraction {
  readonly sessionId: string
  readonly event: AgentHostInteractionEvent
}

interface HostControllerInternals {
  readonly supervisor: {
    readonly options: CodexAppServerSupervisorOptions
  }
  readonly hostInteractionLifecycle?: CodexHostInteractionCoordinator
}

function createHost(
  env: Readonly<NodeJS.ProcessEnv> = {},
  interactionOptions: HostInteractionOptions = {},
) {
  root = mkdtempSync(path.join(tmpdir(), 'proma-codex-host-'))
  const binding = createBinding()
  const calls = { persistMessages: 0, emit: 0 }
  const host = createCodexRuntimeHost({
    configDir: root,
    env,
    clientInfo: { name: 'proma-test', title: 'Proma Test', version: '0.0.0' },
    bindingForSession: () => binding,
    persistProviderSessionBinding: (_sessionId, value) => value,
    resolveRunConfig: () => ({ cwd: path.join(root, 'workspace') }),
    persistMessages: () => {
      calls.persistMessages += 1
    },
    emit: () => {
      calls.emit += 1
    },
    ...interactionOptions,
  })
  return { binding, calls, host }
}

function createInteractionService(
  published: PublishedInteraction[] = [],
  autoApprove = false,
): AgentHostInteractionService {
  let service!: AgentHostInteractionService
  service = new AgentHostInteractionService({
    publish(sessionId, event) {
      published.push({ sessionId, event: structuredClone(event) })
      if (!autoApprove || event.type !== 'host_interaction_requested') return
      const request = event.request
      service.respond({
        type: 'approval',
        interactionKind: request.interaction.kind,
        action: 'allow_once',
        requestId: request.requestId,
        sessionId: request.sessionId,
        turnId: request.turnId,
        itemId: request.itemId,
      })
    },
  })
  return service
}

function readHostInternals(host: CodexRuntimeHost): HostControllerInternals {
  return host.controller as unknown as HostControllerInternals
}

function requireHostInteractionCoordinator(
  host: CodexRuntimeHost,
): CodexHostInteractionCoordinator {
  const coordinator = readHostInternals(host).hostInteractionLifecycle
  if (!coordinator) throw new Error('Missing Codex Host interaction coordinator')
  return coordinator
}

function createCanonicalDirectory(name: string): string {
  const directory = path.join(root, name)
  mkdirSync(directory, { recursive: true })
  return realpathSync.native(directory)
}

function commandApprovalRequest(
  id: AppServerRequestId,
  threadId: string,
  turnId: string,
  workspaceRoot: string,
): AppServerRequest {
  return {
    id,
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId,
      turnId,
      itemId: `item-${String(id)}`,
      startedAtMs: 1_725_000_000_000,
      command: 'pwd',
      cwd: workspaceRoot,
      reason: 'Verify profile-aware Host interaction wiring',
    },
  }
}

function requestedInteractions(
  published: readonly PublishedInteraction[],
): Array<{ readonly sessionId: string; readonly request: AgentHostInteractionRequest }> {
  return published.flatMap(({ sessionId, event }) => (
    event.type === 'host_interaction_requested'
      ? [{ sessionId, request: event.request }]
      : []
  ))
}

class HostTransportHarness {
  readonly serverRequestHandler?: AppServerRequestHandler

  private readonly frames: Array<Record<string, unknown>> = []
  private inputBuffer = ''

  constructor(
    private readonly transport: CodexAppServerTransport,
    private readonly child: FakeNodeChildProcess,
  ) {
    this.serverRequestHandler = (
      transport as unknown as { serverRequestHandler?: AppServerRequestHandler }
    ).serverRequestHandler
    child.stdin.on('data', (chunk: Buffer | string) => this.captureFrame(chunk))
  }

  send(request: AppServerRequest): void {
    this.child.stdout.write(`${JSON.stringify(request)}\n`)
  }

  async waitForFrame(id: AppServerRequestId): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const frame = this.frames.find(candidate => candidate.id === id)
      if (frame) return frame
      await new Promise<void>(resolve => setTimeout(resolve, 1))
    }
    throw new Error(`Timed out waiting for app-server frame ${String(id)}`)
  }

  dispose(): void {
    this.transport.dispose()
  }

  private captureFrame(chunk: Buffer | string): void {
    this.inputBuffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk
    while (true) {
      const newline = this.inputBuffer.indexOf('\n')
      if (newline === -1) return
      const line = this.inputBuffer.slice(0, newline)
      this.inputBuffer = this.inputBuffer.slice(newline + 1)
      if (line) this.frames.push(JSON.parse(line) as Record<string, unknown>)
    }
  }
}

function createHostTransport(
  host: CodexRuntimeHost,
  profileId: string,
): HostTransportHarness {
  const child = new FakeNodeChildProcess()
  const processHandle: NodeCodexAppServerProcess = {
    childProcess: child.asChildProcess(),
    pid: child.pid,
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    exited: Promise.resolve({ code: null, signal: null }),
    terminate(signal) {
      child.kill(signal)
    },
    killTree(signal) {
      child.kill(signal)
    },
  }
  const transport = readHostInternals(host).supervisor.options.createTransport({
    profile: Object.freeze({
      id: profileId,
      codexHome: path.join(root, `profile-${profileId}`),
    }),
    process: processHandle,
    stdin: child.stdin,
    stdout: child.stdout,
  })
  return new HostTransportHarness(transport, child)
}

let nextFakePid = 48_000

class FakeNodeChildProcess extends EventEmitter {
  readonly pid = nextFakePid++
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  killed = false

  kill(signal?: number | NodeJS.Signals): boolean {
    if (this.killed) return false
    this.killed = true
    this.emit('exit', null, typeof signal === 'string' ? signal : null)
    return true
  }

  asChildProcess(): ChildProcessWithoutNullStreams {
    return this as unknown as ChildProcessWithoutNullStreams
  }
}

function userEvent(sessionId: string, runId: string, text: string): AgentRuntimeEvent {
  const threadId = `thread-${runId}`
  return {
    schemaVersion: 1,
    eventId: `${runId}-event-1`,
    runId,
    sequence: 1,
    runtime: 'codex-app-server',
    sessionId,
    providerSessionId: threadId,
    type: 'user.message',
    timestamp: 1,
    payload: {
      method: 'proma/userMessage',
      params: { threadId, text },
    },
  }
}

function writeRunLog(
  host: ReturnType<typeof createCodexRuntimeHost>,
  sessionId: string,
  runId: string,
  contents: string,
): void {
  const filePath = host.eventStore.getRunFilePath(sessionId, runId)
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, contents, 'utf8')
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('Expected recovery to reject')
}

function createBinding(): AgentRuntimeBinding {
  return {
    schemaVersion: 1,
    kind: 'codex-app-server',
    profileId: 'profile-test',
    adapterVersion: '1',
    capabilitySetVersion: CODEX_READ_ONLY_CAPABILITY_SET_VERSION,
    boundAt: 1,
    binaryVersion: '0.139.0',
    protocolVersion: '0.139.0-stable',
  }
}
