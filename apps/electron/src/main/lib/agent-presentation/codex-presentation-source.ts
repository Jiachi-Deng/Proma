import type { AgentRuntimeEvent } from '@proma/shared'
import type { CodexPresentationSourceSnapshot } from './presentation-rebuild-service'

export interface CodexPresentationRunSnapshot {
  readonly events: readonly AgentRuntimeEvent[]
  readonly sourceRecordBytes: readonly (Uint8Array | Buffer)[]
}

export interface CodexPresentationRunSource {
  listRunIds(sessionId: string): Promise<readonly string[]>
  readRunSource(sessionId: string, runId: string): Promise<CodexPresentationRunSnapshot>
}

interface RecoveredRun extends CodexPresentationRunSnapshot {
  readonly runId: string
  readonly firstTimestamp: number
}

const safePathSegment = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/u
const windowsReservedName = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu

/** Reads and orders every immutable Codex run snapshot for one Proma session. */
export async function readCodexPresentationSource(
  source: CodexPresentationRunSource,
  sessionId: string,
): Promise<CodexPresentationSourceSnapshot> {
  if (!source
    || typeof source.listRunIds !== 'function'
    || typeof source.readRunSource !== 'function') {
    throw new TypeError('Codex Presentation run source is invalid')
  }
  if (!isIdentifier(sessionId)) {
    throw new TypeError('Codex Presentation sessionId is invalid')
  }

  const runIds = await source.listRunIds(sessionId)
  if (!Array.isArray(runIds) || runIds.some(runId => !isIdentifier(runId))) {
    throw new Error('Codex Presentation run source returned invalid runIds')
  }
  if (new Set(runIds).size !== runIds.length) {
    throw new Error('Codex Presentation run source returned duplicate runIds')
  }

  const runs = await Promise.all(runIds.map(async (runId): Promise<RecoveredRun> => {
    const snapshot = await source.readRunSource(sessionId, runId)
    assertRunSnapshot(snapshot, sessionId, runId)
    return {
      runId,
      firstTimestamp: snapshot.events[0]!.timestamp,
      events: snapshot.events,
      sourceRecordBytes: snapshot.sourceRecordBytes,
    }
  }))
  runs.sort(compareRuns)

  return {
    events: runs.flatMap(run => run.events),
    sourceRecordBytes: runs.flatMap(run => run.sourceRecordBytes),
  }
}

function assertRunSnapshot(
  value: unknown,
  sessionId: string,
  runId: string,
): asserts value is CodexPresentationRunSnapshot {
  if (!value || typeof value !== 'object') {
    throw invalidRun(runId)
  }
  const snapshot = value as Partial<CodexPresentationRunSnapshot>
  if (!Array.isArray(snapshot.events)
    || !Array.isArray(snapshot.sourceRecordBytes)
    || snapshot.events.length === 0
    || snapshot.events.length !== snapshot.sourceRecordBytes.length) {
    throw invalidRun(runId)
  }

  const eventIds = new Set<string>()
  snapshot.events.forEach((event, index) => {
    if (!event
      || event.runtime !== 'codex-app-server'
      || event.sessionId !== sessionId
      || event.runId !== runId
      || event.sequence !== index + 1
      || !isIdentifier(event.eventId)
      || eventIds.has(event.eventId)
      || !Number.isFinite(event.timestamp)) {
      throw invalidRun(runId)
    }
    eventIds.add(event.eventId)
  })
}

function compareRuns(left: RecoveredRun, right: RecoveredRun): number {
  if (left.firstTimestamp < right.firstTimestamp) return -1
  if (left.firstTimestamp > right.firstTimestamp) return 1
  if (left.runId < right.runId) return -1
  if (left.runId > right.runId) return 1
  return 0
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && safePathSegment.test(value)
    && !value.endsWith('.')
    && !windowsReservedName.test(value)
}

function invalidRun(runId: string): Error {
  return new Error(`Codex Presentation run ${runId} is invalid`)
}
