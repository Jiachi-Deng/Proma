import { describe, expect, test } from 'bun:test'
import type {
  AgentHostApprovalAction,
  AgentHostInteractionRequest,
  AgentHostInteractionResponse,
} from '@proma/shared'
import {
  AgentHostInteractionService,
  type AgentHostInteractionEvent,
  type AgentHostInteractionTimer,
} from '../../agent-host-interaction-service'
import type {
  AppServerRequest,
  AppServerRequestId,
  AppServerRequestResponder,
} from './app-server-transport'
import {
  CodexServerRequestBridge,
  type CodexProviderRequestMapping,
  type CodexProviderRequestMappingLifecycle,
  type CodexServerRequestResolution,
  type CodexServerRequestResolutionInput,
  type CodexServerRequestResolver,
} from './codex-server-request-bridge'

const WORKSPACE_ROOT = '/workspace/proma'
const BASE_CHANGES = [
  {
    kind: 'create' as const,
    path: `${WORKSPACE_ROOT}/src/created.ts`,
    unifiedDiff: '@@ -0,0 +1 @@\n+created\n',
  },
  {
    kind: 'update' as const,
    path: `${WORKSPACE_ROOT}/src/updated.ts`,
    unifiedDiff: '@@ -1 +1 @@\n-old\n+updated\n',
  },
  {
    kind: 'delete' as const,
    path: `${WORKSPACE_ROOT}/src/deleted.ts`,
    unifiedDiff: '@@ -1 +0,0 @@\n-deleted\n',
  },
  {
    kind: 'rename' as const,
    path: `${WORKSPACE_ROOT}/src/old-name.ts`,
    destinationPath: `${WORKSPACE_ROOT}/src/new-name.ts`,
    unifiedDiff: '',
  },
]

const BASE_RESOLUTION: CodexServerRequestResolution = {
  sessionId: 'session-1',
  runId: 'run-1',
  providerSessionId: 'thread-1',
  workspaceRoot: WORKSPACE_ROOT,
  changes: BASE_CHANGES,
}

const COMMAND_PARAMS = {
  threadId: 'thread-1',
  turnId: 'turn-1',
  itemId: 'command-1',
  startedAtMs: 1_725_000_000_000,
  command: 'bun test bridge',
  cwd: WORKSPACE_ROOT,
  reason: 'Run the targeted test',
}

const FILE_PARAMS = {
  threadId: 'thread-1',
  turnId: 'turn-1',
  itemId: 'file-1',
  startedAtMs: 1_725_000_000_001,
  reason: 'Apply the reviewed patch',
  grantRoot: `${WORKSPACE_ROOT}/src`,
}

const REQUESTED_PERMISSIONS = {
  network: { enabled: true },
  fileSystem: {
    read: [`${WORKSPACE_ROOT}/readable`],
    write: [`${WORKSPACE_ROOT}/writable`],
    globScanMaxDepth: 4,
    entries: [{
      path: { type: 'path' as const, path: `${WORKSPACE_ROOT}/entry-write` },
      access: 'write' as const,
    }],
  },
}

const PERMISSIONS_PARAMS = {
  threadId: 'thread-1',
  turnId: 'turn-1',
  itemId: 'permissions-1',
  environmentId: null,
  startedAtMs: 1_725_000_000_002,
  cwd: WORKSPACE_ROOT,
  reason: 'Write generated artifacts',
  permissions: REQUESTED_PERMISSIONS,
}

const USER_INPUT_PARAMS = {
  threadId: 'thread-1',
  turnId: 'turn-1',
  itemId: 'input-1',
  questions: [
    {
      id: 'detail-level',
      header: 'Detail',
      question: 'How much detail?',
      isOther: false,
      isSecret: false,
      options: [
        { label: 'Concise', description: 'Only the result' },
        { label: 'Detailed', description: 'Result and rationale' },
      ],
    },
    {
      id: 'access-token',
      header: 'Token',
      question: 'Provide the temporary token',
      isOther: true,
      isSecret: true,
      options: null,
    },
  ],
}

type PublishedEvent = {
  readonly sessionId: string
  readonly event: AgentHostInteractionEvent
}

type ResponseEnvelope =
  | { readonly id: AppServerRequestId; readonly result: unknown }
  | {
    readonly id: AppServerRequestId
    readonly error: { readonly code: number; readonly message: string; readonly data?: unknown }
  }

