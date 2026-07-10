import { describe, expect, test } from 'bun:test'
import type { IpcMainInvokeEvent } from 'electron'
import { AGENT_IPC_CHANNELS } from '@proma/shared'
import {
  AgentHostInteractionIpcError,
  registerAgentHostInteractionIpc,
  type AgentHostInteractionIpcMain,
  type AgentHostInteractionIpcService,
} from './agent-host-interaction-ipc'

type InvokeHandler = Parameters<AgentHostInteractionIpcMain['handle']>[1]

class FakeIpcMain implements AgentHostInteractionIpcMain {
  readonly handlers = new Map<string, InvokeHandler>()
  readonly removedChannels: string[] = []

  handle(channel: string, listener: InvokeHandler): void {
    if (this.handlers.has(channel)) throw new Error(`duplicate handler: ${channel}`)
    this.handlers.set(channel, listener)
  }

  removeHandler(channel: string): void {
    this.removedChannels.push(channel)
    this.handlers.delete(channel)
  }

  invoke(channel: string, event: IpcMainInvokeEvent, ...args: unknown[]): unknown {
    const handler = this.handlers.get(channel)
    if (!handler) throw new Error(`missing handler: ${channel}`)
    return handler(event, ...args)
  }
}

interface ServiceHarness {
  readonly service: AgentHostInteractionIpcService
  readonly pendingCalls: Array<string | undefined>
  readonly responseCalls: unknown[]
}

function createServiceHarness(): ServiceHarness {
  const pendingCalls: Array<string | undefined> = []
  const responseCalls: unknown[] = []
  return {
    pendingCalls,
    responseCalls,
    service: {
      listPending(sessionId?: string) {
        pendingCalls.push(sessionId)
        return []
      },
      respond(untrusted: unknown) {
        responseCalls.push(untrusted)
        return { accepted: true }
      },
    },
  }
}

const TRUSTED_EVENT = { frameId: 1 } as IpcMainInvokeEvent
const UNTRUSTED_EVENT = { frameId: 2 } as IpcMainInvokeEvent

