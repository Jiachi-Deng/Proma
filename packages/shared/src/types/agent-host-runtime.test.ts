import { describe, expect, test } from 'bun:test'

import type { AgentPresentationItem } from './agent-presentation'
import {
  HOST_AGENT_API_HEADERS,
  HOST_AGENT_API_LIMITS,
  HOST_AGENT_API_ROUTES,
  HOST_AGENT_API_SCHEMA_VERSION,
  HOST_AGENT_SSE_EVENT_NAME,
  HOST_AGENT_ERROR_CODES,
  HOST_AGENT_EVENT_TYPES,
  isHostAgentCapabilitiesResponse,
  isHostAgentErrorResponse,
  isHostAgentEvent,
  isHostAgentIdempotencyKey,
  isHostAgentLastEventId,
  isHostAgentPathId,
  isHostAgentSessionCreateInput,
  isHostAgentSessionSnapshot,
  isHostAgentTurnCreateInput,
  isHostAgentTurnSnapshot,
  parseHostAgentCapabilitiesResponse,
  parseHostAgentErrorResponse,
  parseHostAgentEvent,
  parseHostAgentIdempotencyKey,
  parseHostAgentLastEventId,
  parseHostAgentPathId,
  parseHostAgentSessionCreateInput,
  parseHostAgentSessionSnapshot,
  parseHostAgentTurnCreateInput,
  parseHostAgentTurnSnapshot,
  type HostAgentCapabilitiesResponse,
  type HostAgentErrorResponse,
  type HostAgentEvent,
  type HostAgentSessionCreateInput,
  type HostAgentSessionSnapshot,
  type HostAgentTurnCreateInput,
  type HostAgentTurnSnapshot,
} from './agent-host-runtime'

const capabilitiesResponse = {
  schemaVersion: 1,
  runtimes: [
    {
      runtime: 'claude-sdk',
      modelIds: ['claude-sonnet-4'],
      capabilities: {
        messageDelta: true,
        reasoningDelta: false,
        presentationItems: true,
        interrupt: true,
      },
    },
    {
      runtime: 'codex-app-server',
      modelIds: ['gpt-5.4'],
      capabilities: {
        messageDelta: true,
        reasoningDelta: true,
        presentationItems: true,
        interrupt: true,
      },
    },
  ],
} as const satisfies HostAgentCapabilitiesResponse

const sessionCreateInput = {
  schemaVersion: 1,
  runtime: 'codex-app-server',
  modelId: 'gpt-5.4',
  workspaceRoot: '/Users/test/Project',
} as const satisfies HostAgentSessionCreateInput

const sessionSnapshot = {
  schemaVersion: 1,
  sessionId: 'session-1',
  runtime: 'codex-app-server',
  modelId: 'gpt-5.4',
  workspaceRoot: '/Users/test/Project',
  state: 'active',
  createdAt: 100,
} as const satisfies HostAgentSessionSnapshot

const turnCreateInput = {
  schemaVersion: 1,
  message: 'Inspect the repository without changing files.',
} as const satisfies HostAgentTurnCreateInput

function turnSnapshot(
  state: HostAgentTurnSnapshot['state'],
  updatedAt = 110,
): HostAgentTurnSnapshot {
  return {
    schemaVersion: 1,
    sessionId: 'session-1',
    turnId: 'turn-1',
    state,
    createdAt: 105,
    updatedAt,
  }
}

const presentationItem = {
  schemaVersion: 1,
  projectionVersion: 1,
  id: 'presentation-1',
  kind: 'message',
  durability: 'persistent',
  timestamp: 111,
  source: {
    runtime: 'codex-app-server',
    sessionId: 'session-1',
    turnId: 'turn-1',
    eventId: 'runtime-event-1',
    sequence: 1,
  },
  role: 'assistant',
  text: 'The repository is clean.',
  state: 'completed',
} as const satisfies AgentPresentationItem

const errorResponse = {
  schemaVersion: 1,
  error: {
    code: 'runtime_unavailable',
    message: 'The selected runtime is unavailable.',
    retryable: true,
  },
} as const satisfies HostAgentErrorResponse

