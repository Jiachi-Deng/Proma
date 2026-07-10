import { describe, expect, test } from 'bun:test'
import type {
  AgentHostInteraction,
  AgentHostInteractionRequest,
  AgentHostInteractionResponse,
} from '@proma/shared'
import {
  AGENT_HOST_INTERACTION_CANCEL_REASONS,
  DEFAULT_AGENT_HOST_INTERACTION_TIMEOUT_MS,
  AgentHostInteractionClosedError,
  AgentHostInteractionService,
  AgentHostInteractionServiceError,
  type AgentHostInteractionCancelReason,
  type AgentHostInteractionEvent,
  type AgentHostInteractionRequestContext,
  type AgentHostInteractionTimer,
} from './agent-host-interaction-service'

const BASE_CONTEXT = {
  runtime: 'codex-app-server' as const,
  sessionId: 'session-1',
  runId: 'run-1',
  providerSessionId: 'thread-1',
  turnId: 'turn-1',
  itemId: 'item-1',
}

const COMMAND_INTERACTION = {
  kind: 'command_execution' as const,
  command: 'bun test',
  cwd: '/workspace/proma',
  reason: 'Run the targeted suite',
}

const FILE_CHANGE_INTERACTION = {
  kind: 'file_change' as const,
  reason: 'Apply the generated patch',
  grantRoot: '/workspace/proma',
  changes: [{
    kind: 'update' as const,
    path: '/workspace/proma/src/agent.ts',
    unifiedDiff: '--- a/src/agent.ts\n+++ b/src/agent.ts\n@@ -1 +1 @@\n-old\n+new\n',
  }],
}

const PERMISSIONS_INTERACTION = {
  kind: 'permissions' as const,
  cwd: '/workspace/proma',
  reason: 'Write generated artifacts',
  requestedPermissionProfile: {
    network: { access: 'outbound' as const },
    fileSystem: [{ path: '/workspace/proma/src', access: 'write' as const }],
  },
}

const USER_INPUT_INTERACTION = {
  kind: 'user_input' as const,
  questions: [
    {
      id: 'detail-level',
      header: 'Detail',
      question: 'How much detail should be included?',
      required: true,
      multiple: true,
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
      required: true,
      multiple: false,
      allowsOther: true,
      isSecret: true,
      options: null,
    },
  ],
}

type PublishedEvent = {
  sessionId: string
  event: AgentHostInteractionEvent
}

interface HarnessOptions {
  ids?: string[]
  times?: number[]
  timeoutMs?: number
  onPublish?: (
    sessionId: string,
    event: AgentHostInteractionEvent,
    service: AgentHostInteractionService,
  ) => void
}

class FakeTimer implements AgentHostInteractionTimer {
  private readonly callbacks = new Map<number, { dueAt: number; callback: () => void }>()
  private currentTime = 0
  private nextHandle = 1
  readonly delays: number[] = []

  setTimeout(callback: () => void, delayMs: number): number {
    const handle = this.nextHandle
    this.nextHandle += 1
    this.delays.push(delayMs)
    this.callbacks.set(handle, { dueAt: this.currentTime + delayMs, callback })
    return handle
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === 'number') this.callbacks.delete(handle)
  }

  pendingCount(): number {
    return this.callbacks.size
  }

  advance(durationMs: number): void {
    const target = this.currentTime + durationMs
    while (true) {
      const next = [...this.callbacks.entries()]
        .filter(([, timer]) => timer.dueAt <= target)
        .sort(([leftHandle, left], [rightHandle, right]) =>
          left.dueAt - right.dueAt || leftHandle - rightHandle)[0]
      if (!next) break

      const [handle, timer] = next
      this.currentTime = timer.dueAt
      this.callbacks.delete(handle)
      timer.callback()
    }
    this.currentTime = target
  }
}

function context(
  interaction: AgentHostInteraction = COMMAND_INTERACTION,
  overrides: Partial<Omit<AgentHostInteractionRequestContext, 'interaction'>> = {},
): AgentHostInteractionRequestContext {
  return { ...BASE_CONTEXT, ...overrides, interaction }
}

