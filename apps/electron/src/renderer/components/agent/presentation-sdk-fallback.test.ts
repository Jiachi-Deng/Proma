import { describe, expect, test } from 'bun:test'
import type { SDKMessage } from '@proma/shared'
import { shouldFallbackToSDKHistory } from './presentation-sdk-fallback'

function user(content: unknown[], extra: Record<string, unknown> = {}): SDKMessage {
  return {
    type: 'user',
    message: { content },
    parent_tool_use_id: null,
    ...extra,
  } as unknown as SDKMessage
}

function assistant(content: unknown[], extra: Record<string, unknown> = {}): SDKMessage {
  return {
    type: 'assistant',
    message: { content },
    parent_tool_use_id: null,
    ...extra,
  } as unknown as SDKMessage
}

function commandHistory(result: unknown = 'ok'): SDKMessage[] {
  return [
    assistant([{
      type: 'tool_use',
      id: 'bash-1',
      name: 'Bash',
      input: { command: 'printf ok' },
    }]),
    user([{
      type: 'tool_result',
      tool_use_id: 'bash-1',
      content: result,
    }]),
  ]
}

describe('shouldFallbackToSDKHistory', () => {
  test('allows empty and simple Claude text histories', () => {
    expect(shouldFallbackToSDKHistory([])).toBe(false)
    expect(shouldFallbackToSDKHistory([
      user([{ type: 'text', text: 'Inspect the repository.' }]),
      assistant([
        { type: 'thinking', thinking: 'I should read the source.', signature: 'provider-only' },
        { type: 'text', text: 'Done.' },
      ]),
    ])).toBe(false)
  })

  test('allows ordinary command tools and JSON-safe tool results', () => {
    expect(shouldFallbackToSDKHistory(commandHistory({
      exitCode: 0,
      rows: [{ text: 'ok', values: [true, null, 1] }],
    }))).toBe(false)
  })

  test('falls back for system, compact, and unknown SDK messages', () => {
    expect(shouldFallbackToSDKHistory([{
      type: 'system',
      subtype: 'compact_boundary',
    } as SDKMessage])).toBe(true)
    expect(shouldFallbackToSDKHistory([{
      type: 'future_provider_event',
    } as SDKMessage])).toBe(true)
  })

  test('falls back for TaskProgressCard and sub-agent tools', () => {
    for (const name of ['Agent', 'Task', 'TaskCreate', 'TaskUpdate', 'TodoWrite']) {
      expect(shouldFallbackToSDKHistory([
        assistant([{ type: 'tool_use', id: `tool-${name}`, name, input: {} }]),
      ])).toBe(true)
    }

    expect(shouldFallbackToSDKHistory([
      assistant([{ type: 'text', text: 'sidechain' }], { parent_tool_use_id: 'agent-1' }),
    ])).toBe(true)
  })

  test('falls back when an assistant carries an SDK error', () => {
    expect(shouldFallbackToSDKHistory([
      assistant([{ type: 'text', text: 'partial' }], {
        error: { message: 'provider failed', errorType: 'api_error' },
      }),
    ])).toBe(true)
  })

  test('falls back for image, document, binary, and unknown typed tool results', () => {
    for (const type of ['image', 'document', 'binary', 'future_block']) {
      expect(shouldFallbackToSDKHistory(commandHistory([{
        type,
        source: { type: 'base64', data: 'AA==' },
      }]))).toBe(true)
    }
  })

  test('allows a normal result and tool progress update', () => {
    expect(shouldFallbackToSDKHistory([{
      type: 'result',
      subtype: 'success',
      usage: {
        input_tokens: 10,
        output_tokens: 4,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: 1,
      },
    } as SDKMessage])).toBe(false)

    expect(shouldFallbackToSDKHistory([{
      type: 'tool_progress',
      tool_use_id: 'bash-1',
      tool_name: 'Bash',
      parent_tool_use_id: null,
      elapsed_time_seconds: 1.5,
    } as SDKMessage])).toBe(false)
  })

  test('falls back for malformed blocks without invoking accessors', () => {
    let getterCalls = 0
    const malformed = Object.create(null) as Record<string, unknown>
    Object.defineProperty(malformed, 'type', {
      enumerable: true,
      get() {
        getterCalls += 1
        return 'text'
      },
    })
    Object.defineProperty(malformed, 'text', {
      enumerable: true,
      value: 'must not be read',
    })

    expect(shouldFallbackToSDKHistory([
      assistant([malformed]),
    ])).toBe(true)
    expect(getterCalls).toBe(0)

    expect(shouldFallbackToSDKHistory([
      assistant([{ type: 'redacted_thinking', data: 'opaque' }]),
    ])).toBe(true)

    expect(shouldFallbackToSDKHistory([
      assistant([{ type: 'text', text: 'invalid envelope' }], { uuid: '' }),
    ])).toBe(true)
  })

  test('falls back for transparent and nested Proxies', () => {
    const proxiedMessage = new Proxy(assistant([{ type: 'text', text: 'hidden proxy' }]), {})
    expect(shouldFallbackToSDKHistory([proxiedMessage])).toBe(true)

    const proxiedInput = new Proxy({ command: 'pwd' }, {})
    expect(shouldFallbackToSDKHistory([
      assistant([{ type: 'tool_use', id: 'bash-1', name: 'Bash', input: proxiedInput }]),
    ])).toBe(true)

    let propertyReads = 0
    const throwingProxy = new Proxy(assistant([{ type: 'text', text: 'trap' }]), {
      ownKeys() {
        throw new Error('blocked ownKeys trap')
      },
      get() {
        propertyReads += 1
        throw new Error('must not read through Proxy')
      },
    })
    expect(shouldFallbackToSDKHistory([throwingProxy])).toBe(true)
    expect(propertyReads).toBe(0)
  })

  test('does not mutate accepted or rejected histories', () => {
    const accepted = commandHistory([{ type: 'text', text: 'ok' }])
    const rejected = [assistant([{
      type: 'tool_use',
      id: 'task-1',
      name: 'Agent',
      input: { prompt: 'delegate' },
    }])]
    const acceptedBefore = JSON.stringify(accepted)
    const rejectedBefore = JSON.stringify(rejected)

    expect(shouldFallbackToSDKHistory(accepted)).toBe(false)
    expect(shouldFallbackToSDKHistory(rejected)).toBe(true)
    expect(JSON.stringify(accepted)).toBe(acceptedBefore)
    expect(JSON.stringify(rejected)).toBe(rejectedBefore)
  })
})