function eventBase<const TType extends HostAgentEvent['type']>(
  type: TType,
  sequence: number,
) {
  return {
    schemaVersion: 1 as const,
    eventId: `event-${sequence}`,
    sequence,
    timestamp: 120,
    sessionId: 'session-1',
    type,
  }
}

const validEvents = [
  {
    ...eventBase('session.created', 1),
    data: { session: sessionSnapshot },
  },
  {
    ...eventBase('turn.started', 2),
    turnId: 'turn-1',
    data: { turn: turnSnapshot('running') },
  },
  {
    ...eventBase('message.delta', 3),
    turnId: 'turn-1',
    data: { delta: 'Hello' },
  },
  {
    ...eventBase('reasoning.delta', 4),
    turnId: 'turn-1',
    data: { delta: 'Checking files' },
  },
  {
    ...eventBase('presentation.item', 5),
    turnId: 'turn-1',
    data: { item: presentationItem },
  },
  {
    ...eventBase('turn.completed', 6),
    turnId: 'turn-1',
    data: { turn: turnSnapshot('completed') },
  },
  {
    ...eventBase('turn.failed', 7),
    turnId: 'turn-1',
    data: {
      turn: turnSnapshot('failed'),
      error: {
        code: 'runtime_unavailable',
        message: 'Runtime exited.',
        retryable: true,
      },
    },
  },
  {
    ...eventBase('turn.interrupted', 8),
    turnId: 'turn-1',
    data: { turn: turnSnapshot('interrupted') },
  },
] as const satisfies readonly HostAgentEvent[]

describe('Host Agent fixed wire constants', () => {
  test('locks the six HTTP routes, required headers, and schema version', () => {
    expect(HOST_AGENT_API_SCHEMA_VERSION).toBe(1)
    expect(HOST_AGENT_SSE_EVENT_NAME).toBe('agent-runtime-event')
    expect(HOST_AGENT_API_ROUTES).toEqual({
      capabilities: { method: 'GET', path: '/v1/capabilities' },
      createSession: { method: 'POST', path: '/v1/sessions' },
      createTurn: { method: 'POST', path: '/v1/sessions/:id/turns' },
      sessionEvents: { method: 'GET', path: '/v1/sessions/:id/events' },
      interruptTurn: {
        method: 'POST',
        path: '/v1/sessions/:id/turns/:turnId/interrupt',
      },
      deleteSession: { method: 'DELETE', path: '/v1/sessions/:id' },
    })
    expect(HOST_AGENT_API_HEADERS).toEqual({
      lastEventId: 'Last-Event-ID',
      idempotencyKey: 'Idempotency-Key',
    })
  })

  test('allows only the explicitly listed event variants', () => {
    expect(HOST_AGENT_EVENT_TYPES).toEqual([
      'session.created',
      'turn.started',
      'message.delta',
      'reasoning.delta',
      'presentation.item',
      'turn.completed',
      'turn.failed',
      'turn.interrupted',
    ])
  })
})

