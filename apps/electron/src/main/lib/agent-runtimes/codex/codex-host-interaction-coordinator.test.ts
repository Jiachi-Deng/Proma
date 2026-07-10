import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  AgentHostInteractionRequest,
  AgentHostInteractionResponse,
} from '@proma/shared'
import {
  AgentHostInteractionService,
  type AgentHostInteractionEvent,
} from '../../agent-host-interaction-service'
import type {
  AppServerRequest,
  AppServerRequestHandler,
  AppServerRequestId,
  AppServerRequestResponder,
} from './app-server-transport'
import type { CodexAppServerProfile } from './app-server-supervisor'
import {
  CodexHostInteractionCoordinator,
  CodexHostInteractionCoordinatorError,
  type CodexHostInteractionTimer,
} from './codex-host-interaction-coordinator'

type ResponseEnvelope =
  | { readonly id: AppServerRequestId; readonly result: unknown }
  | {
    readonly id: AppServerRequestId
    readonly error: { readonly code: number; readonly message: string; readonly data?: unknown }
  }

interface PublishedEvent {
  readonly sessionId: string
  readonly event: AgentHostInteractionEvent
}

interface HarnessOptions {
  readonly autoRespond?: boolean
  readonly timer?: CodexHostInteractionTimer
  readonly turnBindTimeoutMs?: number
}

const tempRoots: string[] = []

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

function createWorkspace(): string {
  const root = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), 'proma-host-coordinator-')))
  tempRoots.push(root)
  return root
}

function createHarness(options: HarnessOptions = {}) {
  const events: PublishedEvent[] = []
  let nextId = 1
  let service!: AgentHostInteractionService
  service = new AgentHostInteractionService({
    createId: () => `host-request-${nextId++}`,
    now: () => 1_725_000_000_000 + nextId,
    publish(sessionId, event) {
      events.push({ sessionId, event: structuredClone(event) })
      if (options.autoRespond === false || event.type !== 'host_interaction_requested') return
      service.respond(approvalResponse(event.request))
    },
  })
  const coordinator = new CodexHostInteractionCoordinator({
    interactionService: service,
    timer: options.timer,
    turnBindTimeoutMs: options.turnBindTimeoutMs,
  })
  return { coordinator, events, service }
}

function approvalResponse(
  request: AgentHostInteractionRequest,
): AgentHostInteractionResponse {
  const identity = {
    requestId: request.requestId,
    sessionId: request.sessionId,
    turnId: request.turnId,
    itemId: request.itemId,
  }
  if (request.interaction.kind === 'user_input') {
    return { type: 'user_input', action: 'cancel', ...identity }
  }
  return {
    type: 'approval',
    interactionKind: request.interaction.kind,
    action: 'allow_once',
    ...identity,
  }
}

function profile(id: string, workspaceRoot: string): CodexAppServerProfile {
  return { id, codexHome: join(workspaceRoot, `.codex-${id}`) }
}

function beginRun(
  coordinator: CodexHostInteractionCoordinator,
  input: {
    readonly profileId: string
    readonly sessionId: string
    readonly runId: string
    readonly workspaceRoot: string
    readonly threadId?: string
    readonly turnId?: string
  },
): void {
  coordinator.beginRun(input)
  if (input.threadId) coordinator.bindThread(input.runId, input.threadId)
  if (input.turnId) coordinator.bindTurn(input.runId, input.turnId)
}

function commandParams(
  workspaceRoot: string,
  threadId: string,
  turnId: string,
  itemId: string,
) {
  return {
    threadId,
    turnId,
    itemId,
    startedAtMs: 1_725_000_000_001,
    command: `printf '%s' ${itemId}`,
    cwd: workspaceRoot,
    reason: 'Run the requested command',
  }
}

function fileParams(threadId: string, turnId: string, itemId: string) {
  return {
    threadId,
    turnId,
    itemId,
    startedAtMs: 1_725_000_000_002,
    reason: 'Apply the reviewed file change',
    grantRoot: null,
  }
}

function fileStarted(
  threadId: string,
  turnId: string,
  itemId: string,
  changes: unknown,
) {
  return {
    method: 'item/started',
    params: {
      threadId,
      turnId,
      startedAtMs: 1_725_000_000_003,
      item: { type: 'fileChange', id: itemId, changes, status: 'inProgress' },
    },
  }
}

