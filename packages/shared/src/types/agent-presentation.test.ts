import { describe, expect, test } from 'bun:test'
import {
  AGENT_IPC_CHANNELS,
  AGENT_PRESENTATION_PROJECTION_VERSION,
  AGENT_PRESENTATION_SCHEMA_VERSION,
  isAgentPresentationItem,
  type AgentPresentationItem,
  type AgentPresentationItemKind,
  type AgentPresentationJsonValue,
} from './index'

type Equal<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends
  (<Value>() => Value extends Right ? 1 : 2)
    ? true
    : false
type Assert<Condition extends true> = Condition

const exactKinds: Assert<Equal<
  AgentPresentationItemKind,
  'message' | 'reasoning' | 'tool' | 'fileChange' | 'approval' | 'usage' | 'status'
>> = true

const source = {
  runtime: 'codex-app-server' as const,
  sessionId: 'session-1',
  runId: 'run-1',
  providerSessionId: 'thread-1',
  turnId: 'turn-1',
  itemId: 'provider-item-1',
  eventId: 'event-1',
  sequence: 1,
}

const base = {
  schemaVersion: AGENT_PRESENTATION_SCHEMA_VERSION,
  projectionVersion: AGENT_PRESENTATION_PROJECTION_VERSION,
  durability: 'persistent' as const,
  timestamp: 1_725_000_000_000,
  source,
}

const tokenSnapshot = {
  totalTokens: 150,
  inputTokens: 100,
  cachedInputTokens: 20,
  outputTokens: 50,
  reasoningTokens: 10,
}

const validItems = [
  {
    ...base,
    id: 'message-1',
    kind: 'message',
    role: 'assistant',
    text: 'Hello',
    state: 'completed',
  },
  {
    ...base,
    id: 'reasoning-1',
    kind: 'reasoning',
    text: 'Checking the contract',
    summary: true,
    state: 'streaming',
  },
  {
    ...base,
    id: 'tool-1',
    kind: 'tool',
    callId: 'call-1',
    category: 'mcp',
    name: 'github.get_issue',
    state: 'completed',
    input: { issue: 42, options: { labels: ['bug', null], strict: true } },
    output: [{ type: 'text', content: 'Issue 42' }],
    progressText: 'Loaded issue',
    isError: false,
  },
  {
    ...base,
    id: 'file-change-1',
    kind: 'fileChange',
    callId: 'call-2',
    state: 'progress',
    changes: [{
      path: 'src/old-name.ts',
      operation: 'move',
      diff: '@@ -1 +1 @@',
      movePath: '/workspace/src/new-name.ts',
    }],
  },
  {
    ...base,
    id: 'approval-1',
    kind: 'approval',
    requestId: 'request-1',
    approvalKind: 'permission',
    state: 'pending',
    title: 'Allow workspace access',
  },
  {
    ...base,
    id: 'usage-1',
    kind: 'usage',
    scope: 'turn',
    total: tokenSnapshot,
    last: { ...tokenSnapshot, totalTokens: 60 },
    modelContextWindow: 258_400,
  },
  {
    ...base,
    id: 'status-1',
    kind: 'status',
    durability: 'transient',
    scope: 'run',
    state: 'interrupted',
    message: 'Stopped by user',
  },
] as const satisfies readonly AgentPresentationItem[]

