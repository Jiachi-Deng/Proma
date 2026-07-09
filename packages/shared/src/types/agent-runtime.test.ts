import { describe, expect, test } from 'bun:test'
import {
  createDefaultClaudeRuntimeBinding,
  isAgentRuntimeBinding,
  type AgentRuntimeCapabilities,
  type AgentRuntimeController,
  type AgentRuntimeEvent,
} from './index'

const fakeAdapterCapabilities: AgentRuntimeCapabilities = {
  textStreaming: false,
  reasoning: false,
  usage: false,
  history: false,
  interrupt: false,
  queue: true,
  commandExecution: false,
  fileChanges: false,
  webSearch: false,
  approvals: false,
  requestUserInput: false,
  mcp: false,
  fork: false,
  fileRewind: false,
  automation: false,
  headless: false,
  delegation: false,
  backgroundTasks: false,
}

describe('Agent runtime shared contract', () => {
  test('为 legacy 会话创建完整且可测试的 Claude binding', () => {
    expect(createDefaultClaudeRuntimeBinding({
      profileId: 'profile-1',
      adapterVersion: 'adapter-test',
      capabilitySetVersion: '7',
      boundAt: 123,
      providerSessionId: 'sdk-session-1',
      binaryVersion: '0.3.201',
      protocolVersion: 'sdk-v1',
    })).toEqual({
      schemaVersion: 1,
      kind: 'claude-sdk',
      profileId: 'profile-1',
      adapterVersion: 'adapter-test',
      capabilitySetVersion: '7',
      boundAt: 123,
      providerSessionId: 'sdk-session-1',
      binaryVersion: '0.3.201',
      protocolVersion: 'sdk-v1',
    })
  })

  test('严格校验已锁定的 runtime binding', () => {
    const claudeBinding = createDefaultClaudeRuntimeBinding({ boundAt: 123 })
    expect(isAgentRuntimeBinding(claudeBinding)).toBe(true)
    expect(isAgentRuntimeBinding({
      schemaVersion: 1,
      kind: 'codex-app-server',
      profileId: 'chatgpt-default',
      adapterVersion: '1',
      capabilitySetVersion: '1',
      boundAt: 123,
      providerSessionId: 'thread-1',
      binaryVersion: '0.139.0',
      protocolVersion: '0.139.0',
    })).toBe(true)

    expect(isAgentRuntimeBinding(null)).toBe(false)
    expect(isAgentRuntimeBinding({})).toBe(false)
    expect(isAgentRuntimeBinding({ ...claudeBinding, schemaVersion: 2 })).toBe(false)
    expect(isAgentRuntimeBinding({ ...claudeBinding, kind: 'fixture-runtime' })).toBe(false)
    expect(isAgentRuntimeBinding({ ...claudeBinding, capabilitySetVersion: 1 })).toBe(false)
    expect(isAgentRuntimeBinding({ ...claudeBinding, providerSessionId: 42 })).toBe(false)
  })

  test('fake adapter 可实现 controller contract', async () => {
    const binding = createDefaultClaudeRuntimeBinding({
      profileId: 'fake-profile',
      adapterVersion: 'fake-adapter',
      capabilitySetVersion: '1',
      boundAt: 123,
    })
    const controller: AgentRuntimeController = {
      kind: 'claude-sdk',
      capabilities(runtimeBinding) {
        return runtimeBinding.kind === this.kind
          ? fakeAdapterCapabilities
          : { ...fakeAdapterCapabilities, queue: false }
      },
      async run(input, eventSink) {
        const event: AgentRuntimeEvent = {
          schemaVersion: 1,
          eventId: 'event-1',
          runId: 'run-1',
          sequence: 0,
          runtime: this.kind,
          sessionId: input.sessionId,
          turnId: 'turn-1',
          type: 'run.completed',
          timestamp: 1,
          payload: {},
        }
        await eventSink(event)
        return {
          runId: event.runId,
          sessionId: input.sessionId,
          runtimeBinding: binding,
          status: 'completed',
        }
      },
      async stop() {},
      async queue(input) {
        queuedMessageId = input.uuid
      },
      isActive() {
        return false
      },
      async dispose() {},
    }
    const events: AgentRuntimeEvent[] = []
    let queuedMessageId: string | undefined

    const result = await controller.run(
      { sessionId: 'session-1', userMessage: 'hello', channelId: 'channel-1' },
      (event) => {
        events.push(event)
      },
    )

    expect(controller.kind).toBe('claude-sdk')
    expect(controller.capabilities(binding).queue).toBe(true)
    await controller.queue?.({
      sessionId: 'session-1',
      userMessage: 'next',
      uuid: 'queue-1',
    })
    expect(queuedMessageId).toBe('queue-1')
    expect(events.map((event) => event.type)).toEqual(['run.completed'])
    expect(result).toEqual({
      runId: 'run-1',
      sessionId: 'session-1',
      runtimeBinding: binding,
      status: 'completed',
    })
  })
})