function filePatch(
  threadId: string,
  turnId: string,
  itemId: string,
  changes: unknown,
) {
  return {
    method: 'item/fileChange/patchUpdated',
    params: { threadId, turnId, itemId, changes },
  }
}

function providerResolved(threadId: string, requestId: AppServerRequestId) {
  return {
    method: 'serverRequest/resolved',
    params: { threadId, requestId },
  }
}

function capturingResponder(id: AppServerRequestId) {
  const envelopes: ResponseEnvelope[] = []
  const responder: AppServerRequestResponder = {
    async result(value) {
      envelopes.push({ id, result: structuredClone(value) })
    },
    async error(error) {
      envelopes.push({
        id,
        error: error.data === undefined
          ? { code: error.code, message: error.message }
          : { code: error.code, message: error.message, data: structuredClone(error.data) },
      })
    },
  }
  return { envelopes, responder }
}

function startRequest(
  handler: AppServerRequestHandler,
  id: AppServerRequestId,
  method: string,
  params: unknown,
) {
  const capture = capturingResponder(id)
  const request = { id, method, params } as AppServerRequest
  const completed = Promise.resolve(handler(request, capture.responder))
  return { ...capture, completed }
}

async function invoke(
  handler: AppServerRequestHandler,
  id: AppServerRequestId,
  method: string,
  params: unknown,
): Promise<ResponseEnvelope[]> {
  const request = startRequest(handler, id, method, params)
  await request.completed
  return request.envelopes
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  throw new Error('Condition was not reached')
}

function requested(events: readonly PublishedEvent[]): AgentHostInteractionRequest[] {
  return events.flatMap(({ event }) => (
    event.type === 'host_interaction_requested' ? [event.request] : []
  ))
}

function createManualTimer() {
  let nextId = 1
  const callbacks = new Map<number, () => void>()
  const timer: CodexHostInteractionTimer = {
    setTimeout(callback) {
      const id = nextId++
      callbacks.set(id, callback)
      return id
    },
    clearTimeout(handle) {
      callbacks.delete(handle as number)
    },
  }
  return {
    timer,
    fireAll() {
      for (const [id, callback] of [...callbacks]) {
        callbacks.delete(id)
        callback()
      }
    },
  }
}

