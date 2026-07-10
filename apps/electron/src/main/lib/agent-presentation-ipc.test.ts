import { describe, expect, test } from 'bun:test'
import {
  AGENT_IPC_CHANNELS,
  type AgentPresentationItem,
} from '@proma/shared'
import type { IpcMainInvokeEvent } from 'electron'
import {
  AgentPresentationIpcError,
  registerAgentPresentationIpc,
  type AgentPresentationIpcMain,
} from './agent-presentation-ipc'

type Handler = (
  event: IpcMainInvokeEvent,
  ...args: unknown[]
) => unknown

function item(id = 'presentation-item-1'): AgentPresentationItem {
  return {
    schemaVersion: 1,
    projectionVersion: 1,
    id,
    kind: 'message',
    durability: 'persistent',
    timestamp: 1_700_000_000_000,
    source: {
      runtime: 'claude-sdk',
      sessionId: 'session-1',
      sequence: 1,
    },
    role: 'assistant',
    text: 'hello',
    state: 'completed',
  }
}

function createIpc(options: {
  throwOnHandle?: boolean
  throwOnRemove?: boolean
} = {}) {
  const handlers = new Map<string, Handler>()
  const removed: string[] = []
  const ipcMain: AgentPresentationIpcMain = {
    handle(channel, handler) {
      handlers.set(channel, handler as Handler)
      if (options.throwOnHandle) throw new Error('handle failed')
    },
    removeHandler(channel) {
      removed.push(channel)
      handlers.delete(channel)
      if (options.throwOnRemove) throw new Error('remove failed')
    },
  }
  return { ipcMain, handlers, removed }
}

async function rejectionOf(value: unknown): Promise<AgentPresentationIpcError> {
  try {
    await value
  } catch (error) {
    return error as AgentPresentationIpcError
  }
  throw new Error('Expected rejection')
}

