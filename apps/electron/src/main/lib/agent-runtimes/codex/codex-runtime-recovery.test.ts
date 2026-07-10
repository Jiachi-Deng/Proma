import { describe, expect, test } from 'bun:test'
import type { AgentRuntimeEvent, SDKMessage } from '@proma/shared'
import {
  CodexRuntimeRecoveryService,
  needsProjectionRebuild,
  type CodexRuntimeRecoverySource,
} from './codex-runtime-recovery'
import { CODEX_COMPAT_PROJECTION_VERSION } from './codex-compat-projector'

const SESSION_ID = 'session-1'

function userEvent(
  runId: string,
  text: string,
  timestamp: number,
  sequence = 1,
  overrides: Partial<AgentRuntimeEvent> = {},
): AgentRuntimeEvent {
  const threadId = `thread-${runId}`
  return {
    schemaVersion: 1,
    eventId: `${runId}-event-${sequence}`,
    runId,
    sequence,
    runtime: 'codex-app-server',
    sessionId: SESSION_ID,
    providerSessionId: threadId,
    type: 'user.message',
    timestamp,
    payload: {
      method: 'proma/userMessage',
      params: { threadId, text },
    },
    ...overrides,
  }
}

function ignoredEvent(runId: string, timestamp: number, sequence = 1): AgentRuntimeEvent {
  return {
    ...userEvent(runId, 'ignored', timestamp, sequence),
    type: 'provider.unknown',
    payload: { method: 'future/notification', params: {} },
  }
}

function recoverySource(
  runIds: readonly string[],
  eventsByRun: Readonly<Record<string, readonly AgentRuntimeEvent[]>>,
): CodexRuntimeRecoverySource {
  return {
    async listRunIds() {
      return runIds
    },
    async replay(_sessionId, runId) {
      return eventsByRun[runId] ?? []
    },
  }
}

function messageText(message: SDKMessage): string | undefined {
  const body = (message as Record<string, unknown>).message as
    | { content?: Array<{ text?: string }> }
    | undefined
  return body?.content?.[0]?.text
}