describe('Host Agent HTTP inputs and outputs', () => {
  test('validates GET capabilities output as a closed contract', () => {
    expect(isHostAgentCapabilitiesResponse(capabilitiesResponse)).toBe(true)
    expect(parseHostAgentCapabilitiesResponse(capabilitiesResponse)).toBe(capabilitiesResponse)
    expect(isHostAgentCapabilitiesResponse({ schemaVersion: 1, runtimes: [] })).toBe(true)
    expect(isHostAgentCapabilitiesResponse({ ...capabilitiesResponse, extra: true })).toBe(false)
    expect(isHostAgentCapabilitiesResponse({
      ...capabilitiesResponse,
      runtimes: [capabilitiesResponse.runtimes[0], capabilitiesResponse.runtimes[0]],
    })).toBe(false)
    expect(isHostAgentCapabilitiesResponse({
      schemaVersion: 1,
      runtimes: [{
        ...capabilitiesResponse.runtimes[0],
        modelIds: ['same', 'same'],
      }],
    })).toBe(false)
    expect(isHostAgentCapabilitiesResponse({
      schemaVersion: 1,
      runtimes: [{
        ...capabilitiesResponse.runtimes[0],
        capabilities: {
          ...capabilitiesResponse.runtimes[0].capabilities,
          providerEvents: true,
        },
      }],
    })).toBe(false)
  })

  test('validates POST session input and strips all credential identities by shape', () => {
    expect(isHostAgentSessionCreateInput(sessionCreateInput)).toBe(true)
    expect(parseHostAgentSessionCreateInput(sessionCreateInput)).toBe(sessionCreateInput)
    for (const key of ['profileId', 'credential', 'providerSessionId'] as const) {
      expect(isHostAgentSessionCreateInput({
        ...sessionCreateInput,
        [key]: 'forbidden',
      })).toBe(false)
    }
    expect(isHostAgentSessionCreateInput({
      ...sessionCreateInput,
      runtime: 'provider-native',
    })).toBe(false)
  })

  test('validates provider-neutral session snapshots', () => {
    expect(isHostAgentSessionSnapshot(sessionSnapshot)).toBe(true)
    expect(parseHostAgentSessionSnapshot(sessionSnapshot)).toBe(sessionSnapshot)
    expect(isHostAgentSessionSnapshot({ ...sessionSnapshot, state: 'closed' })).toBe(true)
    expect(isHostAgentSessionSnapshot({
      ...sessionSnapshot,
      providerSessionId: 'provider-thread',
    })).toBe(false)
    expect(isHostAgentSessionSnapshot({ ...sessionSnapshot, sessionId: '../escape' })).toBe(false)
    expect(isHostAgentSessionSnapshot({ ...sessionSnapshot, createdAt: -1 })).toBe(false)
  })

  test('allows POST turn input to contain only message', () => {
    expect(isHostAgentTurnCreateInput(turnCreateInput)).toBe(true)
    expect(parseHostAgentTurnCreateInput(turnCreateInput)).toBe(turnCreateInput)
    for (const key of ['runtime', 'modelId', 'profileId', 'providerSessionId'] as const) {
      expect(isHostAgentTurnCreateInput({ ...turnCreateInput, [key]: 'forbidden' })).toBe(false)
    }
    expect(isHostAgentTurnCreateInput({ ...turnCreateInput, message: '' })).toBe(false)
    expect(isHostAgentTurnCreateInput({ ...turnCreateInput, message: ' \n\t ' })).toBe(false)
  })

  test('validates turn create and interrupt outputs', () => {
    for (const state of ['accepted', 'running', 'completed', 'failed', 'interrupted'] as const) {
      const snapshot = turnSnapshot(state)
      expect(isHostAgentTurnSnapshot(snapshot)).toBe(true)
      expect(parseHostAgentTurnSnapshot(snapshot)).toBe(snapshot)
    }
    expect(isHostAgentTurnSnapshot({ ...turnSnapshot('running'), updatedAt: 104 })).toBe(false)
    expect(isHostAgentTurnSnapshot({ ...turnSnapshot('running'), modelId: 'gpt-5.4' })).toBe(false)
  })

  test('validates every non-2xx error output without provider details', () => {
    expect(isHostAgentErrorResponse(errorResponse)).toBe(true)
    expect(parseHostAgentErrorResponse(errorResponse)).toBe(errorResponse)
    for (const code of HOST_AGENT_ERROR_CODES) {
      expect(isHostAgentErrorResponse({
        ...errorResponse,
        error: { ...errorResponse.error, code },
      })).toBe(true)
    }
    expect(isHostAgentErrorResponse({
      ...errorResponse,
      error: { ...errorResponse.error, providerError: {} },
    })).toBe(false)
    expect(isHostAgentErrorResponse({
      ...errorResponse,
      error: { ...errorResponse.error, code: 'provider_error' },
    })).toBe(false)
  })
})

