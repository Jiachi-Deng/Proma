import { describe, expect, test } from 'bun:test'
import type {
  AgentPresentationItem,
  AgentRuntimeEvent,
  SDKMessage,
} from '@proma/shared'
import type {
  PresentationRebuildInput,
  PresentationRebuildResult,
} from './presentation-rebuild-coordinator'
import {
  AgentPresentationRebuildService,
  type AgentPresentationSourceReader,
  type PresentationRebuildCoordinatorPort,
} from './presentation-rebuild-service'

const TIMESTAMP = 1_700_000_000_000
const emptySnapshot = {
  header: {
    schemaVersion: 1 as const,
    sourceKind: 'claude-sdk-message' as const,
    sourceFingerprint: 'a'.repeat(64),
    sourceRecordCount: 0,
    projectionVersion: 1 as const,
  },
  items: [] as AgentPresentationItem[],
}

function claudeMessage(): SDKMessage {
  return {
    type: 'assistant',
    message: { content: [{ type: 'text', text: 'hello' }] },
    parent_tool_use_id: null,
    session_id: 'provider-session',
    uuid: 'message-1',
  } as unknown as SDKMessage
}

function codexEvent(): AgentRuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: 'event-1',
    runId: 'run-1',
    sequence: 1,
    runtime: 'codex-app-server',
    sessionId: 'session-1',
    type: 'run.started',
    timestamp: TIMESTAMP,
    payload: {},
  }
}

function createHarness(options: {
  active?: boolean[]
  rebuildResult?: PresentationRebuildResult
  rebuildError?: Error
} = {}) {
  const inputs: PresentationRebuildInput[] = []
  let claudeReads = 0
  let codexReads = 0
  let activeReads = 0
  const active = options.active ?? [false, false]
  const message = claudeMessage()
  const event = codexEvent()
  const sourceReader: AgentPresentationSourceReader = {
    async readClaude() {
      claudeReads += 1
      return {
        messages: [message],
        sourceRecordBytes: [Buffer.from('{"claude":true}')],
      }
    },
    async readCodex() {
      codexReads += 1
      return {
        events: [event],
        sourceRecordBytes: [Buffer.from('{"codex":true}')],
      }
    },
  }
  const coordinator: PresentationRebuildCoordinatorPort = {
    async rebuild(input) {
      inputs.push(input)
      if (options.rebuildError) throw options.rebuildError
      return options.rebuildResult ?? {
        reused: false,
        snapshot: emptySnapshot,
      }
    },
  }
  const service = new AgentPresentationRebuildService({
    sourceReader,
    coordinator,
    isSessionActive: () => active[Math.min(activeReads++, active.length - 1)] ?? false,
  })
  return {
    service,
    inputs,
    reads: () => ({ claudeReads, codexReads, activeReads }),
  }
}

describe('AgentPresentationRebuildService', () => {
  test('maps Claude source records into the coordinator and returns rebuilt', async () => {
    const harness = createHarness()

    const outcome = await harness.service.rebuildSession({
      sessionId: 'session-1',
      runtime: 'claude-sdk',
      fallbackTimestamp: TIMESTAMP,
    })

    expect(outcome).toEqual({ status: 'rebuilt', snapshot: emptySnapshot })
    expect(harness.inputs).toMatchObject([{
      sourceKind: 'claude-sdk-message',
      sessionId: 'session-1',
      fallbackTimestamp: TIMESTAMP,
    }])
    expect(harness.reads()).toEqual({ claudeReads: 1, codexReads: 0, activeReads: 2 })
  })

  test('maps Codex source records and preserves a reused result', async () => {
    const harness = createHarness({
      rebuildResult: { reused: true, snapshot: emptySnapshot },
    })

    const outcome = await harness.service.rebuildSession({
      sessionId: 'session-1',
      runtime: 'codex-app-server',
      fallbackTimestamp: TIMESTAMP,
    })

    expect(outcome.status).toBe('reused')
    expect(harness.inputs).toMatchObject([{
      sourceKind: 'codex-runtime-event',
      sessionId: 'session-1',
    }])
    expect(harness.reads()).toEqual({ claudeReads: 0, codexReads: 1, activeReads: 2 })
  })

  test('does not read or write while the session is already active', async () => {
    const harness = createHarness({ active: [true] })

    expect(await harness.service.rebuildSession({
      sessionId: 'session-1',
      runtime: 'claude-sdk',
      fallbackTimestamp: TIMESTAMP,
    })).toEqual({ status: 'skipped-active' })
    expect(harness.inputs).toEqual([])
    expect(harness.reads()).toEqual({ claudeReads: 0, codexReads: 0, activeReads: 1 })
  })

  test('abandons a source snapshot if a turn starts during the read', async () => {
    const harness = createHarness({ active: [false, true] })

    expect(await harness.service.rebuildSession({
      sessionId: 'session-1',
      runtime: 'codex-app-server',
      fallbackTimestamp: TIMESTAMP,
    })).toEqual({ status: 'skipped-active' })
    expect(harness.inputs).toEqual([])
    expect(harness.reads()).toEqual({ claudeReads: 0, codexReads: 1, activeReads: 2 })
  })

  test('propagates a derived-cache failure for the integration boundary to contain', async () => {
    const expected = new Error('sidecar unavailable')
    const harness = createHarness({ rebuildError: expected })

    await expect(harness.service.rebuildSession({
      sessionId: 'session-1',
      runtime: 'claude-sdk',
      fallbackTimestamp: TIMESTAMP,
    })).rejects.toBe(expected)
  })

  test('rejects malformed requests before source or activity access', async () => {
    const harness = createHarness()

    await expect(harness.service.rebuildSession({
      sessionId: '',
      runtime: 'claude-sdk',
      fallbackTimestamp: TIMESTAMP,
    })).rejects.toThrow('Agent Presentation rebuild request is invalid')
    await expect(harness.service.rebuildSession({
      sessionId: 'session-1',
      runtime: 'unknown-runtime',
      fallbackTimestamp: TIMESTAMP,
    } as never)).rejects.toThrow('Agent Presentation rebuild request is invalid')
    await expect(harness.service.rebuildSession({
      sessionId: '../escaped-session',
      runtime: 'claude-sdk',
      fallbackTimestamp: TIMESTAMP,
    })).rejects.toThrow('Agent Presentation rebuild request is invalid')
    expect(harness.inputs).toEqual([])
    expect(harness.reads()).toEqual({ claudeReads: 0, codexReads: 0, activeReads: 0 })
  })
})