function cachedProjection(
  uuid: string,
  text: string,
  overrides: Record<string, unknown> = {},
): SDKMessage {
  return {
    type: 'assistant',
    message: { content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
    session_id: 'thread-1',
    uuid,
    _codexProjectionVersion: CODEX_COMPAT_PROJECTION_VERSION,
    ...overrides,
  } as SDKMessage
}

describe('CodexRuntimeRecoveryService', () => {
  test('sorts unordered runs by first event timestamp and then runId', async () => {
    const source = recoverySource(['run-b', 'run-z', 'run-a'], {
      'run-a': [userEvent('run-a', 'A', 200)],
      'run-b': [userEvent('run-b', 'B', 200)],
      'run-z': [
        ignoredEvent('run-z', 100),
        userEvent('run-z', 'Z', 900, 2),
      ],
    })

    const recovered = await new CodexRuntimeRecoveryService(source).recoverSession(SESSION_ID)

    expect(recovered.runIds).toEqual(['run-z', 'run-a', 'run-b'])
    expect(recovered.messages.map(messageText)).toEqual(['Z', 'A', 'B'])
    expect(recovered.messages.every(message => (
      (message as Record<string, unknown>)._codexProjectionVersion
        === CODEX_COMPAT_PROJECTION_VERSION
      && (message as Record<string, unknown>)._codexTransient !== true
    ))).toBe(true)
  })

  test('returns an empty deterministic recovery without replaying an empty session', async () => {
    let replayCalls = 0
    const source: CodexRuntimeRecoverySource = {
      async listRunIds() {
        return []
      },
      async replay() {
        replayCalls += 1
        return []
      },
    }

    expect(await new CodexRuntimeRecoveryService(source).recoverSession(SESSION_ID)).toEqual({
      messages: [],
      runIds: [],
    })
    expect(replayCalls).toBe(0)
  })

  test('deduplicates identical projections with the same stable uuid', async () => {
    const source = recoverySource(['run-1', 'run-1'], {
      'run-1': [userEvent('run-1', 'same', 100)],
    })

    const recovered = await new CodexRuntimeRecoveryService(source).recoverSession(SESSION_ID)

    expect(recovered.runIds).toEqual(['run-1', 'run-1'])
    expect(recovered.messages).toHaveLength(1)
    expect(messageText(recovered.messages[0]!)).toBe('same')
  })

  test('fails closed when the same stable uuid has conflicting content', async () => {
    let replayCount = 0
    const source: CodexRuntimeRecoverySource = {
      async listRunIds() {
        return ['run-1', 'run-1']
      },
      async replay() {
        replayCount += 1
        return [userEvent('run-1', replayCount === 1 ? 'first' : 'conflict', 100)]
      },
    }

    await expect(new CodexRuntimeRecoveryService(source).recoverSession(SESSION_ID))
      .rejects.toThrow('projection conflict')
  })

  test.each([
    {
      label: 'empty replay',
      events: [],
      error: 'has no complete events',
    },
    {
      label: 'truncated prefix',
      events: [userEvent('run-1', 'late', 100, 2)],
      error: 'expected sequence 1, received 2',
    },
    {
      label: 'sequence gap',
      events: [
        ignoredEvent('run-1', 100),
        userEvent('run-1', 'gap', 200, 3),
      ],
      error: 'expected sequence 2, received 3',
    },
  ])('fails closed for $label', async ({ events, error }) => {
    const source = recoverySource(['run-1'], { 'run-1': events })

    await expect(new CodexRuntimeRecoveryService(source).recoverSession(SESSION_ID))
      .rejects.toThrow(error)
  })

  test.each([
    {
      label: 'sessionId mismatch',
      event: userEvent('run-1', 'wrong session', 100, 1, { sessionId: 'session-2' }),
      error: 'mismatched sessionId',
    },
    {
      label: 'runId mismatch',
      event: userEvent('run-1', 'wrong run', 100, 1, { runId: 'run-2' }),
      error: 'mismatched runId',
    },
  ])('rejects an event with $label', async ({ event, error }) => {
    const source = recoverySource(['run-1'], { 'run-1': [event] })

    await expect(new CodexRuntimeRecoveryService(source).recoverSession(SESSION_ID))
      .rejects.toThrow(error)
  })

  test('is byte-deterministic when run enumeration order changes', async () => {
    let listCalls = 0
    const source: CodexRuntimeRecoverySource = {
      async listRunIds() {
        listCalls += 1
        return listCalls === 1 ? ['run-b', 'run-a'] : ['run-a', 'run-b']
      },
      async replay(_sessionId, runId) {
        return [userEvent(runId, runId, 100)]
      },
    }
    const service = new CodexRuntimeRecoveryService(source)

    const first = await service.recoverSession(SESSION_ID)
    const second = await service.recoverSession(SESSION_ID)

    expect(JSON.stringify(second)).toBe(JSON.stringify(first))
    expect(first.runIds).toEqual(['run-a', 'run-b'])
  })
})

describe('needsProjectionRebuild', () => {
  const first = cachedProjection('uuid-1', 'first')
  const second = cachedProjection('uuid-2', 'second')

  test('accepts an identical ordered persistent projection cache', () => {
    expect(needsProjectionRebuild([first, second], [first, second])).toBe(false)
  })

  test('detects missing, extra, reordered, and content-drifted projections', () => {
    const drifted = cachedProjection('uuid-1', 'changed')

    expect(needsProjectionRebuild(undefined, [first])).toBe(true)
    expect(needsProjectionRebuild([first], [first, second])).toBe(true)
    expect(needsProjectionRebuild([first, second, first], [first, second])).toBe(true)
    expect(needsProjectionRebuild([second, first], [first, second])).toBe(true)
    expect(needsProjectionRebuild([drifted, second], [first, second])).toBe(true)
  })

  test('rebuilds a legacy projection version even when its content is otherwise identical', () => {
    const legacy = {
      ...first,
      _codexProjectionVersion: CODEX_COMPAT_PROJECTION_VERSION - 1,
    } as SDKMessage

    expect(needsProjectionRebuild([legacy], [first])).toBe(true)
  })

  test('ignores unversioned messages and never counts transient projections as cache', () => {
    const unversioned = { ...first } as Record<string, unknown>
    delete unversioned._codexProjectionVersion
    const transient = { ...first, _codexTransient: true } as SDKMessage

    expect(needsProjectionRebuild(
      [unversioned as SDKMessage, transient, first],
      [first],
    )).toBe(false)
    expect(needsProjectionRebuild([transient], [])).toBe(false)
    expect(needsProjectionRebuild([unversioned as SDKMessage], [first])).toBe(true)
  })
})