describe('HostAgentEvent', () => {
  test('validates all eight explicitly named event variants', () => {
    for (const event of validEvents) {
      expect(isHostAgentEvent(event)).toBe(true)
      expect(parseHostAgentEvent(event)).toBe(event)
    }
  })

  test('rejects provider.unknown, raw payloads, and extra fields', () => {
    expect(isHostAgentEvent({
      ...eventBase('message.delta', 9),
      type: 'provider.unknown',
      turnId: 'turn-1',
      data: { raw: {} },
    })).toBe(false)
    expect(isHostAgentEvent({ ...validEvents[2], providerPayload: {} })).toBe(false)
    expect(isHostAgentEvent({
      ...validEvents[2],
      data: { delta: 'safe', rawProviderPayload: {} },
    })).toBe(false)
  })

  test('requires exact session, turn, state, and timestamp correlation', () => {
    expect(isHostAgentEvent({
      ...validEvents[0],
      data: { session: { ...sessionSnapshot, sessionId: 'other-session' } },
    })).toBe(false)
    expect(isHostAgentEvent({
      ...validEvents[1],
      data: { turn: turnSnapshot('accepted') },
    })).toBe(false)
    expect(isHostAgentEvent({ ...validEvents[5], turnId: 'other-turn' })).toBe(false)
    expect(isHostAgentEvent({ ...validEvents[5], timestamp: 109 })).toBe(false)
  })

  test('reuses AgentPresentationItem while rejecting provider identity', () => {
    expect(isHostAgentEvent(validEvents[4])).toBe(true)
    expect(isHostAgentEvent({
      ...validEvents[4],
      data: {
        item: {
          ...presentationItem,
          source: {
            ...presentationItem.source,
            providerSessionId: 'provider-thread',
          },
        },
      },
    })).toBe(false)
    expect(isHostAgentEvent({
      ...validEvents[4],
      data: {
        item: {
          ...presentationItem,
          source: { ...presentationItem.source, turnId: 'other-turn' },
        },
      },
    })).toBe(false)
    expect(isHostAgentEvent({
      ...validEvents[4],
      data: { item: { ...presentationItem, providerPayload: {} } },
    })).toBe(false)
  })
})