describe('CodexHostInteractionCoordinator turn correlation', () => {
  test('defers waiter projection until buffered file notifications are observed after bindTurn', async () => {
    const root = createWorkspace()
    writeFileSync(join(root, 'existing.ts'), 'before')
    const { coordinator, events } = createHarness()
    beginRun(coordinator, {
      profileId: 'profile-a',
      sessionId: 'session-a',
      runId: 'run-a',
      workspaceRoot: root,
      threadId: 'thread-a',
    })
    const handler = coordinator.createServerRequestHandler(profile('profile-a', root))

    const pending = startRequest(
      handler,
      'file-race',
      'item/fileChange/requestApproval',
      fileParams('thread-a', 'turn-a', 'file-a'),
    )

    coordinator.bindTurn('run-a', 'turn-a')
    coordinator.observeNotification('run-a', fileStarted(
      'thread-a',
      'turn-a',
      'file-a',
      [{
        path: 'existing.ts',
        kind: { type: 'update', move_path: null },
        diff: '@@ -1 +1 @@\n-before\n+after',
      }],
    ))

    await pending.completed
    expect(pending.envelopes).toEqual([{
      id: 'file-race',
      result: { decision: 'accept' },
    }])
    expect(requested(events)[0]?.interaction).toEqual({
      kind: 'file_change',
      reason: 'Apply the reviewed file change',
      grantRoot: null,
      changes: [{
        kind: 'update',
        path: join(root, 'existing.ts'),
        unifiedDiff: '@@ -1 +1 @@\n-before\n+after',
      }],
    })
  })

  test('releases an unbound waiter on close and on the bounded timer', async () => {
    const root = createWorkspace()
    const manual = createManualTimer()
    const { coordinator } = createHarness({
      timer: manual.timer,
      turnBindTimeoutMs: 10,
    })
    beginRun(coordinator, {
      profileId: 'profile-a',
      sessionId: 'session-close',
      runId: 'run-close',
      workspaceRoot: root,
      threadId: 'thread-close',
    })
    const handler = coordinator.createServerRequestHandler(profile('profile-a', root))
    const closed = startRequest(
      handler,
      'close-waiter',
      'item/commandExecution/requestApproval',
      commandParams(root, 'thread-close', 'turn-close', 'command-close'),
    )
    coordinator.closeRun('run-close', 'interrupted')
    await closed.completed
    expect(closed.envelopes).toEqual([{
      id: 'close-waiter',
      error: { code: -32602, message: 'Invalid params' },
    }])

    beginRun(coordinator, {
      profileId: 'profile-a',
      sessionId: 'session-timeout',
      runId: 'run-timeout',
      workspaceRoot: root,
      threadId: 'thread-timeout',
    })
    const timedOut = startRequest(
      handler,
      'timeout-waiter',
      'item/commandExecution/requestApproval',
      commandParams(root, 'thread-timeout', 'turn-timeout', 'command-timeout'),
    )
    manual.fireAll()
    await timedOut.completed
    expect(timedOut.envelopes).toEqual([{
      id: 'timeout-waiter',
      error: { code: -32602, message: 'Invalid params' },
    }])
  })

  test('does not revive a waiter when its run closes after bindTurn but before projection', async () => {
    const root = createWorkspace()
    const { coordinator, events } = createHarness()
    beginRun(coordinator, {
      profileId: 'profile-a',
      sessionId: 'session-a',
      runId: 'run-a',
      workspaceRoot: root,
      threadId: 'thread-a',
    })
    const pending = startRequest(
      coordinator.createServerRequestHandler(profile('profile-a', root)),
      'closed-after-bind',
      'item/commandExecution/requestApproval',
      commandParams(root, 'thread-a', 'turn-a', 'command-a'),
    )

    coordinator.bindTurn('run-a', 'turn-a')
    coordinator.closeRun('run-a', 'interrupted')

    await pending.completed
    expect(pending.envelopes).toEqual([{
      id: 'closed-after-bind',
      error: { code: -32602, message: 'Invalid params' },
    }])
    expect(requested(events)).toEqual([])
  })
})

describe('CodexHostInteractionCoordinator file snapshots', () => {
  test('uses the latest normalized patch and invalidates a stale snapshot on malformed changes', async () => {
    const root = createWorkspace()
    writeFileSync(join(root, 'existing.ts'), 'before')
    const { coordinator, events } = createHarness()
    beginRun(coordinator, {
      profileId: 'profile-a',
      sessionId: 'session-a',
      runId: 'run-a',
      workspaceRoot: root,
      threadId: 'thread-a',
      turnId: 'turn-a',
    })
    const handler = coordinator.createServerRequestHandler(profile('profile-a', root))
    const first = [{
      path: 'existing.ts',
      kind: { type: 'update', move_path: null },
      diff: 'first diff',
    }]
    const latest = [{
      path: 'existing.ts',
      kind: { type: 'update', move_path: null },
      diff: 'latest diff',
    }]
    coordinator.observeNotification('run-a', fileStarted('thread-a', 'turn-a', 'file-a', first))
    coordinator.observeNotification('run-a', filePatch('thread-a', 'turn-a', 'file-a', latest))

    expect(await invoke(
      handler,
      'latest-patch',
      'item/fileChange/requestApproval',
      fileParams('thread-a', 'turn-a', 'file-a'),
    )).toEqual([{ id: 'latest-patch', result: { decision: 'accept' } }])
    expect(requested(events)[0]?.interaction).toMatchObject({
      kind: 'file_change',
      changes: [{ unifiedDiff: 'latest diff' }],
    })

    coordinator.observeNotification('run-a', filePatch(
      'thread-a',
      'turn-a',
      'file-a',
      [],
    ))
    expect(await invoke(
      handler,
      'invalidated-patch',
      'item/fileChange/requestApproval',
      fileParams('thread-a', 'turn-a', 'file-a'),
    )).toEqual([{
      id: 'invalidated-patch',
      error: { code: -32602, message: 'Invalid params' },
    }])
  })

  test.skipIf(process.platform === 'win32')(
    'rejects a symlinked provider path before publishing file approval',
    async () => {
      const root = createWorkspace()
      const outside = createWorkspace()
      symlinkSync(outside, join(root, 'escape'))
      const { coordinator, events } = createHarness()
      beginRun(coordinator, {
        profileId: 'profile-a',
        sessionId: 'session-a',
        runId: 'run-a',
        workspaceRoot: root,
        threadId: 'thread-a',
        turnId: 'turn-a',
      })
      const handler = coordinator.createServerRequestHandler(profile('profile-a', root))
      coordinator.observeNotification('run-a', filePatch(
        'thread-a',
        'turn-a',
        'file-escape',
        [{ path: 'escape/new.ts', kind: { type: 'add' }, diff: 'escape diff' }],
      ))

      expect(await invoke(
        handler,
        'symlink-escape',
        'item/fileChange/requestApproval',
        fileParams('thread-a', 'turn-a', 'file-escape'),
      )).toEqual([{
        id: 'symlink-escape',
        error: { code: -32602, message: 'Invalid params' },
      }])
      expect(requested(events)).toEqual([])
    },
  )
})