interface BrokerHarnessOptions {
  readonly action?: AgentHostApprovalAction
  readonly secret?: string
  readonly cancelUserInput?: boolean
  readonly createId?: () => string
  readonly timer?: AgentHostInteractionTimer
  readonly timeoutMs?: number
  readonly publishThrows?: boolean
  readonly autoRespond?: boolean
  readonly resolve?: CodexServerRequestResolver
  readonly mappingLifecycle?: CodexProviderRequestMappingLifecycle
  readonly onPublish?: (event: AgentHostInteractionEvent) => void
}

interface CapturingResponderOptions {
  readonly rejectResult?: boolean
  readonly rejectError?: boolean
  readonly preclaimed?: boolean
}

function createBrokerHarness(options: BrokerHarnessOptions = {}) {
  const events: PublishedEvent[] = []
  const resolverInputs: CodexServerRequestResolutionInput[] = []
  let nextId = 1
  let service!: AgentHostInteractionService

  service = new AgentHostInteractionService({
    createId: options.createId ?? (() => `host-request-${nextId++}`),
    now: () => 1_725_000_100_000 + nextId,
    timer: options.timer,
    timeoutMs: options.timeoutMs,
    publish(sessionId, event) {
      events.push({ sessionId, event: structuredClone(event) })
      options.onPublish?.(event)
      if (options.publishThrows && event.type === 'host_interaction_requested') {
        throw new Error('publisher payload is private')
      }
      if (options.autoRespond === false || event.type !== 'host_interaction_requested') return
      service.respond(rendererResponse(
        event.request,
        options.action ?? 'allow_once',
        options.secret ?? 'temporary-secret',
        options.cancelUserInput ?? false,
      ))
    },
  })

  const resolve: CodexServerRequestResolver = async (input) => {
    resolverInputs.push(structuredClone(input))
    if (options.resolve) return options.resolve(input)
    return BASE_RESOLUTION
  }
  const bridge = new CodexServerRequestBridge({
    profileId: 'profile-1',
    interactionService: service,
    resolve,
    mappingLifecycle: options.mappingLifecycle,
  })

  return { bridge, events, resolverInputs, service }
}

function rendererResponse(
  request: AgentHostInteractionRequest,
  action: AgentHostApprovalAction,
  secret: string,
  cancelUserInput: boolean,
): AgentHostInteractionResponse {
  const identity = {
    requestId: request.requestId,
    sessionId: request.sessionId,
    turnId: request.turnId,
    itemId: request.itemId,
  }
  if (request.interaction.kind === 'user_input') {
    return cancelUserInput
      ? { type: 'user_input', action: 'cancel', ...identity }
      : {
        type: 'user_input',
        action: 'submit',
        ...identity,
        answers: {
          'detail-level': ['Detailed'],
          'access-token': [secret],
        },
      }
  }
  return {
    type: 'approval',
    interactionKind: request.interaction.kind,
    action,
    ...identity,
  }
}

function capturingResponder(
  id: AppServerRequestId,
  options: CapturingResponderOptions = {},
): { responder: AppServerRequestResponder; envelopes: ResponseEnvelope[] } {
  const envelopes: ResponseEnvelope[] = []
  let claimed = options.preclaimed ?? false
  const claim = (): Promise<void> | null => {
    if (claimed) return Promise.reject(new Error('duplicate responder call'))
    claimed = true
    return null
  }

  return {
    envelopes,
    responder: {
      result(value) {
        const duplicate = claim()
        if (duplicate) return duplicate
        if (options.rejectResult) return Promise.reject(new Error('transport closed'))
        envelopes.push({ id, result: structuredClone(value) })
        return Promise.resolve()
      },
      error(error) {
        const duplicate = claim()
        if (duplicate) return duplicate
        if (options.rejectError) return Promise.reject(new Error('transport closed'))
        envelopes.push({ id, error: structuredClone(error) })
        return Promise.resolve()
      },
    },
  }
}

function serverRequest(
  id: AppServerRequestId,
  method: string,
  params: unknown,
): AppServerRequest {
  return { id, method, params }
}

function requested(events: PublishedEvent[]): AgentHostInteractionRequest[] {
  return events.flatMap(({ event }) =>
    event.type === 'host_interaction_requested' ? [event.request] : [])
}

function createMappingRecorder(): {
  readonly mapped: CodexProviderRequestMapping[]
  readonly settled: CodexProviderRequestMapping[]
  readonly lifecycle: CodexProviderRequestMappingLifecycle
} {
  const mapped: CodexProviderRequestMapping[] = []
  const settled: CodexProviderRequestMapping[] = []
  return {
    mapped,
    settled,
    lifecycle: {
      mapped(mapping) {
        mapped.push(structuredClone(mapping))
      },
      settled(mapping) {
        settled.push(structuredClone(mapping))
      },
    },
  }
}