describe('Agent Presentation IPC', () => {
  test('registers one read handler and cleans it up idempotently', () => {
    const ipc = createIpc()
    const cleanup = registerAgentPresentationIpc({
      ipcMain: ipc.ipcMain,
      getItems: async () => [],
      isTrustedSender: () => true,
    })

    expect([...ipc.handlers.keys()]).toEqual([
      AGENT_IPC_CHANNELS.GET_PRESENTATION_ITEMS,
    ])
    cleanup()
    cleanup()
    expect(ipc.handlers.size).toBe(0)
    expect(ipc.removed).toEqual([AGENT_IPC_CHANNELS.GET_PRESENTATION_ITEMS])
  })

  test('returns validated items and preserves null as the SDK fallback signal', async () => {
    const ipc = createIpc()
    let result: readonly AgentPresentationItem[] | null = [item()]
    registerAgentPresentationIpc({
      ipcMain: ipc.ipcMain,
      getItems: async () => result,
      isTrustedSender: () => true,
    })
    const handler = ipc.handlers.get(AGENT_IPC_CHANNELS.GET_PRESENTATION_ITEMS)!

    expect(await handler({} as IpcMainInvokeEvent, 'session-1')).toEqual([item()])
    result = null
    expect(await handler({} as IpcMainInvokeEvent, 'session-1')).toBeNull()
  })

  test('rejects an untrusted sender before touching input or service', async () => {
    const ipc = createIpc()
    let serviceCalls = 0
    let trapCalls = 0
    registerAgentPresentationIpc({
      ipcMain: ipc.ipcMain,
      getItems: async () => {
        serviceCalls += 1
        return []
      },
      isTrustedSender: () => false,
    })
    const hostile = new Proxy({}, {
      get() {
        trapCalls += 1
        throw new Error('must not read')
      },
    })
    const handler = ipc.handlers.get(AGENT_IPC_CHANNELS.GET_PRESENTATION_ITEMS)!

    expect(await rejectionOf(handler({} as IpcMainInvokeEvent, hostile)))
      .toMatchObject({ code: 'unauthorized' })
    expect(serviceCalls).toBe(0)
    expect(trapCalls).toBe(0)
  })

  test('treats a throwing trust predicate as unauthorized', async () => {
    const ipc = createIpc()
    registerAgentPresentationIpc({
      ipcMain: ipc.ipcMain,
      getItems: async () => [],
      isTrustedSender: () => { throw new Error('trust failed') },
    })
    const handler = ipc.handlers.get(AGENT_IPC_CHANNELS.GET_PRESENTATION_ITEMS)!
    expect(await rejectionOf(handler({} as IpcMainInvokeEvent, 'session-1')))
      .toMatchObject({ code: 'unauthorized' })
  })

  test('rejects unsafe session IDs and extra arguments before service access', async () => {
    const ipc = createIpc()
    let serviceCalls = 0
    registerAgentPresentationIpc({
      ipcMain: ipc.ipcMain,
      getItems: async () => {
        serviceCalls += 1
        return []
      },
      isTrustedSender: () => true,
    })
    const handler = ipc.handlers.get(AGENT_IPC_CHANNELS.GET_PRESENTATION_ITEMS)!

    for (const sessionId of ['', '../escape', ' padded ', 'CON', 'trailing.']) {
      expect(await rejectionOf(handler({} as IpcMainInvokeEvent, sessionId)))
        .toMatchObject({ code: 'invalid_request' })
    }
    expect(await rejectionOf(handler(
      {} as IpcMainInvokeEvent,
      'session-1',
      'extra',
    ))).toMatchObject({ code: 'invalid_request' })
    expect(serviceCalls).toBe(0)
  })

  test('maps service failures and malformed outputs to a fixed error', async () => {
    const outputs: unknown[] = [
      undefined,
      {},
      [null],
      Object.assign([item()], { extra: true }),
      new Array(1),
      new Proxy([item()], {}),
    ]
    for (const output of outputs) {
      const ipc = createIpc()
      registerAgentPresentationIpc({
        ipcMain: ipc.ipcMain,
        getItems: async () => output as never,
        isTrustedSender: () => true,
      })
      const handler = ipc.handlers.get(AGENT_IPC_CHANNELS.GET_PRESENTATION_ITEMS)!
      expect(await rejectionOf(handler({} as IpcMainInvokeEvent, 'session-1')))
        .toMatchObject({ code: 'service_failed', message: 'Agent Presentation IPC request failed' })
    }

    const ipc = createIpc()
    registerAgentPresentationIpc({
      ipcMain: ipc.ipcMain,
      getItems: async () => { throw new Error('secret provider failure') },
      isTrustedSender: () => true,
    })
    const handler = ipc.handlers.get(AGENT_IPC_CHANNELS.GET_PRESENTATION_ITEMS)!
    const error = await rejectionOf(handler({} as IpcMainInvokeEvent, 'session-1'))
    expect(error).toMatchObject({ code: 'service_failed' })
    expect(error.message).not.toContain('secret')
  })

  test('rejects accessor items without invoking their getter', async () => {
    let getterCalls = 0
    const values: unknown[] = []
    Object.defineProperty(values, '0', {
      configurable: true,
      enumerable: true,
      get() {
        getterCalls += 1
        throw new Error('must not invoke')
      },
    })
    values.length = 1
    const ipc = createIpc()
    registerAgentPresentationIpc({
      ipcMain: ipc.ipcMain,
      getItems: async () => values as AgentPresentationItem[],
      isTrustedSender: () => true,
    })
    const handler = ipc.handlers.get(AGENT_IPC_CHANNELS.GET_PRESENTATION_ITEMS)!

    expect(await rejectionOf(handler({} as IpcMainInvokeEvent, 'session-1')))
      .toMatchObject({ code: 'service_failed' })
    expect(getterCalls).toBe(0)
  })

  test('rolls back a partially registered handler and aggregates rollback failure', () => {
    const first = createIpc({ throwOnHandle: true })
    expect(() => registerAgentPresentationIpc({
      ipcMain: first.ipcMain,
      getItems: async () => [],
      isTrustedSender: () => true,
    })).toThrow('handle failed')
    expect(first.handlers.size).toBe(0)
    expect(first.removed).toEqual([AGENT_IPC_CHANNELS.GET_PRESENTATION_ITEMS])

    const second = createIpc({ throwOnHandle: true, throwOnRemove: true })
    expect(() => registerAgentPresentationIpc({
      ipcMain: second.ipcMain,
      getItems: async () => [],
      isTrustedSender: () => true,
    })).toThrow('registration and rollback failed')
  })
})