describe('CodexHostInteractionCoordinator provider mappings', () => {
  test('keeps string and number provider request IDs distinct and resolves each exactly once', async () => {
    const root = createWorkspace()
    const { coordinator, service } = createHarness({ autoRespond: false })
    beginRun(coordinator, {
      profileId: 'profile-a',
      sessionId: 'session-a',
      runId: 'run-a',
      workspaceRoot: root,
      threadId: 'thread-a',
      turnId: 'turn-a',
    })
    const handler = coordinator.createServerRequestHandler(profile('profile-a', root))
    const stringRequest = startRequest(
      handler,
      '7',
      'item/commandExecution/requestApproval',
      commandParams(root, 'thread-a', 'turn-a', 'command-string'),
    )
    const numberRequest = startRequest(
      handler,
      7,
      'item/commandExecution/requestApproval',
      commandParams(root, 'thread-a', 'turn-a', 'command-number'),
    )
    await waitUntil(() => service.listPending().length === 2)

    coordinator.observeNotification('run-a', providerResolved('thread-a', '7'))
    await stringRequest.completed
    expect(stringRequest.envelopes).toEqual([{
      id: '7',
      result: { decision: 'cancel' },
    }])
    expect(service.listPending()).toHaveLength(1)

    coordinator.observeNotification('run-a', providerResolved('thread-a', 7))
    await numberRequest.completed
    expect(numberRequest.envelopes).toEqual([{
      id: 7,
      result: { decision: 'cancel' },
    }])
    expect(service.listPending()).toEqual([])
  })

  test('isolates equal provider IDs across profiles and runs', async () => {
    const rootA = createWorkspace()
    const rootB = createWorkspace()
    const { coordinator, service } = createHarness({ autoRespond: false })
    beginRun(coordinator, {
      profileId: 'profile-a',
      sessionId: 'session-a',
      runId: 'run-a',
      workspaceRoot: rootA,
      threadId: 'thread-a',
      turnId: 'turn-a',
    })
    beginRun(coordinator, {
      profileId: 'profile-b',
      sessionId: 'session-b',
      runId: 'run-b',
      workspaceRoot: rootB,
      threadId: 'thread-b',
      turnId: 'turn-b',
    })
    const handlerA = coordinator.createServerRequestHandler(profile('profile-a', rootA))
    const handlerB = coordinator.createServerRequestHandler(profile('profile-b', rootB))
    const requestA = startRequest(
      handlerA,
      1,
      'item/commandExecution/requestApproval',
      commandParams(rootA, 'thread-a', 'turn-a', 'command-a'),
    )
    const requestB = startRequest(
      handlerB,
      1,
      'item/commandExecution/requestApproval',
      commandParams(rootB, 'thread-b', 'turn-b', 'command-b'),
    )
    await waitUntil(() => service.listPending().length === 2)

    coordinator.observeNotification('run-b', providerResolved('thread-a', 1))
    expect(service.listPending()).toHaveLength(2)
    coordinator.observeNotification('run-b', providerResolved('thread-b', 1))
    await requestB.completed
    expect(service.listPending()).toHaveLength(1)
    coordinator.observeNotification('run-a', providerResolved('thread-a', 1))
    await requestA.completed
    expect(service.listPending()).toEqual([])
  })

  test('denies a duplicate active mapping without deleting the original', async () => {
    const root = createWorkspace()
    const { coordinator, service } = createHarness({ autoRespond: false })
    beginRun(coordinator, {
      profileId: 'profile-a',
      sessionId: 'session-a',
      runId: 'run-a',
      workspaceRoot: root,
      threadId: 'thread-a',
      turnId: 'turn-a',
    })
    const handler = coordinator.createServerRequestHandler(profile('profile-a', root))
    const original = startRequest(
      handler,
      'duplicate',
      'item/commandExecution/requestApproval',
      commandParams(root, 'thread-a', 'turn-a', 'command-original'),
    )
    await waitUntil(() => service.listPending().length === 1)

    expect(await invoke(
      handler,
      'duplicate',
      'item/commandExecution/requestApproval',
      commandParams(root, 'thread-a', 'turn-a', 'command-conflict'),
    )).toEqual([{
      id: 'duplicate',
      result: { decision: 'decline' },
    }])
    expect(service.listPending()).toHaveLength(1)

    coordinator.observeNotification('run-a', providerResolved('thread-a', 'duplicate'))
    await original.completed
    expect(original.envelopes).toEqual([{
      id: 'duplicate',
      result: { decision: 'cancel' },
    }])
  })
})