describe('Host Agent budgets and hostile input', () => {
  test('enforces inclusive ID, path, text, array, and number budgets', () => {
    const maxId = `a${'b'.repeat(HOST_AGENT_API_LIMITS.maxIdLength - 1)}`
    expect(isHostAgentPathId(maxId)).toBe(true)
    expect(isHostAgentPathId(`${maxId}c`)).toBe(false)

    const maxPath = `/${'a'.repeat(HOST_AGENT_API_LIMITS.maxWorkspaceRootLength - 1)}`
    expect(isHostAgentSessionCreateInput({ ...sessionCreateInput, workspaceRoot: maxPath })).toBe(true)
    expect(isHostAgentSessionCreateInput({
      ...sessionCreateInput,
      workspaceRoot: `${maxPath}a`,
    })).toBe(false)

    const maxMessage = 'x'.repeat(HOST_AGENT_API_LIMITS.maxMessageLength)
    expect(isHostAgentTurnCreateInput({ ...turnCreateInput, message: maxMessage })).toBe(true)
    expect(isHostAgentTurnCreateInput({ ...turnCreateInput, message: `${maxMessage}x` })).toBe(false)

    const maxDelta = 'x'.repeat(HOST_AGENT_API_LIMITS.maxDeltaLength)
    expect(isHostAgentEvent({ ...validEvents[2], data: { delta: maxDelta } })).toBe(true)
    expect(isHostAgentEvent({ ...validEvents[2], data: { delta: `${maxDelta}x` } })).toBe(false)

    const modelIds = Array.from(
      { length: HOST_AGENT_API_LIMITS.maxModelsPerRuntime },
      (_, index) => `model-${index}`,
    )
    expect(isHostAgentCapabilitiesResponse({
      schemaVersion: 1,
      runtimes: [{ ...capabilitiesResponse.runtimes[0], modelIds }],
    })).toBe(true)
    expect(isHostAgentCapabilitiesResponse({
      schemaVersion: 1,
      runtimes: [{
        ...capabilitiesResponse.runtimes[0],
        modelIds: [...modelIds, 'one-too-many'],
      }],
    })).toBe(false)

    expect(isHostAgentEvent({
      ...validEvents[2],
      sequence: HOST_AGENT_API_LIMITS.maxSequence,
    })).toBe(true)
    expect(isHostAgentEvent({ ...validEvents[2], sequence: Number.MAX_VALUE })).toBe(false)
    expect(isHostAgentEvent({ ...validEvents[2], timestamp: Number.NaN })).toBe(false)
  })

  test('rejects illegal workspace paths and HTTP path IDs', () => {
    for (const workspaceRoot of [
      'relative/path',
      '/Users/test/../escape',
      '/Users//test',
      '/Users/test/.',
      '/Users/test\0hidden',
      'C:relative',
    ]) {
      expect(isHostAgentSessionCreateInput({ ...sessionCreateInput, workspaceRoot })).toBe(false)
    }
    for (const id of ['../session', 'session/turn', 'session\\turn', '%2e%2e', 'a?b', 'a#b', ' a']) {
      expect(isHostAgentPathId(id)).toBe(false)
      expect(parseHostAgentPathId(id)).toBeNull()
    }
  })

  test('rejects sparse arrays, accessors, Proxy objects, and non-JSON values', () => {
    const sparseModels = new Array<string>(1)
    expect(isHostAgentCapabilitiesResponse({
      schemaVersion: 1,
      runtimes: [{ ...capabilitiesResponse.runtimes[0], modelIds: sparseModels }],
    })).toBe(false)

    let getterReads = 0
    const accessorInput: Record<string, unknown> = { schemaVersion: 1 }
    Object.defineProperty(accessorInput, 'message', {
      enumerable: true,
      get() {
        getterReads += 1
        return 'must not run'
      },
    })
    expect(isHostAgentTurnCreateInput(accessorInput)).toBe(false)
    expect(getterReads).toBe(0)

    expect(isHostAgentSessionCreateInput(new Proxy(sessionCreateInput, {}))).toBe(false)
    expect(isHostAgentSessionCreateInput(new Proxy(sessionCreateInput, {
      ownKeys() {
        throw new Error('hostile proxy')
      },
    }))).toBe(false)
    expect(isHostAgentTurnCreateInput({ ...turnCreateInput, message: undefined })).toBe(false)
    expect(isHostAgentTurnSnapshot({ ...turnSnapshot('running'), createdAt: BigInt(1) })).toBe(false)
    expect(isHostAgentSessionCreateInput({ ...sessionCreateInput, workspaceRoot: new Date() })).toBe(false)

    const cyclic: Record<string, unknown> = { ...sessionCreateInput }
    cyclic.self = cyclic
    expect(isHostAgentSessionCreateInput(cyclic)).toBe(false)

    const symbolKeyed = { ...sessionCreateInput } as Record<PropertyKey, unknown>
    symbolKeyed[Symbol('secret')] = 'hidden'
    expect(isHostAgentSessionCreateInput(symbolKeyed)).toBe(false)
  })

  test('never mutates accepted or rejected caller input', () => {
    const accepted = Object.freeze({ ...turnCreateInput })
    const acceptedBefore = JSON.stringify(accepted)
    expect(parseHostAgentTurnCreateInput(accepted)).toBe(accepted)
    expect(JSON.stringify(accepted)).toBe(acceptedBefore)

    const rejected = { ...sessionCreateInput, credential: { token: 'secret' } }
    const rejectedBefore = JSON.stringify(rejected)
    expect(parseHostAgentSessionCreateInput(rejected)).toBeNull()
    expect(JSON.stringify(rejected)).toBe(rejectedBefore)
  })
})

describe('Host Agent HTTP headers', () => {
  test('validates Last-Event-ID and Idempotency-Key as bounded route-safe IDs', () => {
    expect(isHostAgentLastEventId('event-100')).toBe(true)
    expect(parseHostAgentLastEventId('event-100')).toBe('event-100')
    expect(isHostAgentIdempotencyKey('request:1234-abcd')).toBe(true)
    expect(parseHostAgentIdempotencyKey('request:1234-abcd')).toBe('request:1234-abcd')

    for (const invalid of ['', ' event-1', 'event/1', '../event', 'event%2F1', null, 1]) {
      expect(isHostAgentLastEventId(invalid)).toBe(false)
      expect(parseHostAgentLastEventId(invalid)).toBeNull()
      expect(isHostAgentIdempotencyKey(invalid)).toBe(false)
      expect(parseHostAgentIdempotencyKey(invalid)).toBeNull()
    }
  })
})
