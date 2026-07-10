import type {
  AgentPresentationSidecarSnapshot,
} from './presentation-sidecar-store'
import type {
  PresentationRebuildInput,
  PresentationRebuildResult,
} from './presentation-rebuild-coordinator'
import type {
  AgentRuntimeEvent,
  AgentRuntimeKind,
  SDKMessage,
} from '@proma/shared'

const safeSessionId = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/u
const windowsReservedName = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu

export interface ClaudePresentationSourceSnapshot {
  readonly messages: readonly SDKMessage[]
  readonly sourceRecordBytes: readonly (Uint8Array | Buffer)[]
}

export interface CodexPresentationSourceSnapshot {
  readonly events: readonly AgentRuntimeEvent[]
  readonly sourceRecordBytes: readonly (Uint8Array | Buffer)[]
}

export interface AgentPresentationSourceReader {
  readClaude(sessionId: string): Promise<ClaudePresentationSourceSnapshot>
  readCodex(sessionId: string): Promise<CodexPresentationSourceSnapshot>
}

export interface PresentationRebuildCoordinatorPort {
  rebuild(input: PresentationRebuildInput): Promise<PresentationRebuildResult>
}

export interface AgentPresentationRebuildServiceOptions {
  readonly coordinator: PresentationRebuildCoordinatorPort
  readonly sourceReader: AgentPresentationSourceReader
  readonly isSessionActive: (sessionId: string) => boolean
}

export interface AgentPresentationRebuildRequest {
  readonly sessionId: string
  readonly runtime: AgentRuntimeKind
  readonly fallbackTimestamp: number
}

export type AgentPresentationRebuildOutcome =
  | {
      readonly status: 'skipped-active'
    }
  | {
      readonly status: 'rebuilt' | 'reused'
      readonly snapshot: AgentPresentationSidecarSnapshot
    }

/** Runs the derived-cache migration without taking ownership of either fact source. */
export class AgentPresentationRebuildService {
  private readonly coordinator: PresentationRebuildCoordinatorPort
  private readonly sourceReader: AgentPresentationSourceReader
  private readonly isSessionActive: (sessionId: string) => boolean

  constructor(options: AgentPresentationRebuildServiceOptions) {
    if (!options
      || typeof options !== 'object'
      || typeof options.coordinator?.rebuild !== 'function'
      || typeof options.sourceReader?.readClaude !== 'function'
      || typeof options.sourceReader?.readCodex !== 'function'
      || typeof options.isSessionActive !== 'function') {
      throw new TypeError('Agent Presentation rebuild service options are invalid')
    }
    this.coordinator = options.coordinator
    this.sourceReader = options.sourceReader
    this.isSessionActive = options.isSessionActive
  }

  async rebuildSession(
    request: AgentPresentationRebuildRequest,
  ): Promise<AgentPresentationRebuildOutcome> {
    assertRequest(request)
    if (this.isSessionActive(request.sessionId)) {
      return { status: 'skipped-active' }
    }

    const rebuildInput = await this.readSource(request)
    if (this.isSessionActive(request.sessionId)) {
      return { status: 'skipped-active' }
    }

    const result = await this.coordinator.rebuild(rebuildInput)
    return {
      status: result.reused ? 'reused' : 'rebuilt',
      snapshot: result.snapshot,
    }
  }

  private async readSource(
    request: AgentPresentationRebuildRequest,
  ): Promise<PresentationRebuildInput> {
    if (request.runtime === 'claude-sdk') {
      const source = await this.sourceReader.readClaude(request.sessionId)
      return {
        sourceKind: 'claude-sdk-message',
        sessionId: request.sessionId,
        fallbackTimestamp: request.fallbackTimestamp,
        sourceRecords: source.messages,
        sourceRecordBytes: source.sourceRecordBytes,
      }
    }

    const source = await this.sourceReader.readCodex(request.sessionId)
    return {
      sourceKind: 'codex-runtime-event',
      sessionId: request.sessionId,
      sourceRecords: source.events,
      sourceRecordBytes: source.sourceRecordBytes,
    }
  }
}

function assertRequest(value: unknown): asserts value is AgentPresentationRebuildRequest {
  if (!value || typeof value !== 'object') {
    throw new TypeError('Agent Presentation rebuild request is invalid')
  }
  const request = value as Partial<AgentPresentationRebuildRequest>
  if (typeof request.sessionId !== 'string'
    || !safeSessionId.test(request.sessionId)
    || request.sessionId.endsWith('.')
    || windowsReservedName.test(request.sessionId)
    || (request.runtime !== 'claude-sdk' && request.runtime !== 'codex-app-server')
    || typeof request.fallbackTimestamp !== 'number'
    || !Number.isSafeInteger(request.fallbackTimestamp)
    || request.fallbackTimestamp < 0) {
    throw new TypeError('Agent Presentation rebuild request is invalid')
  }
}