async function invoke(
  bridge: CodexServerRequestBridge,
  id: AppServerRequestId,
  method: string,
  params: unknown,
  responderOptions: CapturingResponderOptions = {},
): Promise<ResponseEnvelope[]> {
  const { responder, envelopes } = capturingResponder(id, responderOptions)
  await bridge.handle(serverRequest(id, method, params), responder)
  return envelopes
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (predicate()) return
    await Bun.sleep(0)
  }
  throw new Error('Timed out waiting for bridge state')
}

class FakeTimer implements AgentHostInteractionTimer {
  private readonly callbacks = new Map<number, () => void>()
  private nextHandle = 1

  setTimeout(callback: () => void): number {
    const handle = this.nextHandle++
    this.callbacks.set(handle, callback)
    return handle
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === 'number') this.callbacks.delete(handle)
  }

  fireAll(): void {
    for (const [handle, callback] of [...this.callbacks]) {
      this.callbacks.delete(handle)
      callback()
    }
  }
}

describe('CodexServerRequestBridge protocol mapping', () => {
  test('maps all four methods to renderer-safe requests and exact provider responses', async () => {
    const secret = 'only-provider-sees-this-secret'
    const mappings = createMappingRecorder()
    const harness = createBrokerHarness({
      secret,
      mappingLifecycle: mappings.lifecycle,
    })

    const command = await invoke(
      harness.bridge,
      'provider-command-id',
      'item/commandExecution/requestApproval',
      COMMAND_PARAMS,
    )
    const file = await invoke(
      harness.bridge,
      42,
      'item/fileChange/requestApproval',
      FILE_PARAMS,
    )
    const permissions = await invoke(
      harness.bridge,
      'provider-permissions-id',
      'item/permissions/requestApproval',
      PERMISSIONS_PARAMS,
    )
    const input = await invoke(
      harness.bridge,
      73,
      'item/tool/requestUserInput',
      USER_INPUT_PARAMS,
    )

    expect(command).toEqual([{
      id: 'provider-command-id',
      result: { decision: 'accept' },
    }])
    expect(file).toEqual([{ id: 42, result: { decision: 'accept' } }])
    expect(permissions).toEqual([{
      id: 'provider-permissions-id',
      result: { permissions: REQUESTED_PERMISSIONS, scope: 'turn' },
    }])
    expect(input).toEqual([{
      id: 73,
      result: {
        answers: {
          'detail-level': { answers: ['Detailed'] },
          'access-token': { answers: [secret] },
        },
      },
    }])

    expect(harness.resolverInputs).toEqual([
      { profileId: 'profile-1', threadId: 'thread-1', turnId: 'turn-1', itemId: 'command-1' },
      { profileId: 'profile-1', threadId: 'thread-1', turnId: 'turn-1', itemId: 'file-1' },
      { profileId: 'profile-1', threadId: 'thread-1', turnId: 'turn-1', itemId: 'permissions-1' },
      { profileId: 'profile-1', threadId: 'thread-1', turnId: 'turn-1', itemId: 'input-1' },
    ])
    expect(harness.resolverInputs.every(inputValue => !('id' in inputValue))).toBe(true)

    const interactions = requested(harness.events).map(request => request.interaction)
    expect(interactions).toEqual([
      {
        kind: 'command_execution',
        command: 'bun test bridge',
        cwd: WORKSPACE_ROOT,
        reason: 'Run the targeted test',
      },
      {
        kind: 'file_change',
        reason: 'Apply the reviewed patch',
        grantRoot: `${WORKSPACE_ROOT}/src`,
        changes: BASE_CHANGES,
      },
      {
        kind: 'permissions',
        cwd: WORKSPACE_ROOT,
        reason: 'Write generated artifacts',
        requestedPermissionProfile: {
          network: { access: 'outbound' },
          fileSystem: [
            { path: `${WORKSPACE_ROOT}/readable`, access: 'read' },
            { path: `${WORKSPACE_ROOT}/writable`, access: 'write' },
            { path: `${WORKSPACE_ROOT}/entry-write`, access: 'write' },
          ],
        },
      },
      {
        kind: 'user_input',
        questions: [
          {
            id: 'detail-level',
            header: 'Detail',
            question: 'How much detail?',
            allowsOther: false,
            isSecret: false,
            options: [
              { label: 'Concise', description: 'Only the result' },
              { label: 'Detailed', description: 'Result and rationale' },
            ],
          },
          {
            id: 'access-token',
            header: 'Token',
            question: 'Provide the temporary token',
            allowsOther: true,
            isSecret: true,
            options: null,
          },
        ],
      },
    ])
    for (const request of requested(harness.events)) {
      expect(request).not.toHaveProperty('providerRequestId')
      expect(request).not.toHaveProperty('hostRequestId')
      expect(request).not.toHaveProperty('profileId')
      expect(request).not.toHaveProperty('id')
    }
    expect(JSON.stringify(harness.events)).not.toContain(secret)
    expect(JSON.stringify(mappings)).not.toContain(secret)
    expect(mappings.mapped.map(({ providerRequestId }) => providerRequestId)).toEqual([
      'provider-command-id',
      42,
      'provider-permissions-id',
      73,
    ])
    expect(mappings.settled).toEqual(mappings.mapped)
  })

  test('maps every command and file approval action exactly', async () => {
    const expected = {
      allow_once: 'accept',
      allow_session: 'acceptForSession',
      deny: 'decline',
      cancel: 'cancel',
    } as const

    for (const method of [
      'item/commandExecution/requestApproval',
      'item/fileChange/requestApproval',
    ] as const) {
      for (const action of Object.keys(expected) as AgentHostApprovalAction[]) {
        const mappings = createMappingRecorder()
        const harness = createBrokerHarness({
          action,
          mappingLifecycle: mappings.lifecycle,
        })
        const envelopes = await invoke(
          harness.bridge,
          `${method}:${action}`,
          method,
          method.includes('commandExecution') ? COMMAND_PARAMS : FILE_PARAMS,
        )
        expect(envelopes).toEqual([{
          id: `${method}:${action}`,
          result: { decision: expected[action] },
        }])
        expect(mappings.mapped).toHaveLength(1)
        expect(mappings.settled).toEqual(mappings.mapped)
      }
    }
  })

  test('rejects unknown and legacy methods without resolving or publishing', async () => {
    const harness = createBrokerHarness()
    for (const [index, method] of [
      'future/serverRequest',
      'applyPatchApproval',
      'execCommandApproval',
    ].entries()) {
      expect(await invoke(harness.bridge, index, method, {})).toEqual([{
        id: index,
        error: { code: -32601, message: 'Method not found' },
      }])
    }
    expect(harness.resolverInputs).toEqual([])
    expect(harness.events).toEqual([])
  })
})

