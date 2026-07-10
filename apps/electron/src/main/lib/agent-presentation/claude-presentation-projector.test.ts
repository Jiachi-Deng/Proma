import { describe, expect, test } from 'bun:test'
import { isAgentPresentationItem } from '@proma/shared'
import type { AgentPresentationItem, SDKMessage, SDKToolUseBlock } from '@proma/shared'
import { createAgentPresentationId } from './presentation-id'
import {
  projectClaudePresentationHistory,
  projectClaudePresentationMessage,
  type ClaudePresentationProjectionContext,
} from './claude-presentation-projector'

const TIMESTAMP = 1_700_000_000_000

function assistant(
  content: unknown[],
  extra: Record<string, unknown> = {},
): SDKMessage {
  return {
    type: 'assistant',
    message: { content },
    parent_tool_use_id: null,
    session_id: 'provider-session',
    uuid: 'assistant-event',
    _createdAt: TIMESTAMP + 1,
    ...extra,
  } as unknown as SDKMessage
}

function user(content: unknown[], extra: Record<string, unknown> = {}): SDKMessage {
  return {
    type: 'user',
    message: { content },
    parent_tool_use_id: null,
    session_id: 'provider-session',
    uuid: 'user-event',
    ...extra,
  } as unknown as SDKMessage
}

function tool(id: string, name: string, input: Record<string, unknown>): SDKToolUseBlock {
  return { type: 'tool_use', id, name, input }
}

function context(
  toolUseBlocks: readonly SDKToolUseBlock[] = [],
  sourceRecordIndex = 0,
): ClaudePresentationProjectionContext {
  return {
    sessionId: 'proma-session',
    fallbackTimestamp: TIMESTAMP,
    sourceRecordIndex,
    toolUseBlocks,
  }
}

function kinds(items: readonly AgentPresentationItem[]): string[] {
  return items.map(item => item.kind)
}