describe('Agent Host interaction IPC', () => {
  test('registers both handlers and delegates trusted requests with exact results', () => {
    const ipcMain = new FakeIpcMain()
    const harness = createServiceHarness()
    const cleanup = registerAgentHostInteractionIpc({
      ipcMain,
      service: harness.service,
      isTrustedSender: (event) => event === TRUSTED_EVENT,
    })
    const response = { requestId: 'request-1', secretAnswer: 'renderer-owned' }

    expect([...ipcMain.handlers.keys()].sort()).toEqual([
      AGENT_IPC_CHANNELS.HOST_INTERACTION_PENDING_SNAPSHOT,
      AGENT_IPC_CHANNELS.HOST_INTERACTION_RESPOND,
    ].sort())
    expect(ipcMain.invoke(
      AGENT_IPC_CHANNELS.HOST_INTERACTION_PENDING_SNAPSHOT,
      TRUSTED_EVENT,
    )).toEqual([])
    expect(ipcMain.invoke(
      AGENT_IPC_CHANNELS.HOST_INTERACTION_PENDING_SNAPSHOT,
      TRUSTED_EVENT,
      'session-1',
    )).toEqual([])
    expect(ipcMain.invoke(
      AGENT_IPC_CHANNELS.HOST_INTERACTION_RESPOND,
      TRUSTED_EVENT,
      response,
    )).toEqual({ accepted: true })
    expect(harness.pendingCalls).toEqual([undefined, 'session-1'])
    expect(harness.responseCalls).toEqual([response])

    cleanup()
  })

  test('rejects every untrusted sender before making any service call', () => {
    const ipcMain = new FakeIpcMain()
    const harness = createServiceHarness()
    registerAgentHostInteractionIpc({
      ipcMain,
      service: harness.service,
      isTrustedSender: (event) => event === TRUSTED_EVENT,
    })

    for (const [channel, args] of [
      [AGENT_IPC_CHANNELS.HOST_INTERACTION_PENDING_SNAPSHOT, ['session-1']],
      [AGENT_IPC_CHANNELS.HOST_INTERACTION_RESPOND, [{ requestId: 'request-1' }]],
    ] as const) {
      expect(() => ipcMain.invoke(channel, UNTRUSTED_EVENT, ...args))
        .toThrow(new AgentHostInteractionIpcError('unauthorized'))
    }

    expect(harness.pendingCalls).toEqual([])
    expect(harness.responseCalls).toEqual([])
  })

  test('fails closed when the trusted-sender predicate throws', () => {
    const ipcMain = new FakeIpcMain()
    const harness = createServiceHarness()
    registerAgentHostInteractionIpc({
      ipcMain,
      service: harness.service,
      isTrustedSender: () => {
        throw new Error('profile-secret provider-request-secret')
      },
    })

    expect(() => ipcMain.invoke(
      AGENT_IPC_CHANNELS.HOST_INTERACTION_PENDING_SNAPSHOT,
      TRUSTED_EVENT,
    )).toThrow('Agent Host interaction IPC request is not authorized')
    expect(harness.pendingCalls).toEqual([])
    expect(harness.responseCalls).toEqual([])
  })

  test('validates the optional bounded session identifier before listing pending requests', () => {
    const ipcMain = new FakeIpcMain()
    const harness = createServiceHarness()
    registerAgentHostInteractionIpc({
      ipcMain,
      service: harness.service,
      isTrustedSender: () => true,
    })

    for (const value of [
      '',
      ' padded',
      'embedded space',
      'line\nbreak',
      'x'.repeat(257),
      null,
      {},
    ]) {
      expect(() => ipcMain.invoke(
        AGENT_IPC_CHANNELS.HOST_INTERACTION_PENDING_SNAPSHOT,
        TRUSTED_EVENT,
        value,
      )).toThrow('Agent Host interaction IPC request is invalid')
    }
    expect(() => ipcMain.invoke(
      AGENT_IPC_CHANNELS.HOST_INTERACTION_PENDING_SNAPSHOT,
      TRUSTED_EVENT,
      'session-1',
      'unexpected',
    )).toThrow('Agent Host interaction IPC request is invalid')
    expect(harness.pendingCalls).toEqual([])
  })

  test('delegates response parsing to the service and strips extra result fields', () => {
    const ipcMain = new FakeIpcMain()
    const responseCalls: unknown[] = []
    registerAgentHostInteractionIpc({
      ipcMain,
      service: {
        listPending: () => [],
        respond: (value) => {
          responseCalls.push(value)
          return { accepted: false, profileId: 'must-not-cross-ipc' } as { accepted: boolean }
        },
      },
      isTrustedSender: () => true,
    })
    const hostileResponse = new Proxy({}, {})

    expect(ipcMain.invoke(
      AGENT_IPC_CHANNELS.HOST_INTERACTION_RESPOND,
      TRUSTED_EVENT,
      hostileResponse,
    )).toEqual({ accepted: false })
    expect(responseCalls).toEqual([hostileResponse])
  })

  test('uses fixed errors that cannot leak service secrets', () => {
    const ipcMain = new FakeIpcMain()
    registerAgentHostInteractionIpc({
      ipcMain,
      service: {
        listPending: () => {
          throw new Error('pending-secret profile-secret provider-request-secret')
        },
        respond: () => {
          throw new Error('answer-secret credential-secret')
        },
      },
      isTrustedSender: () => true,
    })

    for (const [channel, args] of [
      [AGENT_IPC_CHANNELS.HOST_INTERACTION_PENDING_SNAPSHOT, []],
      [AGENT_IPC_CHANNELS.HOST_INTERACTION_RESPOND, [{ answer: 'answer-secret' }]],
    ] as const) {
      let thrown: unknown
      try {
        ipcMain.invoke(channel, TRUSTED_EVENT, ...args)
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(AgentHostInteractionIpcError)
      expect((thrown as Error).message).toBe('Agent Host interaction IPC request failed')
      expect((thrown as Error).message).not.toContain('secret')
      expect((thrown as Error).message).not.toContain('profile')
      expect((thrown as Error).message).not.toContain('provider')
    }
  })

  test('cleans up both handlers exactly once', () => {
    const ipcMain = new FakeIpcMain()
    const cleanup = registerAgentHostInteractionIpc({
      ipcMain,
      service: createServiceHarness().service,
      isTrustedSender: () => true,
    })

    cleanup()
    cleanup()

    expect(ipcMain.handlers.size).toBe(0)
    expect(ipcMain.removedChannels.sort()).toEqual([
      AGENT_IPC_CHANNELS.HOST_INTERACTION_PENDING_SNAPSHOT,
      AGENT_IPC_CHANNELS.HOST_INTERACTION_RESPOND,
    ].sort())
  })

  test('does not swallow duplicate registration and preserves existing handlers', () => {
    const ipcMain = new FakeIpcMain()
    const firstCleanup = registerAgentHostInteractionIpc({
      ipcMain,
      service: createServiceHarness().service,
      isTrustedSender: () => true,
    })

    expect(() => registerAgentHostInteractionIpc({
      ipcMain,
      service: createServiceHarness().service,
      isTrustedSender: () => true,
    })).toThrow(`duplicate handler: ${AGENT_IPC_CHANNELS.HOST_INTERACTION_PENDING_SNAPSHOT}`)
    expect(ipcMain.handlers.size).toBe(2)

    firstCleanup()
  })

  test('rolls back a partial registration without removing the pre-existing handler', () => {
    const ipcMain = new FakeIpcMain()
    const existingHandler: InvokeHandler = () => ({ existing: true })
    ipcMain.handle(AGENT_IPC_CHANNELS.HOST_INTERACTION_RESPOND, existingHandler)

    expect(() => registerAgentHostInteractionIpc({
      ipcMain,
      service: createServiceHarness().service,
      isTrustedSender: () => true,
    })).toThrow(`duplicate handler: ${AGENT_IPC_CHANNELS.HOST_INTERACTION_RESPOND}`)
    expect(ipcMain.handlers.has(
      AGENT_IPC_CHANNELS.HOST_INTERACTION_PENDING_SNAPSHOT,
    )).toBe(false)
    expect(ipcMain.handlers.get(
      AGENT_IPC_CHANNELS.HOST_INTERACTION_RESPOND,
    )).toBe(existingHandler)
  })
})