describe('CodexServerRequestBridge private provider mapping lifecycle', () => {
  test('maps after pending storage but before synchronous reentrant publish', async () => {
    const order: string[] = []
    const mapped: CodexProviderRequestMapping[] = []
    const settled: CodexProviderRequestMapping[] = []
    const harness = createBrokerHarness({
      mappingLifecycle: {
        mapped(mapping) {
          order.push('mapped')
          expect(Object.isFrozen(mapping)).toBe(true)
          mapped.push(structuredClone(mapping))
          expect(harness.service.listPending().map(request => request.requestId)).toEqual([
            mapping.hostRequestId,
          ])
        },
        settled(mapping) {
          order.push('settled')
          settled.push(structuredClone(mapping))
        },
      },
      onPublish(event) {
        if (event.type === 'host_interaction_requested') order.push('publish')
      },
    })

    expect(await invoke(
      harness.bridge,
      'provider-string-id',
      'item/commandExecution/requestApproval',
      COMMAND_PARAMS,
    )).toEqual([{
      id: 'provider-string-id',
      result: { decision: 'accept' },
    }])

    expect(order).toEqual(['mapped', 'publish', 'settled'])
    expect(mapped).toEqual([{
      profileId: 'profile-1',
      providerRequestId: 'provider-string-id',
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'command-1',
      hostRequestId: 'host-request-1',
    }])
    expect(settled).toEqual(mapped)
    expect(Object.keys(mapped[0]!).sort()).toEqual([
      'hostRequestId',
      'itemId',
      'profileId',
      'providerRequestId',
      'threadId',
      'turnId',
    ])
  })

  test('keeps concurrent string and number provider request IDs isolated', async () => {
    const mappings = createMappingRecorder()
    const harness = createBrokerHarness({
      autoRespond: false,
      mappingLifecycle: mappings.lifecycle,
    })
    const firstResponder = capturingResponder('provider-string')
    const secondResponder = capturingResponder(2048)
    const firstHandle = harness.bridge.handle(
      serverRequest(
        'provider-string',
        'item/commandExecution/requestApproval',
        COMMAND_PARAMS,
      ),
      firstResponder.responder,
    )
    const secondHandle = harness.bridge.handle(
      serverRequest(
        2048,
        'item/commandExecution/requestApproval',
        {
          ...COMMAND_PARAMS,
          turnId: 'turn-2',
          itemId: 'command-2',
          startedAtMs: COMMAND_PARAMS.startedAtMs + 1,
        },
      ),
      secondResponder.responder,
    )

    await waitUntil(() => harness.service.listPending().length === 2)
    const pendingByItem = new Map(
      harness.service.listPending().map(request => [request.itemId, request]),
    )
    const firstRequest = pendingByItem.get('command-1')!
    const secondRequest = pendingByItem.get('command-2')!

    expect(harness.service.respond(rendererResponse(
      secondRequest,
      'deny',
      'unused-secret',
      false,
    ))).toEqual({ accepted: true })
    expect(harness.service.respond(rendererResponse(
      firstRequest,
      'allow_once',
      'unused-secret',
      false,
    ))).toEqual({ accepted: true })
    await Promise.all([firstHandle, secondHandle])

    expect(firstResponder.envelopes).toEqual([{
      id: 'provider-string',
      result: { decision: 'accept' },
    }])
    expect(secondResponder.envelopes).toEqual([{
      id: 2048,
      result: { decision: 'decline' },
    }])
    expect(mappings.mapped).toHaveLength(2)
    expect(mappings.settled).toHaveLength(2)

    const mappedByProvider = new Map(
      mappings.mapped.map(mapping => [mapping.providerRequestId, mapping]),
    )
    expect(mappedByProvider.get('provider-string')).toMatchObject({
      hostRequestId: firstRequest.requestId,
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'command-1',
    })
    expect(mappedByProvider.get(2048)).toMatchObject({
      hostRequestId: secondRequest.requestId,
      threadId: 'thread-1',
      turnId: 'turn-2',
      itemId: 'command-2',
    })
    for (const request of requested(harness.events)) {
      expect(request).not.toHaveProperty('profileId')
      expect(request).not.toHaveProperty('providerRequestId')
      expect(request).not.toHaveProperty('hostRequestId')
    }
    for (const mapping of mappings.mapped) {
      expect(mappings.settled.filter(settledMapping =>
        settledMapping.providerRequestId === mapping.providerRequestId)).toEqual([mapping])
    }
  })

  test('fails closed when mapped or settled callbacks throw without leaking callback data', async () => {
    const privateCallbackPayload = 'private-mapping-secret'
    const mappedSettlements: CodexProviderRequestMapping[] = []
    const mappedFailure = createBrokerHarness({
      mappingLifecycle: {
        mapped() {
          throw new Error(privateCallbackPayload)
        },
        settled(mapping) {
          mappedSettlements.push(structuredClone(mapping))
        },
      },
    })
    const mappedFailureResponse = await invoke(
      mappedFailure.bridge,
      'mapped-failure',
      'item/commandExecution/requestApproval',
      COMMAND_PARAMS,
    )
    expect(mappedFailureResponse).toEqual([{
      id: 'mapped-failure',
      result: { decision: 'decline' },
    }])
    expect(mappedFailure.events).toEqual([])
    expect(mappedSettlements).toHaveLength(1)

    const mappedRecords: CodexProviderRequestMapping[] = []
    let settledCalls = 0
    const settledFailure = createBrokerHarness({
      secret: privateCallbackPayload,
      mappingLifecycle: {
        mapped(mapping) {
          mappedRecords.push(structuredClone(mapping))
        },
        settled() {
          settledCalls += 1
          throw new Error(privateCallbackPayload)
        },
      },
    })
    const settledFailureResponse = await invoke(
      settledFailure.bridge,
      77,
      'item/tool/requestUserInput',
      USER_INPUT_PARAMS,
    )
    expect(settledFailureResponse).toEqual([{
      id: 77,
      result: { answers: {} },
    }])
    expect(settledCalls).toBe(1)
    expect(JSON.stringify({
      mappedFailureResponse,
      mappedEvents: mappedFailure.events,
      mappedSettlements,
      settledFailureResponse,
      settledEvents: settledFailure.events,
      mappedRecords,
    })).not.toContain(privateCallbackPayload)
  })
})

