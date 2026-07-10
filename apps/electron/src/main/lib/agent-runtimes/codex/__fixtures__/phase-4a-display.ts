import type { AgentRuntimeEvent } from '@proma/shared'

const THREAD_ID = 'thread-display'
const TURN_ID = 'turn-display'

function event(
  sequence: number,
  type: string,
  method: string,
  params: unknown,
  itemId?: string,
): AgentRuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: `display-event-${sequence}`,
    runId: 'run-display',
    sequence,
    runtime: 'codex-app-server',
    sessionId: 'proma-display',
    providerSessionId: THREAD_ID,
    turnId: TURN_ID,
    ...(itemId ? { itemId } : {}),
    type,
    timestamp: 1_700_000_100_000 + sequence,
    payload: { method, params },
  }
}

const initialChanges = [{
  path: 'src/display.ts',
  kind: { type: 'update', move_path: null },
  diff: '@@ -1 +1 @@\n-before\n+started',
}]

const completedChanges = [{
  path: 'src/display.ts',
  kind: { type: 'update', move_path: null },
  diff: '@@ -1 +1 @@\n-before\n+completed',
}]

export const PHASE_4A_DISPLAY_EVENTS: readonly AgentRuntimeEvent[] = [
  event(1, 'item.started', 'item/started', {
    threadId: THREAD_ID,
    turnId: TURN_ID,
    item: {
      type: 'commandExecution', id: 'command-display', command: 'bun test', cwd: '/workspace',
      status: 'inProgress',
    },
    startedAtMs: 1_700_000_100_001,
  }, 'command-display'),
  event(2, 'command.output.delta', 'item/commandExecution/outputDelta', {
    threadId: THREAD_ID, turnId: TURN_ID, itemId: 'command-display', delta: 'partial',
  }, 'command-display'),
  event(3, 'item.completed', 'item/completed', {
    threadId: THREAD_ID,
    turnId: TURN_ID,
    item: {
      type: 'commandExecution', id: 'command-display', status: 'completed',
      aggregatedOutput: 'all tests passed', exitCode: 0,
    },
    completedAtMs: 1_700_000_100_003,
  }, 'command-display'),
  event(4, 'item.started', 'item/started', {
    threadId: THREAD_ID,
    turnId: TURN_ID,
    item: { type: 'webSearch', id: 'web-display', query: 'Codex protocol', action: null },
    startedAtMs: 1_700_000_100_004,
  }, 'web-display'),
  event(5, 'item.completed', 'item/completed', {
    threadId: THREAD_ID,
    turnId: TURN_ID,
    item: {
      type: 'webSearch',
      id: 'web-display',
      query: 'Codex protocol',
      action: { type: 'search', query: 'Codex protocol', queries: null },
    },
    completedAtMs: 1_700_000_100_005,
  }, 'web-display'),
  event(6, 'item.started', 'item/started', {
    threadId: THREAD_ID,
    turnId: TURN_ID,
    item: { type: 'fileChange', id: 'file-display', changes: initialChanges, status: 'inProgress' },
    startedAtMs: 1_700_000_100_006,
  }, 'file-display'),
  event(7, 'file_change.patch.updated', 'item/fileChange/patchUpdated', {
    threadId: THREAD_ID, turnId: TURN_ID, itemId: 'file-display', changes: completedChanges,
  }, 'file-display'),
  event(8, 'turn.diff.updated', 'turn/diff/updated', {
    threadId: THREAD_ID, turnId: TURN_ID, diff: completedChanges[0]!.diff,
  }),
  event(9, 'item.completed', 'item/completed', {
    threadId: THREAD_ID,
    turnId: TURN_ID,
    item: { type: 'fileChange', id: 'file-display', changes: completedChanges, status: 'completed' },
    completedAtMs: 1_700_000_100_009,
  }, 'file-display'),
  event(10, 'item.started', 'item/started', {
    threadId: THREAD_ID,
    turnId: TURN_ID,
    item: {
      type: 'mcpToolCall', id: 'mcp-display', server: 'github', tool: 'get_issue',
      status: 'inProgress', arguments: { issue: 42 },
    },
    startedAtMs: 1_700_000_100_010,
  }, 'mcp-display'),
  event(11, 'tool.progress', 'item/mcpToolCall/progress', {
    threadId: THREAD_ID, turnId: TURN_ID, itemId: 'mcp-display', message: 'Reading issue',
  }, 'mcp-display'),
  event(12, 'item.completed', 'item/completed', {
    threadId: THREAD_ID,
    turnId: TURN_ID,
    item: {
      type: 'mcpToolCall', id: 'mcp-display', server: 'github', tool: 'get_issue',
      status: 'completed', result: { content: [{ type: 'text', text: 'Issue 42' }] }, error: null,
    },
    completedAtMs: 1_700_000_100_012,
  }, 'mcp-display'),
  event(13, 'provider.unknown', 'future/notification', { future: true }),
  event(14, 'command.output.delta', 'item/commandExecution/outputDelta', {
    threadId: THREAD_ID, turnId: TURN_ID, itemId: 'orphan-command', delta: 'ignored',
  }, 'orphan-command'),
  event(15, 'usage.updated', 'thread/tokenUsage/updated', {
    threadId: THREAD_ID,
    turnId: TURN_ID,
    tokenUsage: {
      total: {
        totalTokens: 150, inputTokens: 100, cachedInputTokens: 20,
        outputTokens: 50, reasoningOutputTokens: 10,
      },
      last: {
        totalTokens: 60, inputTokens: 40, cachedInputTokens: 10,
        outputTokens: 20, reasoningOutputTokens: 5,
      },
      modelContextWindow: 258_400,
    },
  }),
  event(16, 'turn.completed', 'turn/completed', {
    threadId: THREAD_ID,
    turn: {
      id: TURN_ID,
      status: 'completed',
      items: [],
      itemsView: 'full',
      error: null,
      startedAt: 1,
      completedAt: 2,
      durationMs: 1_000,
    },
  }),
]