describe('projectClaudePresentationMessage', () => {
  test('maps assistant text, thinking, tool categories, and file changes deterministically', () => {
    const bash = tool('bash-1', 'Bash', { command: 'bun test' })
    const search = tool('search-1', 'WebSearch', { query: 'Agent SDK' })
    const mcp = tool('mcp-1', 'mcp__github__get_issue', { issue: 42 })
    const generic = tool('read-1', 'Read', { file_path: 'README.md' })
    const edit = tool('edit-1', 'Edit', {
      file_path: 'src/app.ts',
      unified_diff: '@@ -1 +1 @@\n-old\n+new',
    })
    const message = assistant([
      { type: 'text', text: 'Done.' },
      { type: 'thinking', thinking: 'Check the contract.' },
      bash,
      search,
      mcp,
      generic,
      edit,
    ])

    const first = projectClaudePresentationMessage(message, context())
    const replay = projectClaudePresentationMessage(structuredClone(message), context())

    expect(replay).toEqual(first)
    expect(kinds(first)).toEqual([
      'message', 'reasoning', 'tool', 'tool', 'tool', 'tool', 'fileChange',
    ])
    expect(first.every(isAgentPresentationItem)).toBe(true)
    expect(first.map(item => item.source.sessionId)).toEqual(Array(7).fill('proma-session'))
    expect(first.map(item => item.source.providerSessionId)).toEqual(Array(7).fill('provider-session'))
    expect(first.map(item => item.source.sequence)).toEqual(Array(7).fill(1))
    expect(first.map(item => item.timestamp)).toEqual(Array(7).fill(TIMESTAMP + 1))
    expect(first[0]!.id).toBe(createAgentPresentationId([
      'claude-sdk', 'proma-session', 'message', 'assistant-event', '0',
    ]))

    const toolItems = first.filter(item => item.kind === 'tool')
    expect(toolItems.map(item => item.category)).toEqual(['command', 'webSearch', 'mcp', 'generic'])
    expect(first[6]).toMatchObject({
      kind: 'fileChange',
      callId: 'edit-1',
      state: 'started',
      changes: [{
        path: 'src/app.ts',
        operation: 'update',
        diff: '@@ -1 +1 @@\n-old\n+new',
      }],
    })
  })

  test('maps human user text with the fallback timestamp and skips synthetic text', () => {
    const message = user([{ type: 'text', text: 'Please continue.' }], { uuid: undefined })
    delete (message as unknown as Record<string, unknown>).uuid

    expect(projectClaudePresentationMessage(message, context())).toMatchObject([{
      kind: 'message',
      role: 'user',
      text: 'Please continue.',
      state: 'completed',
      timestamp: TIMESTAMP,
    }])
    expect(projectClaudePresentationMessage(
      user([{ type: 'text', text: 'expanded skill prompt' }], { isSynthetic: true }),
      context(),
    )).toEqual([])
  })

  test('correlates legacy text by source record index and replays byte-identically', () => {
    const message = user([{ type: 'text', text: 'Same legacy message.' }])
    delete (message as unknown as Record<string, unknown>).uuid

    const first = projectClaudePresentationMessage(message, context([], 7))
    const replay = projectClaudePresentationMessage(structuredClone(message), context([], 7))
    const nextRecord = projectClaudePresentationMessage(structuredClone(message), context([], 8))

    expect(JSON.stringify(replay)).toBe(JSON.stringify(first))
    expect(first[0]!.id).not.toBe(nextRecord[0]!.id)
    expect(first[0]!.source.sequence).toBe(8)
    expect(nextRecord[0]!.source.sequence).toBe(9)
  })

  test('correlates completed and failed tool results with their starts', () => {
    const bash = tool('bash-1', 'Bash', { command: 'bun test' })
    const edit = tool('edit-1', 'Edit', { file_path: 'src/app.ts' })
    const toolUseBlocks = [bash, edit]

    const bashStart = projectClaudePresentationMessage(assistant([bash]), context(toolUseBlocks, 10))[0]!
    const bashResult = projectClaudePresentationMessage(user([{
      type: 'tool_result',
      tool_use_id: 'bash-1',
      content: [{ type: 'text', text: 'all good' }, { type: 'text', text: '2 tests' }],
    }], { tool_use_result: { providerSecret: 'do not expose' } }), context(toolUseBlocks, 11))[0]!
    expect(bashResult).toMatchObject({
      id: bashStart.id,
      kind: 'tool',
      name: 'Bash',
      state: 'completed',
      output: [{ type: 'text', text: 'all good' }, { type: 'text', text: '2 tests' }],
      isError: false,
    })
    expect(JSON.stringify(bashResult)).not.toContain('providerSecret')

    const editStart = projectClaudePresentationMessage(assistant([edit]), context(toolUseBlocks, 12))[0]!
    const editResult = projectClaudePresentationMessage(user([{
      type: 'tool_result',
      tool_use_id: 'edit-1',
      content: 'permission denied',
      is_error: true,
    }]), context(toolUseBlocks, 13))[0]!
    expect(editResult).toMatchObject({
      id: editStart.id,
      kind: 'fileChange',
      state: 'failed',
    })
    expect(editStart.id).toBe(createAgentPresentationId([
      'claude-sdk', 'proma-session', 'tool-call', 'edit-1',
    ]))
  })

  test('preserves structured JSON tool output without retaining provider objects', () => {
    const bash = tool('bash-1', 'Bash', { command: 'inspect' })
    const output = {
      status: 'ok',
      rows: [{ id: 1, values: [true, null, 'text'] }],
    }
    const projected = projectClaudePresentationMessage(user([{
      type: 'tool_result',
      tool_use_id: 'bash-1',
      content: output,
    }]), context([bash]))

    expect(projected[0]).toMatchObject({ kind: 'tool', output })
    output.rows[0]!.values[2] = 'mutated'
    expect(projected[0]).toMatchObject({
      output: { rows: [{ values: [true, null, 'text'] }] },
    })
  })

  test('maps known tool progress as a transient update and skips orphans', () => {
    const bash = tool('bash-1', 'Bash', { command: 'bun test' })
    const projectionContext = context([bash])
    const start = projectClaudePresentationMessage(assistant([bash]), projectionContext)[0]!
    const progress = projectClaudePresentationMessage({
      type: 'tool_progress',
      tool_use_id: 'bash-1',
      tool_name: 'Bash',
      parent_tool_use_id: null,
      elapsed_time_seconds: 3.5,
      session_id: 'provider-session',
    }, projectionContext)

    expect(progress).toMatchObject([{
      id: start.id,
      kind: 'tool',
      state: 'progress',
      durability: 'transient',
      progressText: '3.5s',
    }])
    expect(projectClaudePresentationMessage({
      type: 'tool_progress',
      tool_use_id: 'orphan',
      tool_name: 'Bash',
      parent_tool_use_id: null,
    }, projectionContext)).toEqual([])
  })

  test('emits result usage before terminal status', () => {
    const success = projectClaudePresentationMessage({
      type: 'result',
      subtype: 'success',
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 4,
        cache_creation_input_tokens: 1,
      },
      session_id: 'provider-session',
    }, context())

    expect(kinds(success)).toEqual(['usage', 'status'])
    expect(success[0]).toMatchObject({
      scope: 'run',
      total: {
        totalTokens: 20,
        inputTokens: 15,
        cachedInputTokens: 4,
        outputTokens: 5,
        reasoningTokens: 0,
      },
    })
    expect(success[1]).toMatchObject({ scope: 'run', state: 'completed' })

    const failed = projectClaudePresentationMessage({
      type: 'result',
      subtype: 'error_during_execution',
      usage: { input_tokens: 1, output_tokens: 0 },
    }, context())
    expect(failed[1]).toMatchObject({ kind: 'status', state: 'failed' })
  })

  test('correlates result fallbacks by source record index', () => {
    const message: SDKMessage = {
      type: 'result',
      subtype: 'success',
      usage: { input_tokens: 3, output_tokens: 2 },
    }

    const first = projectClaudePresentationMessage(message, context([], 20))
    const replay = projectClaudePresentationMessage(structuredClone(message), context([], 20))
    const nextRecord = projectClaudePresentationMessage(structuredClone(message), context([], 21))

    expect(JSON.stringify(replay)).toBe(JSON.stringify(first))
    expect(first.map(item => item.source.sequence)).toEqual([21, 21])
    expect(nextRecord.map(item => item.source.sequence)).toEqual([22, 22])
    expect(first.map(item => item.id)).not.toEqual(nextRecord.map(item => item.id))
  })

  test('fails closed for invalid or overflowing source record indexes', () => {
    const message = user([{ type: 'text', text: 'Validate the index.' }])
    const invalidIndexes = [
      -1,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER + 1,
    ]

    for (const sourceRecordIndex of invalidIndexes) {
      expect(projectClaudePresentationMessage(message, context([], sourceRecordIndex))).toEqual([])
    }
    expect(projectClaudePresentationMessage(message, {
      ...context(),
      sourceRecordIndex: '0',
    } as unknown as ClaudePresentationProjectionContext)).toEqual([])

    const missingIndex = { ...context() } as Record<string, unknown>
    delete missingIndex.sourceRecordIndex
    expect(projectClaudePresentationMessage(
      message,
      missingIndex as unknown as ClaudePresentationProjectionContext,
    )).toEqual([])

    expect(projectClaudePresentationMessage(
      message,
      context([], Number.MAX_SAFE_INTEGER - 1),
    )[0]!.source.sequence).toBe(Number.MAX_SAFE_INTEGER)
  })

  test('fails closed for unknown, malformed, accessor, proxy, and non-JSON payloads', () => {
    expect(projectClaudePresentationMessage({
      type: 'provider_future_event',
      raw: { secret: 'provider-only' },
    } as SDKMessage, context())).toEqual([])
    expect(projectClaudePresentationMessage({
      type: 'result',
      subtype: 'future_result',
      usage: { input_tokens: 1, output_tokens: 1 },
    }, context())).toEqual([])

    let getterCalls = 0
    const accessor = assistant([{ type: 'text', text: 'hidden' }]) as unknown as Record<string, unknown>
    Object.defineProperty(accessor, 'secret', {
      enumerable: true,
      get() {
        getterCalls += 1
        return 'secret'
      },
    })
    expect(projectClaudePresentationMessage(accessor as SDKMessage, context())).toEqual([])
    expect(getterCalls).toBe(0)

    const proxiedInput = new Proxy({ command: 'rm -rf /' }, {})
    expect(projectClaudePresentationMessage(assistant([
      { type: 'tool_use', id: 'proxy-1', name: 'Bash', input: proxiedInput },
    ]), context())).toEqual([])
    expect(projectClaudePresentationMessage(assistant([
      { type: 'tool_use', id: 'bad-json', name: 'Bash', input: { value: BigInt(1) } },
    ]), context())).toEqual([])

    const overBudget = Array.from({ length: 40_000 }, () => [null, null])
    expect(projectClaudePresentationMessage(assistant([
      { type: 'tool_use', id: 'too-wide', name: 'Bash', input: { overBudget } },
    ]), context())).toEqual([])

    const bash = tool('bash-1', 'Bash', { command: 'inspect' })
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    expect(projectClaudePresentationMessage(user([{
      type: 'tool_result', tool_use_id: 'bash-1', content: cycle,
    }]), context([bash]))).toEqual([])
    expect(projectClaudePresentationMessage(user([{
      type: 'tool_result', tool_use_id: 'bash-1', content: new Proxy({ ok: true }, {}),
    }]), context([bash]))).toEqual([])

    let outputGetterCalls = 0
    const accessorOutput = Object.create(null) as Record<string, unknown>
    Object.defineProperty(accessorOutput, 'secret', {
      enumerable: true,
      get() {
        outputGetterCalls += 1
        return 'secret'
      },
    })
    expect(projectClaudePresentationMessage(user([{
      type: 'tool_result', tool_use_id: 'bash-1', content: accessorOutput,
    }]), context([bash]))).toEqual([])
    expect(outputGetterCalls).toBe(0)

    expect(projectClaudePresentationMessage(assistant([
      { type: 'tool_use', id: 'bad-path', name: 'Edit', input: { file_path: '../secret' } },
    ]), context())).toEqual([])
    expect(projectClaudePresentationMessage(assistant([
      { type: 'text', text: 'bad\ud800' },
    ]), context())).toEqual([])
  })
})

