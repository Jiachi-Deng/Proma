import { isDeepStrictEqual } from 'node:util'
import type { AgentRuntimeEvent, SDKMessage } from '@proma/shared'
import { rebuildCodexCompatMessages } from './codex-compatibility-bridge'

export interface CodexRuntimeRecoverySource {
  listRunIds(sessionId: string): Promise<readonly string[]>
  replay(sessionId: string, runId: string): Promise<readonly AgentRuntimeEvent[]>
}

export interface CodexRuntimeRecoveryResult {
  messages: SDKMessage[]
  runIds: string[]
}

interface RecoveredRun {
  runId: string
  firstTimestamp: number
  events: readonly AgentRuntimeEvent[]
}

interface SeenProjection {
  runId: string
  message: SDKMessage
}

const hasOwn = (value: object, key: PropertyKey): boolean =>
  Object.prototype.hasOwnProperty.call(value, key)

export class CodexRuntimeRecoveryService {
  private readonly source: CodexRuntimeRecoverySource

  constructor(source: CodexRuntimeRecoverySource) {
    if (
      !source
      || typeof source.listRunIds !== 'function'
      || typeof source.replay !== 'function'
    ) {
      throw new TypeError('Codex runtime recovery source is invalid')
    }
    this.source = source
  }

  async recoverSession(sessionId: string): Promise<CodexRuntimeRecoveryResult> {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
      throw new TypeError('Codex runtime recovery sessionId must be a non-empty string')
    }

    const listedRunIds = await this.source.listRunIds(sessionId)
    if (!Array.isArray(listedRunIds)) {
      throw new TypeError('Codex runtime recovery source must return an array of runIds')
    }

    const runs = await Promise.all(listedRunIds.map(
      runId => this.recoverRun(sessionId, runId),
    ))
    runs.sort(compareRecoveredRuns)

    return {
      messages: rebuildAndDedupe(runs),
      runIds: runs.map(run => run.runId),
    }
  }

  private async recoverRun(sessionId: string, runId: string): Promise<RecoveredRun> {
    if (typeof runId !== 'string' || runId.trim().length === 0) {
      throw new Error('Codex runtime recovery encountered an invalid runId')
    }

    const events = await this.source.replay(sessionId, runId)
    if (!Array.isArray(events) || events.length === 0) {
      throw new Error(`Codex runtime recovery run ${runId} has no complete events`)
    }

    for (const [index, event] of events.entries()) {
      const expectedSequence = index + 1
      if (event.sessionId !== sessionId) {
        throw new Error(
          `Codex runtime recovery run ${runId} event ${expectedSequence} has a mismatched sessionId`,
        )
      }
      if (event.runId !== runId) {
        throw new Error(
          `Codex runtime recovery run ${runId} event ${expectedSequence} has a mismatched runId`,
        )
      }
      if (event.sequence !== expectedSequence) {
        throw new Error(
          `Codex runtime recovery run ${runId} expected sequence ${expectedSequence}, received ${event.sequence}`,
        )
      }
      if (event.runtime !== 'codex-app-server') {
        throw new Error(`Codex runtime recovery run ${runId} contains a non-Codex event`)
      }
      if (!Number.isFinite(event.timestamp)) {
        throw new Error(
          `Codex runtime recovery run ${runId} event ${expectedSequence} has an invalid timestamp`,
        )
      }
    }

    return {
      runId,
      firstTimestamp: events[0]!.timestamp,
      events,
    }
  }
}

export function needsProjectionRebuild(
  existing: readonly SDKMessage[] | null | undefined,
  recovered: readonly SDKMessage[],
): boolean {
  const existingPersistent = (existing ?? []).filter(isPersistentCodexProjection)
  const recoveredPersistent = recovered.filter(isPersistentCodexProjection)

  if (existingPersistent.length !== recoveredPersistent.length) return true
  return existingPersistent.some(
    (message, index) => !isDeepStrictEqual(message, recoveredPersistent[index]),
  )
}

function compareRecoveredRuns(left: RecoveredRun, right: RecoveredRun): number {
  if (left.firstTimestamp < right.firstTimestamp) return -1
  if (left.firstTimestamp > right.firstTimestamp) return 1
  if (left.runId < right.runId) return -1
  if (left.runId > right.runId) return 1
  return 0
}

function rebuildAndDedupe(runs: readonly RecoveredRun[]): SDKMessage[] {
  const messages: SDKMessage[] = []
  const seenByUuid = new Map<string, SeenProjection>()

  for (const run of runs) {
    for (const message of rebuildCodexCompatMessages(run.events)) {
      const uuid = projectionUuid(message, run.runId)
      const seen = seenByUuid.get(uuid)
      if (!seen) {
        seenByUuid.set(uuid, { runId: run.runId, message })
        messages.push(message)
        continue
      }
      if (!isDeepStrictEqual(seen.message, message)) {
        throw new Error(
          `Codex runtime recovery projection conflict for uuid ${uuid} in runs ${seen.runId} and ${run.runId}`,
        )
      }
    }
  }

  return messages
}

function projectionUuid(message: SDKMessage, runId: string): string {
  const uuid = (message as Record<string, unknown>).uuid
  if (typeof uuid === 'string' && uuid.length > 0) return uuid
  throw new Error(`Codex runtime recovery run ${runId} produced a projection without a uuid`)
}

function isPersistentCodexProjection(message: SDKMessage): boolean {
  const record = message as Record<string, unknown>
  return hasOwn(record, '_codexProjectionVersion') && record._codexTransient !== true
}
