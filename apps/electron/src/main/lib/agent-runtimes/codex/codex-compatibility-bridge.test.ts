import { describe, expect, test } from 'bun:test'
import type { AgentRuntimeEvent, AgentStreamPayload, SDKMessage } from '@proma/shared'
import {
  CodexCompatibilityBridge,
  codexCompatTransientBatchKey,
  rebuildCodexCompatMessages,
  type CodexCompatibilityBridgeClock,
} from './codex-compatibility-bridge'

describe('CodexCompatibilityBridge', () => {
  test('batches transient text for 50ms without persisting token chunks', () => {
    const fixture = createFixture()
    fixture.bridge.handle(event(1, 'message.delta', 'item/agentMessage/delta', {
      threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', delta: 'Hel',
    }, { itemId: 'item-1' }))
    fixture.bridge.handle(event(2, 'message.delta', 'item/agentMessage/delta', {
      threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', delta: 'lo',
    }, { itemId: 'item-1' }))

    expect(fixture.persisted).toEqual([])
    expect(fixture.emitted).toEqual([])
    fixture.clock.fire()
    expect(fixture.emitted).toHaveLength(1)
    expect(messageContent(fixture.emitted[0]!.payload)).toEqual([{ type: 'text', text: 'Hello' }])
    expect(fixture.persisted).toEqual([])
  })

  test('flushes transient content before caching and emitting a persistent completion', () => {
    const fixture = createFixture()
    fixture.bridge.handle(event(1, 'user.message', 'proma/userMessage', {
      threadId: 'thread-1', text: 'Hello',
    }))
    fixture.bridge.handle(event(2, 'message.delta', 'item/agentMessage/delta', {
      threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', delta: 'Hi',
    }, { itemId: 'item-1' }))
    fixture.bridge.handle(event(3, 'item.completed', 'item/completed', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: { type: 'agentMessage', id: 'item-1', text: 'Hi there' },
    }, { itemId: 'item-1' }))

    expect(fixture.persisted.map(({ messages }) => messages[0]?.type)).toEqual([
      'user', 'assistant',
    ])
    expect(fixture.emitted.map(({ payload }) => (
      payload.kind === 'sdk_message'
        ? (payload.message as Record<string, unknown>)._codexTransient === true
        : false
    ))).toEqual([false, true, false])
    expect(messageContent(fixture.emitted[1]!.payload)).toEqual([{ type: 'text', text: 'Hi' }])
    expect(messageContent(fixture.emitted[2]!.payload)).toEqual([{ type: 'text', text: 'Hi there' }])
  })

  test('keeps only the latest usage projection inside a batch', () => {
    const fixture = createFixture()
    fixture.bridge.handle(usageEvent(1, 10))
    fixture.bridge.handle(usageEvent(2, 20))
    fixture.clock.fire()

    expect(fixture.emitted).toHaveLength(1)
    const payload = fixture.emitted[0]!.payload
    expect(payload.kind).toBe('sdk_message')
    if (payload.kind === 'sdk_message') {
      const body = (payload.message as Record<string, unknown>).message as Record<string, unknown>
      expect(body.usage).toMatchObject({ output_tokens: 20 })
    }
  })

  test('rebuilds only deterministic persistent messages from Runtime Events', () => {
    const events = [
      event(1, 'user.message', 'proma/userMessage', { threadId: 'thread-1', text: 'Hello' }),
      event(2, 'message.delta', 'item/agentMessage/delta', {
        threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', delta: 'Hi',
      }, { itemId: 'item-1' }),
      event(3, 'item.completed', 'item/completed', {
        threadId: 'thread-1', turnId: 'turn-1',
        item: { type: 'agentMessage', id: 'item-1', text: 'Hi' },
      }, { itemId: 'item-1' }),
    ]
    expect(JSON.stringify(rebuildCodexCompatMessages(events))).toBe(
      JSON.stringify(rebuildCodexCompatMessages(events)),
    )
    expect(rebuildCodexCompatMessages(events).map((message) => message.type)).toEqual([
      'user', 'assistant',
    ])
  })

  test('persists tool_use before tool_result while output and progress remain buffer-only', () => {
    const fixture = createFixture()
    fixture.bridge.handle(event(1, 'item.started', 'item/started', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: {
        type: 'commandExecution', id: 'command-1', command: 'pwd', cwd: '/workspace',
        status: 'inProgress',
      },
      startedAtMs: 1_700_000_000_001,
    }, { itemId: 'command-1' }))
    fixture.bridge.handle(event(2, 'command.output.delta', 'item/commandExecution/outputDelta', {
      threadId: 'thread-1', turnId: 'turn-1', itemId: 'command-1', delta: 'partial',
    }, { itemId: 'command-1' }))
    fixture.bridge.handle(event(3, 'item.completed', 'item/completed', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: {
        type: 'commandExecution', id: 'command-1', status: 'completed',
        aggregatedOutput: '/workspace', exitCode: 0,
      },
      completedAtMs: 1_700_000_000_003,
    }, { itemId: 'command-1' }))

    fixture.bridge.handle(event(4, 'item.started', 'item/started', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: {
        type: 'mcpToolCall', id: 'mcp-1', server: 'github', tool: 'get_issue',
        status: 'inProgress', arguments: { issue: 42 },
      },
      startedAtMs: 1_700_000_000_004,
    }, { itemId: 'mcp-1' }))
    fixture.bridge.handle(event(5, 'tool.progress', 'item/mcpToolCall/progress', {
      threadId: 'thread-1', turnId: 'turn-1', itemId: 'mcp-1', message: 'Reading',
    }, { itemId: 'mcp-1' }))
    fixture.bridge.handle(event(6, 'item.completed', 'item/completed', {
      threadId: 'thread-1',
      turnId: 'turn-1',
      item: {
        type: 'mcpToolCall', id: 'mcp-1', server: 'github', tool: 'get_issue',
        status: 'completed', result: { content: ['done'] }, error: null,
      },
      completedAtMs: 1_700_000_000_006,
    }, { itemId: 'mcp-1' }))

    expect(fixture.persisted.map(({ messages }) => messages[0]?.type)).toEqual([
      'assistant', 'user', 'assistant', 'user',
    ])
    expect(fixture.emitted.map(({ payload }) => (
      payload.kind === 'sdk_message' ? payload.message.type : undefined
    ))).toEqual(['assistant', 'user', 'assistant', 'user'])
    expect(fixture.clock.pending()).toBe(0)
    expect(messageContent(fixture.emitted[1]!.payload)).toEqual([{
      type: 'tool_result',
      tool_use_id: 'command-1',
      content: '/workspace\n[status=completed, exitCode=0]',
    }])
  })

  test('isolates transient tool progress batch keys by tool_use_id', () => {
    const progress = (toolUseId: string): SDKMessage => ({
      type: 'tool_progress',
      tool_use_id: toolUseId,
      tool_name: 'mcp__github__get_issue',
      parent_tool_use_id: null,
      session_id: 'thread-1',
    })

    expect(codexCompatTransientBatchKey(progress('tool-a'))).toBe(
      codexCompatTransientBatchKey(progress('tool-a')),
    )
    expect(codexCompatTransientBatchKey(progress('tool-a'))).not.toBe(
      codexCompatTransientBatchKey(progress('tool-b')),
    )
  })

  test('unknown and malformed first events do not reserve a run session', () => {
    const unknown = createFixture()
    unknown.bridge.handle(event(1, 'provider.unknown', 'future/notification', {}))
    expect(() => unknown.bridge.handle(event(2, 'run.started', 'proma/runStarted', {}, {
      sessionId: 'session-other',
    }))).not.toThrow()

    const malformed = createFixture()
    malformed.bridge.handle(event(1, 'item.started', 'item/started', {
      threadId: 'thread-1', turnId: 'turn-1', item: { type: 'commandExecution', id: 42 },
    }))
    expect(() => malformed.bridge.handle(event(2, 'run.started', 'proma/runStarted', {}, {
      sessionId: 'session-other',
    }))).not.toThrow()
  })

  test('terminal lifecycle flushes and releases run state; dispose is final', () => {
    const fixture = createFixture()
    fixture.bridge.handle(event(1, 'message.delta', 'item/agentMessage/delta', {
      threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1', delta: 'partial',
    }, { itemId: 'item-1' }))
    fixture.bridge.handle(event(2, 'run.failed', 'proma/runFailed', {}))
    expect(fixture.emitted).toHaveLength(1)
    expect(fixture.clock.pending()).toBe(0)
    fixture.bridge.dispose()
    fixture.bridge.dispose()
    expect(() => fixture.bridge.handle(event(3, 'run.started', 'proma/runStarted', {}))).toThrow(
      'disposed',
    )
  })

  test('rejects a reused runId crossing Proma session boundaries', () => {
    const fixture = createFixture()
    fixture.bridge.handle(event(1, 'run.started', 'proma/runStarted', {}))
    expect(() => fixture.bridge.handle(event(2, 'run.started', 'proma/runStarted', {}, {
      sessionId: 'session-other',
    }))).toThrow('cannot cross')
  })
})