function responseFor(
  request: AgentHostInteractionRequest,
  secret = 'temporary-secret',
): AgentHostInteractionResponse {
  const identity = {
    requestId: request.requestId,
    sessionId: request.sessionId,
    turnId: request.turnId,
    itemId: request.itemId,
  }

  if (request.interaction.kind === 'user_input') {
    return {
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
    action: 'allow_once',
    ...identity,
  }
}

function createHarness(options: HarnessOptions = {}): {
  service: AgentHostInteractionService
  timer: FakeTimer
  events: PublishedEvent[]
} {
  const timer = new FakeTimer()
  const events: PublishedEvent[] = []
  let idIndex = 0
  let timeIndex = 0
  let service!: AgentHostInteractionService

  service = new AgentHostInteractionService({
    createId: () => {
      const id = options.ids?.[idIndex] ?? `request-${idIndex + 1}`
      idIndex += 1
      return id
    },
    now: () => options.times?.[timeIndex++] ?? 1_725_000_000_000 + timeIndex,
    timer,
    timeoutMs: options.timeoutMs,
    publish(sessionId, event) {
      events.push({ sessionId, event })
      options.onPublish?.(sessionId, event, service)
    },
  })

  return { service, timer, events }
}

function requestedEvents(events: PublishedEvent[]): AgentHostInteractionRequest[] {
  return events.flatMap(({ event }) =>
    event.type === 'host_interaction_requested' ? [event.request] : [])
}

function resolvedEvents(events: PublishedEvent[]): Array<Extract<
  AgentHostInteractionEvent,
  { type: 'host_interaction_resolved' }
>> {
  return events.flatMap(({ event }) =>
    event.type === 'host_interaction_resolved' ? [event] : [])
}

async function closedError(
  promise: Promise<AgentHostInteractionResponse>,
  reason: AgentHostInteractionClosedError['reason'],
): Promise<AgentHostInteractionClosedError> {
  try {
    await promise
    throw new Error('Expected Host interaction Promise to reject')
  } catch (error) {
    expect(error).toBeInstanceOf(AgentHostInteractionClosedError)
    expect(error).toMatchObject({ code: 'closed', reason })
    return error as AgentHostInteractionClosedError
  }
}

describe('AgentHostInteractionService request lifecycle', () => {
  test('generates identity and time, validates the request, and installs a bounded default timeout', async () => {
    const { service, timer, events } = createHarness({
      ids: ['proma-request-1'],
      times: [1_725_000_123_456],
    })

    const responsePromise = service.request(context())
    const request = requestedEvents(events)[0]!

    expect(responsePromise).toBeInstanceOf(Promise)
    expect(request).toEqual({
      schemaVersion: 1,
      requestId: 'proma-request-1',
      createdAt: 1_725_000_123_456,
      ...BASE_CONTEXT,
      interaction: COMMAND_INTERACTION,
    })
    expect(timer.delays).toEqual([DEFAULT_AGENT_HOST_INTERACTION_TIMEOUT_MS])

    const response = responseFor(request)
    expect(service.respond(response)).toEqual({ accepted: true })
    expect(await responsePromise).toEqual(response)
    expect(timer.pendingCount()).toBe(0)
  })

  test('rejects malformed contexts and generated fields before publishing or storing', async () => {
    const invalidContextHarness = createHarness()
    const malformed = context({
      ...COMMAND_INTERACTION,
      cwd: 'relative/workspace',
    })
    await expect(invalidContextHarness.service.request(malformed)).rejects.toMatchObject({
      code: 'invalid_request',
    })
    expect(invalidContextHarness.events).toEqual([])
    expect(invalidContextHarness.service.listPending()).toEqual([])

    const invalidIdHarness = createHarness({ ids: ['not a valid id'] })
    await expect(invalidIdHarness.service.request(context())).rejects.toBeInstanceOf(
      AgentHostInteractionServiceError,
    )
    expect(invalidIdHarness.events).toEqual([])

    const invalidTimeHarness = createHarness({ times: [1.5] })
    await expect(invalidTimeHarness.service.request(context())).rejects.toMatchObject({
      code: 'invalid_request',
    })
    expect(invalidTimeHarness.events).toEqual([])

    const generatedFieldsHarness = createHarness()
    const forbiddenInput = {
      ...context(),
      requestId: 'renderer-owned-id',
      createdAt: 10,
    } as unknown as AgentHostInteractionRequestContext
    await expect(generatedFieldsHarness.service.request(forbiddenInput)).rejects.toMatchObject({
      code: 'invalid_request',
    })
    expect(generatedFieldsHarness.events).toEqual([])
  })

  test('stores pending before publish and accepts an immediate reentrant response', async () => {
    let pendingSeenDuringPublish: AgentHostInteractionRequest[] = []
    let reentrantResult: { accepted: boolean } | undefined
    let createdArgs: unknown[] = []
    const lifecycleOrder: string[] = []
    const { service, timer, events } = createHarness({
      onPublish(sessionId, event, currentService) {
        if (event.type !== 'host_interaction_requested') return
        lifecycleOrder.push('publish')
        pendingSeenDuringPublish = currentService.listPending(sessionId)
        reentrantResult = currentService.respond(responseFor(event.request))
      },
    })

    const responsePromise = service.request(context(), {
      onCreated(...args: [string]) {
        lifecycleOrder.push('created')
        createdArgs = args
        expect(service.listPending().map(({ requestId }) => requestId)).toEqual([args[0]])
      },
    })

    expect(createdArgs).toEqual([requestedEvents(events)[0]!.requestId])
    expect(lifecycleOrder).toEqual(['created', 'publish'])
    expect(pendingSeenDuringPublish).toHaveLength(1)
    expect(pendingSeenDuringPublish[0]!.requestId).toBe(requestedEvents(events)[0]!.requestId)
    expect(reentrantResult).toEqual({ accepted: true })
    expect((await responsePromise).type).toBe('approval')
    expect(service.listPending()).toEqual([])
    expect(timer.pendingCount()).toBe(0)
    expect(events.map(({ event }) => event.type)).toEqual([
      'host_interaction_requested',
      'host_interaction_resolved',
    ])
  })

  test('atomically removes pending and suppresses publish when onCreated throws', async () => {
    const privateFailure = 'private provider mapping payload'
    const { service, timer, events } = createHarness({ ids: ['hook-failure-request'] })

    const responsePromise = service.request(context(), {
      onCreated(requestId) {
        expect(requestId).toBe('hook-failure-request')
        expect(service.listPending().map(request => request.requestId)).toEqual([requestId])
        throw new Error(privateFailure)
      },
    })

    try {
      await responsePromise
      throw new Error('Expected creation hook failure')
    } catch (error) {
      expect(error).toBeInstanceOf(AgentHostInteractionServiceError)
      expect(error).toMatchObject({ code: 'creation_hook_failed' })
      expect(String(error)).not.toContain(privateFailure)
    }
    expect(service.listPending()).toEqual([])
    expect(events).toEqual([])
    expect(timer.pendingCount()).toBe(0)
  })

  test('removes pending and rejects the returned Promise when requested publish throws', async () => {
    const publisherPayload = 'sensitive-publisher-payload'
    const { service, timer, events } = createHarness({
      onPublish(_sessionId, event) {
        if (event.type === 'host_interaction_requested') throw new Error(publisherPayload)
      },
    })

    let responsePromise!: Promise<AgentHostInteractionResponse>
    expect(() => {
      responsePromise = service.request(context())
    }).not.toThrow()

    try {
      await responsePromise
      throw new Error('Expected publish failure')
    } catch (error) {
      expect(error).toBeInstanceOf(AgentHostInteractionServiceError)
      expect(error).toMatchObject({ code: 'publish_failed' })
      expect(String(error)).not.toContain(publisherPayload)
    }
    expect(service.listPending()).toEqual([])
    expect(timer.pendingCount()).toBe(0)
    expect(resolvedEvents(events)).toEqual([])
  })
})

describe('AgentHostInteractionService responses', () => {
  test('accepts the first correlated response for all four interaction kinds', async () => {
    const interactions: AgentHostInteraction[] = [
      COMMAND_INTERACTION,
      FILE_CHANGE_INTERACTION,
      PERMISSIONS_INTERACTION,
      USER_INPUT_INTERACTION,
    ]

    for (const interaction of interactions) {
      const { service, events } = createHarness()
      const responsePromise = service.request(context(interaction))
      const request = requestedEvents(events)[0]!
      const response = responseFor(request)

      expect(service.respond(response)).toEqual({ accepted: true })
      expect(await responsePromise).toEqual(response)
      expect(resolvedEvents(events)).toEqual([{
        type: 'host_interaction_resolved',
        requestId: request.requestId,
        sessionId: request.sessionId,
        reason: 'responded',
      }])
    }
  })

  test('returns accepted=false without throwing for unknown, malformed, or hostile responses', async () => {
    const { service, events } = createHarness()
    const responsePromise = service.request(context())
    const request = requestedEvents(events)[0]!
    const validResponse = responseFor(request)

    expect(service.respond(null)).toEqual({ accepted: false })
    expect(service.respond({ ...validResponse, requestId: 'unknown-request' })).toEqual({
      accepted: false,
    })
    expect(service.respond({ ...validResponse, providerDecision: 'private' })).toEqual({
      accepted: false,
    })
    expect(service.respond({
      ...validResponse,
      interactionKind: 'file_change',
    })).toEqual({ accepted: false })

    let getterCalled = false
    const accessorResponse = Object.defineProperty({}, 'requestId', {
      get() {
        getterCalled = true
        return request.requestId
      },
    })
    expect(service.respond(accessorResponse)).toEqual({ accepted: false })
    expect(getterCalled).toBe(false)

    const hostile = new Proxy({}, {
      getOwnPropertyDescriptor() {
        throw new Error('hostile response')
      },
    })
    expect(() => service.respond(hostile)).not.toThrow()
    expect(service.respond(hostile)).toEqual({ accepted: false })

    expect(service.listPending()).toHaveLength(1)
    expect(service.respond(validResponse)).toEqual({ accepted: true })
    await responsePromise
  })

  test('requires request, session, turn, and item IDs to all match', async () => {
    const { service, events } = createHarness()
    const responsePromise = service.request(context())
    const request = requestedEvents(events)[0]!
    const validResponse = responseFor(request)

    for (const field of ['requestId', 'sessionId', 'turnId', 'itemId'] as const) {
      expect(service.respond({
        ...validResponse,
        [field]: `other-${field}`,
      })).toEqual({ accepted: false })
    }

    expect(service.listPending()).toHaveLength(1)
    expect(service.respond(validResponse)).toEqual({ accepted: true })
    expect(await responsePromise).toEqual(validResponse)
  })

  test('rejects duplicate and late responses without another resolution event', async () => {
    const { service, events } = createHarness()
    const responsePromise = service.request(context())
    const request = requestedEvents(events)[0]!
    const response = responseFor(request)

    expect(service.respond(response)).toEqual({ accepted: true })
    expect(service.respond(response)).toEqual({ accepted: false })
    expect(await responsePromise).toEqual(response)
    expect(service.respond(response)).toEqual({ accepted: false })
    expect(resolvedEvents(events)).toHaveLength(1)
  })

  test('atomically claims a duplicate response race so exactly one caller succeeds', async () => {
    const { service, events } = createHarness()
    const responsePromise = service.request(context())
    const response = responseFor(requestedEvents(events)[0]!)

    const results = await Promise.all([
      Promise.resolve().then(() => service.respond(response)),
      Promise.resolve().then(() => service.respond(response)),
    ])

    expect(results.map(({ accepted }) => accepted).sort()).toEqual([false, true])
    expect(await responsePromise).toEqual(response)
    expect(resolvedEvents(events)).toHaveLength(1)
  })
})

describe('AgentHostInteractionService pending snapshots', () => {
  test('returns detached, session-filtered snapshots in createdAt then requestId order', async () => {
    const { service } = createHarness({
      ids: ['request-z', 'request-b', 'request-a', 'request-c'],
      times: [30, 10, 10, 20],
    })
    const promises = [
      service.request(context(COMMAND_INTERACTION, { itemId: 'item-z' })),
      service.request(context(COMMAND_INTERACTION, { itemId: 'item-b' })),
      service.request(context(COMMAND_INTERACTION, { itemId: 'item-a' })),
      service.request(context(COMMAND_INTERACTION, {
        sessionId: 'session-2',
        runId: 'run-2',
        providerSessionId: 'thread-2',
        turnId: 'turn-2',
        itemId: 'item-c',
      })),
    ]

    const sessionSnapshot = service.listPending('session-1')
    expect(sessionSnapshot.map(({ requestId }) => requestId)).toEqual([
      'request-a',
      'request-b',
      'request-z',
    ])
    expect(service.listPending('session-2').map(({ requestId }) => requestId)).toEqual([
      'request-c',
    ])
    expect(service.listPending()).toHaveLength(4)

    ;(sessionSnapshot[0] as { sessionId: string }).sessionId = 'mutated-session'
    ;(sessionSnapshot[0]!.interaction as { command: string }).command = 'mutated command'
    expect(service.listPending('session-1')[0]).toMatchObject({
      requestId: 'request-a',
      sessionId: 'session-1',
      interaction: { command: 'bun test' },
    })

    service.dispose()
    const results = await Promise.allSettled(promises)
    expect(results.every(({ status }) => status === 'rejected')).toBe(true)
  })
})

describe('AgentHostInteractionService closure paths', () => {
  test('times out, clears pending, publishes minimal metadata, and rejects late responses', async () => {
    const { service, timer, events } = createHarness({ timeoutMs: 50 })
    const responsePromise = service.request(context())
    const request = requestedEvents(events)[0]!
    const response = responseFor(request)

    timer.advance(49)
    expect(service.listPending()).toHaveLength(1)
    timer.advance(1)

    await closedError(responsePromise, 'timed_out')
    expect(service.listPending()).toEqual([])
    expect(timer.pendingCount()).toBe(0)
    expect(service.respond(response)).toEqual({ accepted: false })
    expect(service.timeout(request.requestId)).toBe(false)
    expect(resolvedEvents(events)).toEqual([{
      type: 'host_interaction_resolved',
      requestId: request.requestId,
      sessionId: request.sessionId,
      reason: 'timed_out',
    }])
  })

  test('resolveProvider closes only the requested interaction with provider_resolved', async () => {
    const { service, timer, events } = createHarness()
    const responsePromise = service.request(context())
    const request = requestedEvents(events)[0]!

    expect(service.resolveProvider('unknown-request')).toBe(false)
    expect(service.resolveProvider(request.requestId)).toBe(true)
    expect(service.resolveProvider(request.requestId)).toBe(false)
    await closedError(responsePromise, 'provider_resolved')
    expect(timer.pendingCount()).toBe(0)
    expect(resolvedEvents(events)[0]).toMatchObject({ reason: 'provider_resolved' })
  })

  test('cancelRequest preserves every supported cancel reason on its closed error and event', async () => {
    const { service, events } = createHarness({
      ids: AGENT_HOST_INTERACTION_CANCEL_REASONS.map((_, index) => `request-${index}`),
    })
    const promises = AGENT_HOST_INTERACTION_CANCEL_REASONS.map((reason, index) =>
      service.request(context(COMMAND_INTERACTION, { itemId: `item-${index}`, runId: `run-${index}` })))
    const requests = requestedEvents(events)

    for (let index = 0; index < AGENT_HOST_INTERACTION_CANCEL_REASONS.length; index += 1) {
      const reason = AGENT_HOST_INTERACTION_CANCEL_REASONS[index]!
      expect(service.cancelRequest(requests[index]!.requestId, reason)).toBe(true)
      await closedError(promises[index]!, reason)
    }

    expect(resolvedEvents(events).map(({ reason }) => reason)).toEqual(
      [...AGENT_HOST_INTERACTION_CANCEL_REASONS],
    )
    expect(service.listPending()).toEqual([])
  })

  test('cancelRun atomically closes only the matching run snapshot', async () => {
    const { service, events } = createHarness()
    const matching = [
      service.request(context(COMMAND_INTERACTION, { itemId: 'item-1' })),
      service.request(context(FILE_CHANGE_INTERACTION, { itemId: 'item-2' })),
    ]
    const survivor = service.request(context(COMMAND_INTERACTION, {
      runId: 'run-other',
      itemId: 'item-3',
    }))

    expect(service.cancelRun('run-1', 'interrupted')).toBe(2)
    await Promise.all(matching.map((promise) => closedError(promise, 'interrupted')))
    expect(service.listPending().map(({ runId }) => runId)).toEqual(['run-other'])

    const survivorRequest = requestedEvents(events).find(({ runId }) => runId === 'run-other')!
    expect(service.respond(responseFor(survivorRequest))).toEqual({ accepted: true })
    await survivor
  })

  test('cancelSession closes only the matching session and leaves other sessions answerable', async () => {
    const { service, events } = createHarness()
    const matching = [
      service.request(context(COMMAND_INTERACTION, { itemId: 'item-1' })),
      service.request(context(PERMISSIONS_INTERACTION, { itemId: 'item-2' })),
    ]
    const survivor = service.request(context(COMMAND_INTERACTION, {
      sessionId: 'session-other',
      runId: 'run-other',
      providerSessionId: 'thread-other',
      turnId: 'turn-other',
      itemId: 'item-other',
    }))

    expect(service.cancelSession('session-1', 'runtime_exited')).toBe(2)
    await Promise.all(matching.map((promise) => closedError(promise, 'runtime_exited')))
    expect(service.listPending().map(({ sessionId }) => sessionId)).toEqual(['session-other'])

    const survivorRequest = requestedEvents(events)
      .find(({ sessionId }) => sessionId === 'session-other')!
    expect(service.respond(responseFor(survivorRequest))).toEqual({ accepted: true })
    await survivor
  })

  test('dispose is idempotent, closes all pending requests, and rejects future requests', async () => {
    const { service, timer, events } = createHarness()
    const promises = [
      service.request(context(COMMAND_INTERACTION, { itemId: 'item-1' })),
      service.request(context(FILE_CHANGE_INTERACTION, { itemId: 'item-2' })),
    ]

    service.dispose()
    service.dispose()

    await Promise.all(promises.map((promise) => closedError(promise, 'broker_disposed')))
    expect(service.listPending()).toEqual([])
    expect(timer.pendingCount()).toBe(0)
    expect(resolvedEvents(events)).toHaveLength(2)
    expect(resolvedEvents(events).every(({ reason }) => reason === 'broker_disposed')).toBe(true)

    const eventCount = events.length
    await closedError(service.request(context()), 'broker_disposed')
    expect(events).toHaveLength(eventCount)
  })
})

describe('AgentHostInteractionService secret handling', () => {
  test('keeps secret answers out of resolved events and all service errors', async () => {
    const secret = 'do-not-log-this-secret-value'
    let resolvedPayload = ''
    const { service, events } = createHarness({
      onPublish(_sessionId, event) {
        if (event.type !== 'host_interaction_resolved') return
        resolvedPayload = JSON.stringify(event)
        throw new Error(`publisher failure containing ${secret}`)
      },
    })

    const responsePromise = service.request(context(USER_INPUT_INTERACTION))
    const request = requestedEvents(events)[0]!
    const response = responseFor(request, secret)

    expect(service.respond(response)).toEqual({ accepted: true })
    const resolvedResponse = await responsePromise
    expect(resolvedResponse).toEqual(response)
    expect(resolvedResponse).not.toBe(response)
    expect(resolvedPayload).not.toContain(secret)
    expect(resolvedEvents(events)[0]).toEqual({
      type: 'host_interaction_resolved',
      requestId: request.requestId,
      sessionId: request.sessionId,
      reason: 'responded',
    })

    const secondPromise = service.request(context(USER_INPUT_INTERACTION, {
      itemId: 'item-secret-2',
    }))
    const secondRequest = requestedEvents(events).at(-1)!
    const mismatched = {
      ...responseFor(secondRequest, secret),
      sessionId: 'wrong-session',
    }
    expect(service.respond(mismatched)).toEqual({ accepted: false })
    expect(service.cancelRequest(secondRequest.requestId, 'app_shutdown')).toBe(true)
    const error = await closedError(secondPromise, 'app_shutdown')

    expect(String(error)).not.toContain(secret)
    expect(JSON.stringify(resolvedEvents(events))).not.toContain(secret)
    expect(Object.keys(resolvedEvents(events).at(-1)!).sort()).toEqual([
      'reason',
      'requestId',
      'sessionId',
      'type',
    ])
  })
})

// Compile-time assertion that all public cancellation reasons remain accepted.
const _cancelReasonCoverage: readonly AgentHostInteractionCancelReason[] =
  AGENT_HOST_INTERACTION_CANCEL_REASONS
void _cancelReasonCoverage
