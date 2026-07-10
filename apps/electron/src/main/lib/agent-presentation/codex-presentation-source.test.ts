import { describe, expect, test } from 'bun:test'
import type { AgentRuntimeEvent } from '@proma/shared'
import {
  readCodexPresentationSource,
  type CodexPresentationRunSnapshot,
  type CodexPresentationRunSource,
} from './codex-presentation-source'

function event(
  runId: string,
  sequence: number,
  timestamp: number,
  eventId = `${runId}-${sequence}`,
): AgentRuntimeEvent {
  return {
    schemaVersion: 1,
    eventId,
    runId,
    sequence,
    runtime: 'codex-app-server',
    sessionId: 'session-1',
    type: sequence === 1 ? 'run.started' : 'run.completed',
    timestamp,
    payload: {},
  }
}

function snapshot(events: AgentRuntimeEvent[]): CodexPresentationRunSnapshot {
  return {
    events,
    sourceRecordBytes: events.map(item => Buffer.from(JSON.stringify(item))),
  }
}

function source(
  runIds: string[],
  snapshots: Readonly<Record<string, CodexPresentationRunSnapshot>>,
): CodexPresentationRunSource {
  return {
    async listRunIds() {
      return runIds
    },
    async readRunSource(_sessionId, runId) {
      return snapshots[runId]!
    },
  }
}

describe('readCodexPresentationSource', () => {
  test('orders runs by first timestamp then runId and keeps byte alignment', async () => {
    const runA = snapshot([event('run-a', 1, 200), event('run-a', 2, 201)])
    const runB = snapshot([event('run-b', 1, 100)])
    const runC = snapshot([event('run-c', 1, 200)])

    const result = await readCodexPresentationSource(source(
      ['run-c', 'run-a', 'run-b'],
      { 'run-a': runA, 'run-b': runB, 'run-c': runC },
    ), 'session-1')

    expect(result.events.map(item => item.runId)).toEqual([
      'run-b',
      'run-a',
      'run-a',
      'run-c',
    ])
    expect(result.sourceRecordBytes.map(bytes => JSON.parse(Buffer.from(bytes).toString()).runId))
      .toEqual(['run-b', 'run-a', 'run-a', 'run-c'])
  })

  test('returns an empty snapshot for a session without runs', async () => {
    expect(await readCodexPresentationSource(source([], {}), 'session-1')).toEqual({
      events: [],
      sourceRecordBytes: [],
    })
  })

  test('rejects duplicate or malformed run inventories', async () => {
    await expect(readCodexPresentationSource(source(['run-a', 'run-a'], {}), 'session-1'))
      .rejects.toThrow('duplicate runIds')
    await expect(readCodexPresentationSource(source([''], {}), 'session-1'))
      .rejects.toThrow('invalid runIds')
  })

  test('rejects empty and byte-count-mismatched run snapshots', async () => {
    await expect(readCodexPresentationSource(source(['run-a'], {
      'run-a': { events: [], sourceRecordBytes: [] },
    }), 'session-1')).rejects.toThrow('run run-a is invalid')

    await expect(readCodexPresentationSource(source(['run-a'], {
      'run-a': { events: [event('run-a', 1, 1)], sourceRecordBytes: [] },
    }), 'session-1')).rejects.toThrow('run run-a is invalid')
  })

  test('rejects mismatched session, run, sequence, runtime, and duplicate IDs', async () => {
    const cases: AgentRuntimeEvent[][] = [
      [{ ...event('run-a', 1, 1), sessionId: 'other-session' }],
      [{ ...event('run-a', 1, 1), runId: 'run-b' }],
      [{ ...event('run-a', 1, 1), sequence: 2 }],
      [{ ...event('run-a', 1, 1), runtime: 'claude-sdk' }],
      [event('run-a', 1, 1, 'same'), event('run-a', 2, 2, 'same')],
    ]

    for (const events of cases) {
      await expect(readCodexPresentationSource(source(['run-a'], {
        'run-a': snapshot(events),
      }), 'session-1')).rejects.toThrow('run run-a is invalid')
    }
  })

  test('rejects invalid source ports and session IDs before access', async () => {
    await expect(readCodexPresentationSource({} as never, 'session-1'))
      .rejects.toThrow('run source is invalid')
    await expect(readCodexPresentationSource(source([], {}), ' ../session '))
      .rejects.toThrow('sessionId is invalid')
  })
})