function createFixture() {
  const persisted: Array<{ sessionId: string; messages: SDKMessage[] }> = []
  const emitted: Array<{ sessionId: string; payload: AgentStreamPayload }> = []
  const clock = new FakeClock()
  const bridge = new CodexCompatibilityBridge({
    persistMessages(sessionId, messages) { persisted.push({ sessionId, messages }) },
    emit(sessionId, payload) { emitted.push({ sessionId, payload }) },
    clock,
  })
  return { bridge, persisted, emitted, clock }
}

class FakeClock implements CodexCompatibilityBridgeClock {
  private callbacks = new Map<number, () => void>()
  private nextId = 1

  setTimeout(callback: () => void): number {
    const id = this.nextId++
    this.callbacks.set(id, callback)
    return id
  }

  clearTimeout(handle: unknown): void {
    this.callbacks.delete(handle as number)
  }

  fire(): void {
    const callbacks = [...this.callbacks.values()]
    this.callbacks.clear()
    for (const callback of callbacks) callback()
  }

  pending(): number { return this.callbacks.size }
}

function event(
  sequence: number,
  type: string,
  method: string,
  params: unknown,
  overrides: Partial<AgentRuntimeEvent> = {},
): AgentRuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: `event-${sequence}`,
    runId: 'run-1',
    sequence,
    runtime: 'codex-app-server',
    sessionId: 'session-1',
    providerSessionId: 'thread-1',
    turnId: 'turn-1',
    type,
    timestamp: 1_700_000_000_000 + sequence,
    payload: { method, params },
    ...overrides,
  }
}

function usageEvent(sequence: number, outputTokens: number): AgentRuntimeEvent {
  const breakdown = {
    totalTokens: 100 + outputTokens,
    inputTokens: 100,
    cachedInputTokens: 20,
    outputTokens,
    reasoningOutputTokens: 5,
  }
  return event(sequence, 'usage.updated', 'thread/tokenUsage/updated', {
    threadId: 'thread-1',
    turnId: 'turn-1',
    tokenUsage: { total: breakdown, last: breakdown, modelContextWindow: 258_400 },
  })
}

function messageContent(payload: AgentStreamPayload): unknown {
  if (payload.kind !== 'sdk_message') return undefined
  const body = (payload.message as Record<string, unknown>).message as Record<string, unknown>
  return body.content
}