describe('CodexServerRequestBridge validation', () => {
  test('returns exact invalid-params errors for malformed and unresolved correlations', async () => {
    const cases: Array<{
      params: unknown
      resolve?: CodexServerRequestResolver
    }> = [
      { params: { ...COMMAND_PARAMS, itemId: undefined } },
      { params: { ...COMMAND_PARAMS, startedAtMs: 1.5 } },
      { params: COMMAND_PARAMS, resolve: () => null },
      {
        params: COMMAND_PARAMS,
        resolve: () => ({ ...BASE_RESOLUTION, providerSessionId: 'thread-other' }),
      },
      {
        params: COMMAND_PARAMS,
        resolve: () => ({ ...BASE_RESOLUTION, workspaceRoot: '/workspace/other' }),
      },
    ]

    for (const [index, testCase] of cases.entries()) {
      const harness = createBrokerHarness({ resolve: testCase.resolve })
      expect(await invoke(
        harness.bridge,
        `invalid-${index}`,
        'item/commandExecution/requestApproval',
        testCase.params,
      )).toEqual([{
        id: `invalid-${index}`,
        error: { code: -32602, message: 'Invalid params' },
      }])
      expect(harness.events).toEqual([])
    }
  })

  test('fails closed on relative, traversing, and workspace-escaping paths', async () => {
    const cases: Array<{
      method: string
      params: unknown
      resolution: CodexServerRequestResolution
    }> = [
      {
        method: 'item/commandExecution/requestApproval',
        params: { ...COMMAND_PARAMS, cwd: 'relative/workspace' },
        resolution: BASE_RESOLUTION,
      },
      {
        method: 'item/commandExecution/requestApproval',
        params: { ...COMMAND_PARAMS, cwd: `${WORKSPACE_ROOT}/../outside` },
        resolution: BASE_RESOLUTION,
      },
      {
        method: 'item/fileChange/requestApproval',
        params: FILE_PARAMS,
        resolution: {
          ...BASE_RESOLUTION,
          changes: [{ kind: 'update', path: 'src/a.ts', unifiedDiff: '' }],
        },
      },
      {
        method: 'item/fileChange/requestApproval',
        params: FILE_PARAMS,
        resolution: {
          ...BASE_RESOLUTION,
          changes: [{ kind: 'update', path: '/outside/a.ts', unifiedDiff: '' }],
        },
      },
      {
        method: 'item/fileChange/requestApproval',
        params: { ...FILE_PARAMS, grantRoot: '/outside' },
        resolution: BASE_RESOLUTION,
      },
      {
        method: 'item/permissions/requestApproval',
        params: {
          ...PERMISSIONS_PARAMS,
          permissions: {
            network: null,
            fileSystem: { read: null, write: ['/outside'] },
          },
        },
        resolution: BASE_RESOLUTION,
      },
    ]

    for (const [index, testCase] of cases.entries()) {
      const harness = createBrokerHarness({ resolve: () => testCase.resolution })
      expect(await invoke(
        harness.bridge,
        `path-${index}`,
        testCase.method,
        testCase.params,
      )).toEqual([{
        id: `path-${index}`,
        error: { code: -32602, message: 'Invalid params' },
      }])
      expect(harness.events).toEqual([])
    }
  })

  test('requires correlated non-empty resolver file changes and preserves every diff', async () => {
    for (const changes of [undefined, []] as const) {
      const harness = createBrokerHarness({
        resolve: () => ({ ...BASE_RESOLUTION, changes }),
      })
      expect(await invoke(
        harness.bridge,
        'missing-changes',
        'item/fileChange/requestApproval',
        FILE_PARAMS,
      )).toEqual([{
        id: 'missing-changes',
        error: { code: -32602, message: 'Invalid params' },
      }])
    }

    const valid = createBrokerHarness()
    expect(await invoke(
      valid.bridge,
      'valid-changes',
      'item/fileChange/requestApproval',
      FILE_PARAMS,
    )).toEqual([{ id: 'valid-changes', result: { decision: 'accept' } }])
    expect(requested(valid.events)[0]?.interaction).toEqual({
      kind: 'file_change',
      reason: FILE_PARAMS.reason,
      grantRoot: FILE_PARAMS.grantRoot,
      changes: BASE_CHANGES,
    })
  })
})