describe('Agent presentation shared contract', () => {
  test('locks the presentation retrieval IPC channel independently from SDK messages', () => {
    expect(AGENT_IPC_CHANNELS.GET_PRESENTATION_ITEMS).toBe('agent:get-presentation-items')
    expect(AGENT_IPC_CHANNELS.GET_PRESENTATION_ITEMS).not.toBe(AGENT_IPC_CHANNELS.GET_SDK_MESSAGES)
  })

  test('exports v1 constants and the exact seven-kind union', () => {
    expect(AGENT_PRESENTATION_SCHEMA_VERSION).toBe(1)
    expect(AGENT_PRESENTATION_PROJECTION_VERSION).toBe(1)
    expect(exactKinds).toBe(true)
  })

  test('accepts all seven JSON-serializable item variants', () => {
    for (const item of validItems) {
      expect(isAgentPresentationItem(item)).toBe(true)
      expect(isAgentPresentationItem(JSON.parse(JSON.stringify(item)))).toBe(true)
    }
  })

  test('accepts recursive deep JSON tool values', () => {
    let deep: AgentPresentationJsonValue = { leaf: true }
    for (let index = 0; index < 64; index += 1) deep = { next: [index, deep] }

    expect(isAgentPresentationItem({ ...validItems[2], input: deep })).toBe(true)
  })

  test('rejects presentation payloads outside bounded renderer budgets', () => {
    let tooDeep: AgentPresentationJsonValue = { leaf: true }
    for (let index = 0; index < 258; index += 1) tooDeep = { next: tooDeep }

    expect(isAgentPresentationItem({ ...validItems[2], input: tooDeep })).toBe(false)
    expect(isAgentPresentationItem({
      ...validItems[0],
      text: 'x'.repeat((2 * 1024 * 1024) + 1),
    })).toBe(false)

    const sharedLargeText = 'x'.repeat(2 * 1024 * 1024)
    expect(isAgentPresentationItem({
      ...validItems[2],
      input: {
        first: sharedLargeText,
        second: sharedLargeText,
        third: sharedLargeText,
        fourth: sharedLargeText,
        fifth: sharedLargeText,
      },
    })).toBe(false)
  })

  test('rejects unknown or extra fields at every closed schema layer', () => {
    expect(isAgentPresentationItem({ ...validItems[0], providerPayload: {} })).toBe(false)
    expect(isAgentPresentationItem({
      ...validItems[0],
      source: { ...source, providerPayload: {} },
    })).toBe(false)
    expect(isAgentPresentationItem({
      ...validItems[5],
      total: { ...tokenSnapshot, providerTokens: 1 },
    })).toBe(false)
    expect(isAgentPresentationItem({
      ...validItems[3],
      changes: [{ ...validItems[3].changes[0], providerKind: 'rename' }],
    })).toBe(false)
    expect(isAgentPresentationItem({ ...validItems[2], output: undefined })).toBe(false)
  })

  test('rejects Proxy and accessor values without invoking hostile getters', () => {
    let getterCalls = 0
    const accessorItem = { ...validItems[0] }
    Object.defineProperty(accessorItem, 'text', {
      enumerable: true,
      get() {
        getterCalls += 1
        throw new Error('must not run')
      },
    })
    expect(isAgentPresentationItem(accessorItem)).toBe(false)
    expect(getterCalls).toBe(0)

    const accessorPayload = {}
    Object.defineProperty(accessorPayload, 'secret', {
      enumerable: true,
      get() {
        getterCalls += 1
        throw new Error('must not run')
      },
    })
    expect(isAgentPresentationItem({ ...validItems[2], input: accessorPayload })).toBe(false)
    expect(getterCalls).toBe(0)

    let proxyGets = 0
    const proxyItem = new Proxy(validItems[0], {
      get() {
        proxyGets += 1
        throw new Error('must not run')
      },
    })
    expect(isAgentPresentationItem(proxyItem)).toBe(false)
    expect(proxyGets).toBe(0)
    expect(isAgentPresentationItem(new Proxy(validItems[0], {}))).toBe(false)
    expect(isAgentPresentationItem(new Proxy(validItems[0], {
      ownKeys() {
        throw new Error('hostile proxy')
      },
    }))).toBe(false)
  })

  test('rejects malformed identifiers and timestamps', () => {
    for (const id of ['', ' item-1', 'item 1', 'item-1\n', 'x'.repeat(257)]) {
      expect(isAgentPresentationItem({ ...validItems[0], id })).toBe(false)
    }
    expect(isAgentPresentationItem({
      ...validItems[0],
      source: { ...source, sessionId: 'session 1' },
    })).toBe(false)
    expect(isAgentPresentationItem({ ...validItems[2], callId: '' })).toBe(false)
    expect(isAgentPresentationItem({ ...validItems[0], timestamp: -1 })).toBe(false)
    expect(isAgentPresentationItem({ ...validItems[0], timestamp: 1.5 })).toBe(false)
    expect(isAgentPresentationItem({ ...validItems[0], timestamp: Number.POSITIVE_INFINITY })).toBe(false)
    expect(isAgentPresentationItem({
      ...validItems[0],
      source: { ...source, sequence: 0 },
    })).toBe(false)
  })

  test('rejects non-JSON tool values, cycles, and sparse arrays', () => {
    for (const input of [undefined, Number.NaN, Number.POSITIVE_INFINITY, 1n, Symbol('x'), () => {}]) {
      expect(isAgentPresentationItem({ ...validItems[2], input })).toBe(false)
    }
    expect(isAgentPresentationItem({ ...validItems[2], input: new Date() })).toBe(false)

    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(isAgentPresentationItem({ ...validItems[2], input: cyclic })).toBe(false)

    const sparse = new Array(2)
    sparse[1] = 'value'
    expect(isAgentPresentationItem({ ...validItems[2], input: sparse })).toBe(false)
  })

  test('rejects unsafe file paths and token numbers', () => {
    for (const path of ['', '../secret', 'src/../secret', 'src//file.ts', ' src/file.ts', 'src/\0file.ts', 'C:relative.ts']) {
      expect(isAgentPresentationItem({
        ...validItems[3],
        changes: [{ ...validItems[3].changes[0], path }],
      })).toBe(false)
    }

    for (const totalTokens of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN]) {
      expect(isAgentPresentationItem({
        ...validItems[5],
        total: { ...tokenSnapshot, totalTokens },
      })).toBe(false)
    }
    expect(isAgentPresentationItem({ ...validItems[5], modelContextWindow: -1 })).toBe(false)
  })

  test('rejects illegal states and malformed discriminated unions', () => {
    expect(isAgentPresentationItem({ ...validItems[0], state: 'started' })).toBe(false)
    expect(isAgentPresentationItem({ ...validItems[2], state: 'streaming' })).toBe(false)
    expect(isAgentPresentationItem({ ...validItems[3], state: 'pending' })).toBe(false)
    expect(isAgentPresentationItem({ ...validItems[4], state: 'completed' })).toBe(false)
    expect(isAgentPresentationItem({ ...validItems[6], state: 'declined' })).toBe(false)
    expect(isAgentPresentationItem({ ...validItems[0], kind: 'future' })).toBe(false)
    expect(isAgentPresentationItem({ ...validItems[0], role: undefined })).toBe(false)
    expect(isAgentPresentationItem({ ...validItems[0], callId: 'wrong-variant-field' })).toBe(false)
  })
})