describe('CodexHostInteractionCoordinator lifecycle', () => {
  test('closeRun cancels only its run and dispose cancels all remaining runs idempotently', async () => {
    const rootA = createWorkspace()
    const rootB = createWorkspace()
    const { coordinator, service } = createHarness({ autoRespond: false })
    beginRun(coordinator, {
      profileId: 'profile-a',
      sessionId: 'session-a',
      runId: 'run-a',
      workspaceRoot: rootA,
      threadId: 'thread-a',
      turnId: 'turn-a',
    })
    beginRun(coordinator, {
      profileId: 'profile-b',
      sessionId: 'session-b',
      runId: 'run-b',
      workspaceRoot: rootB,
      threadId: 'thread-b',
      turnId: 'turn-b',
    })
    const requestA = startRequest(
      coordinator.createServerRequestHandler(profile('profile-a', rootA)),
      'close-a',
      'item/commandExecution/requestApproval',
      commandParams(rootA, 'thread-a', 'turn-a', 'command-a'),
    )
    const requestB = startRequest(
      coordinator.createServerRequestHandler(profile('profile-b', rootB)),
      'dispose-b',
      'item/commandExecution/requestApproval',
      commandParams(rootB, 'thread-b', 'turn-b', 'command-b'),
    )
    await waitUntil(() => service.listPending().length === 2)

    coordinator.closeRun('run-a', 'interrupted')
    await requestA.completed
    expect(requestA.envelopes).toEqual([{
      id: 'close-a',
      result: { decision: 'cancel' },
    }])
    expect(service.listPending()).toHaveLength(1)

    coordinator.dispose()
    coordinator.dispose()
    await requestB.completed
    expect(requestB.envelopes).toEqual([{
      id: 'dispose-b',
      result: { decision: 'cancel' },
    }])
    expect(service.listPending()).toEqual([])
    expect(() => coordinator.beginRun({
      profileId: 'profile-c',
      sessionId: 'session-c',
      runId: 'run-c',
      workspaceRoot: rootA,
    })).toThrow(CodexHostInteractionCoordinatorError)
  })

  test('rejects conflicting thread bindings within one profile', () => {
    const rootA = createWorkspace()
    const rootB = createWorkspace()
    const { coordinator } = createHarness()
    beginRun(coordinator, {
      profileId: 'profile-a',
      sessionId: 'session-a',
      runId: 'run-a',
      workspaceRoot: rootA,
      threadId: 'shared-thread',
    })
    beginRun(coordinator, {
      profileId: 'profile-a',
      sessionId: 'session-b',
      runId: 'run-b',
      workspaceRoot: rootB,
    })
    expect(() => coordinator.bindThread('run-b', 'shared-thread')).toThrow(
      CodexHostInteractionCoordinatorError,
    )
  })
})