describe('CodexServerRequestBridge permissions', () => {
  test('grants only the original positive profile with turn or session scope', async () => {
    for (const [action, scope] of [
      ['allow_once', 'turn'],
      ['allow_session', 'session'],
    ] as const) {
      const harness = createBrokerHarness({ action })
      expect(await invoke(
        harness.bridge,
        `permissions-${scope}`,
        'item/permissions/requestApproval',
        PERMISSIONS_PARAMS,
      )).toEqual([{
        id: `permissions-${scope}`,
        result: { permissions: REQUESTED_PERMISSIONS, scope },
      }])
    }

    const fileOnly = {
      ...PERMISSIONS_PARAMS,
      permissions: {
        network: null,
        fileSystem: { read: null, write: [`${WORKSPACE_ROOT}/only-write`] },
      },
    }
    const harness = createBrokerHarness()
    expect(await invoke(
      harness.bridge,
      'file-only',
      'item/permissions/requestApproval',
      fileOnly,
    )).toEqual([{
      id: 'file-only',
      result: {
        permissions: { fileSystem: fileOnly.permissions.fileSystem },
        scope: 'turn',
      },
    }])
  })

  test('returns an empty turn grant for deny and cancel', async () => {
    for (const action of ['deny', 'cancel'] as const) {
      const harness = createBrokerHarness({ action })
      expect(await invoke(
        harness.bridge,
        `permissions-${action}`,
        'item/permissions/requestApproval',
        PERMISSIONS_PARAMS,
      )).toEqual([{
        id: `permissions-${action}`,
        result: { permissions: {}, scope: 'turn' },
      }])
    }
  })

  test('rejects empty, extended, and unrepresentable permission profiles', async () => {
    const invalidProfiles: unknown[] = [
      { network: null, fileSystem: null },
      { network: { enabled: true, expanded: true }, fileSystem: null },
      {
        network: null,
        fileSystem: {
          read: null,
          write: null,
          entries: [{
            path: { type: 'glob_pattern', pattern: `${WORKSPACE_ROOT}/**` },
            access: 'write',
          }],
        },
      },
      {
        network: null,
        fileSystem: {
          read: null,
          write: null,
          entries: [{
            path: { type: 'special', value: { kind: 'project_roots', subpath: null } },
            access: 'read',
          }],
        },
      },
    ]

    for (const [index, permissions] of invalidProfiles.entries()) {
      const harness = createBrokerHarness()
      expect(await invoke(
        harness.bridge,
        `invalid-permissions-${index}`,
        'item/permissions/requestApproval',
        { ...PERMISSIONS_PARAMS, permissions },
      )).toEqual([{
        id: `invalid-permissions-${index}`,
        error: { code: -32602, message: 'Invalid params' },
      }])
      expect(harness.events).toEqual([])
    }
  })
})