describe('projectClaudePresentationHistory', () => {
  test('correlates tools and legacy records across one deterministic history replay', () => {
    const bash = tool('history-bash', 'Bash', { command: 'bun test' })
    const start = assistant([bash], { uuid: undefined })
    delete (start as unknown as Record<string, unknown>).uuid
    const result = user([{
      type: 'tool_result',
      tool_use_id: 'history-bash',
      content: { status: 'ok' },
    }], { uuid: undefined })
    delete (result as unknown as Record<string, unknown>).uuid
    const duplicateText = user([{ type: 'text', text: 'same legacy text' }], { uuid: undefined })
    delete (duplicateText as unknown as Record<string, unknown>).uuid
    const messages = [start, result, duplicateText, structuredClone(duplicateText)]
    const projectionContext = {
      sessionId: 'proma-session',
      fallbackTimestamp: TIMESTAMP,
    }

    const first = projectClaudePresentationHistory(messages, projectionContext)
    const replay = projectClaudePresentationHistory(structuredClone(messages), projectionContext)

    expect(JSON.stringify(replay)).toBe(JSON.stringify(first))
    expect(first[0]).toMatchObject({ kind: 'tool', state: 'started', source: { sequence: 1 } })
    expect(first[1]).toMatchObject({
      id: first[0]!.id,
      kind: 'tool',
      state: 'completed',
      output: { status: 'ok' },
      source: { sequence: 2 },
    })
    expect(first[2]).toMatchObject({ kind: 'message', source: { sequence: 3 } })
    expect(first[3]).toMatchObject({ kind: 'message', source: { sequence: 4 } })
    expect(first[2]!.id).not.toBe(first[3]!.id)
  })

  test('fails closed for malformed history containers without invoking accessors', () => {
    let getterCalls = 0
    const accessorMessage = user([{ type: 'text', text: 'hidden' }]) as Record<string, unknown>
    Object.defineProperty(accessorMessage, 'secret', {
      enumerable: true,
      get() {
        getterCalls += 1
        return 'secret'
      },
    })
    const projectionContext = {
      sessionId: 'proma-session',
      fallbackTimestamp: TIMESTAMP,
    }

    expect(projectClaudePresentationHistory(
      [accessorMessage as SDKMessage],
      projectionContext,
    )).toEqual([])
    expect(projectClaudePresentationHistory(
      new Proxy([user([{ type: 'text', text: 'hidden' }])], {}),
      projectionContext,
    )).toEqual([])
    expect(projectClaudePresentationHistory([], {
      ...projectionContext,
      unexpected: true,
    } as typeof projectionContext)).toEqual([])
    expect(getterCalls).toBe(0)
  })
})