describe('CodexServerRequestBridge broker failures', () => {
  test('returns empty user input on renderer cancel without eventizing secret answers', async () => {
    const harness = createBrokerHarness({ cancelUserInput: true })
    expect(await invoke(
      harness.bridge,
      'input-cancel',
      'item/tool/requestUserInput',
      USER_INPUT_PARAMS,
    )).toEqual([{
      id: 'input-cancel',
      result: { answers: {} },
    }])
    expect(JSON.stringify(harness.events)).not.toContain('temporary-secret')
  })

  test('converts timeout and cancellation into protocol cancel responses', async () => {
    const timer = new FakeTimer()
    const timeoutMappings = createMappingRecorder()
    const timedOut = createBrokerHarness({
      autoRespond: false,
      timer,
      timeoutMs: 10,
      mappingLifecycle: timeoutMappings.lifecycle,
    })
    const timeoutResponder = capturingResponder('timeout')
    const timeoutHandle = timedOut.bridge.handle(
      serverRequest('timeout', 'item/commandExecution/requestApproval', COMMAND_PARAMS),
      timeoutResponder.responder,
    )
    await waitUntil(() => timedOut.service.listPending().length === 1)
    timer.fireAll()
    await timeoutHandle
    expect(timeoutResponder.envelopes).toEqual([{
      id: 'timeout',
      result: { decision: 'cancel' },
    }])
    expect(timeoutMappings.mapped).toHaveLength(1)
    expect(timeoutMappings.settled).toEqual(timeoutMappings.mapped)

    const cancelMappings = createMappingRecorder()
    const cancelled = createBrokerHarness({
      autoRespond: false,
      mappingLifecycle: cancelMappings.lifecycle,
    })
    const cancelResponder = capturingResponder('interrupted')
    const cancelHandle = cancelled.bridge.handle(
      serverRequest('interrupted', 'item/commandExecution/requestApproval', COMMAND_PARAMS),
      cancelResponder.responder,
    )
    await waitUntil(() => cancelled.service.listPending().length === 1)
    expect(cancelled.service.cancelRun('run-1', 'interrupted')).toBe(1)
    await cancelHandle
    expect(cancelResponder.envelopes).toEqual([{
      id: 'interrupted',
      result: { decision: 'cancel' },
    }])
    expect(cancelMappings.mapped).toHaveLength(1)
    expect(cancelMappings.settled).toEqual(cancelMappings.mapped)
  })

  test('converts disposed, publish-failed, and duplicate broker states safely', async () => {
    const disposed = createBrokerHarness()
    disposed.service.dispose()
    expect(await invoke(
      disposed.bridge,
      'disposed',
      'item/commandExecution/requestApproval',
      COMMAND_PARAMS,
    )).toEqual([{
      id: 'disposed',
      result: { decision: 'cancel' },
    }])

    const publishFailureMappings = createMappingRecorder()
    const publishFailed = createBrokerHarness({
      publishThrows: true,
      mappingLifecycle: publishFailureMappings.lifecycle,
    })
    expect(await invoke(
      publishFailed.bridge,
      'publish-failed',
      'item/commandExecution/requestApproval',
      COMMAND_PARAMS,
    )).toEqual([{
      id: 'publish-failed',
      result: { decision: 'decline' },
    }])
    expect(publishFailureMappings.mapped).toHaveLength(1)
    expect(publishFailureMappings.settled).toEqual(publishFailureMappings.mapped)

    const duplicate = createBrokerHarness({
      autoRespond: false,
      createId: () => 'duplicate-host-id',
    })
    const firstResponder = capturingResponder('first')
    const firstHandle = duplicate.bridge.handle(
      serverRequest('first', 'item/commandExecution/requestApproval', COMMAND_PARAMS),
      firstResponder.responder,
    )
    await waitUntil(() => duplicate.service.listPending().length === 1)

    expect(await invoke(
      duplicate.bridge,
      'second',
      'item/commandExecution/requestApproval',
      { ...COMMAND_PARAMS, itemId: 'command-2' },
    )).toEqual([{
      id: 'second',
      result: { decision: 'decline' },
    }])
    expect(duplicate.service.cancelRun('run-1', 'app_shutdown')).toBe(1)
    await firstHandle
    expect(firstResponder.envelopes).toEqual([{
      id: 'first',
      result: { decision: 'cancel' },
    }])
  })

  test('uses valid empty failure responses for permissions and user input', async () => {
    const permissions = createBrokerHarness({ publishThrows: true })
    expect(await invoke(
      permissions.bridge,
      'permissions-failed',
      'item/permissions/requestApproval',
      PERMISSIONS_PARAMS,
    )).toEqual([{
      id: 'permissions-failed',
      result: { permissions: {}, scope: 'turn' },
    }])

    const input = createBrokerHarness()
    input.service.dispose()
    expect(await invoke(
      input.bridge,
      'input-closed',
      'item/tool/requestUserInput',
      USER_INPUT_PARAMS,
    )).toEqual([{
      id: 'input-closed',
      result: { answers: {} },
    }])
  })

  test('never rejects when responder writes fail or were already claimed', async () => {
    const resultFailureMappings = createMappingRecorder()
    const resultFailure = createBrokerHarness({
      mappingLifecycle: resultFailureMappings.lifecycle,
    })
    await expect(resultFailure.bridge.handle(
      serverRequest('result-failure', 'item/commandExecution/requestApproval', COMMAND_PARAMS),
      capturingResponder('result-failure', { rejectResult: true }).responder,
    )).resolves.toBeUndefined()
    expect(resultFailureMappings.mapped).toHaveLength(1)
    expect(resultFailureMappings.settled).toEqual(resultFailureMappings.mapped)

    const errorFailure = createBrokerHarness()
    await expect(errorFailure.bridge.handle(
      serverRequest('error-failure', 'future/method', {}),
      capturingResponder('error-failure', { rejectError: true }).responder,
    )).resolves.toBeUndefined()

    const duplicateResponder = createBrokerHarness()
    await expect(duplicateResponder.bridge.handle(
      serverRequest('preclaimed', 'item/commandExecution/requestApproval', COMMAND_PARAMS),
      capturingResponder('preclaimed', { preclaimed: true }).responder,
    )).resolves.toBeUndefined()
  })
})
