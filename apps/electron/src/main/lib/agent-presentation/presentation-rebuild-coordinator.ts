import {
  AGENT_PRESENTATION_PROJECTION_VERSION,
  AGENT_PRESENTATION_SCHEMA_VERSION,
  type AgentPresentationItem,
  type AgentRuntimeEvent,
  type SDKMessage,
} from '@proma/shared'
import { isDeepStrictEqual, types as nodeUtilTypes } from 'node:util'
import {
  projectClaudePresentationHistory,
} from './claude-presentation-projector'
import { CodexPresentationProjector } from './codex-presentation-projector'
import {
  createPresentationSourceFingerprint,
  type PresentationSourceKind,
} from './presentation-source-fingerprint'
import {
  PresentationSidecarStoreError,
  type AgentPresentationSidecarHeader,
  type AgentPresentationSidecarSnapshot,
} from './presentation-sidecar-store'

export interface ClaudePresentationRebuildInput {
  readonly sourceKind: 'claude-sdk-message'
  readonly sessionId: string
  readonly fallbackTimestamp: number
  readonly sourceRecords: readonly SDKMessage[]
  readonly sourceRecordBytes: readonly (Uint8Array | Buffer)[]
}

export interface CodexPresentationRebuildInput {
  readonly sourceKind: 'codex-runtime-event'
  readonly sessionId: string
  readonly sourceRecords: readonly AgentRuntimeEvent[]
  readonly sourceRecordBytes: readonly (Uint8Array | Buffer)[]
}

export type PresentationRebuildInput =
  | ClaudePresentationRebuildInput
  | CodexPresentationRebuildInput

export interface PresentationRebuildResult {
  readonly snapshot: AgentPresentationSidecarSnapshot
  readonly reused: boolean
}

export interface PresentationSidecarStorePort {
  read(sessionId: string): Promise<AgentPresentationSidecarSnapshot | null>
  replace(
    sessionId: string,
    header: AgentPresentationSidecarHeader,
    items: readonly AgentPresentationItem[],
  ): Promise<void>
}

interface ParsedRebuildInput {
  readonly sourceKind: PresentationSourceKind
  readonly sessionId: string
  readonly fallbackTimestamp?: number
  readonly sourceRecords: readonly unknown[]
  readonly sourceRecordBytes: readonly (Uint8Array | Buffer)[]
}

type DataRecord = ReadonlyMap<string, unknown>

const presentationRebuildTails = new Map<string, Promise<void>>()

/** Deterministically rebuilds or reuses a derived Presentation sidecar. */
export class PresentationRebuildCoordinator {
  private readonly store: PresentationSidecarStorePort

  constructor(store: PresentationSidecarStorePort) {
    if (!store
      || nodeUtilTypes.isProxy(store)
      || typeof store.read !== 'function'
      || typeof store.replace !== 'function') {
      throw new TypeError('Presentation rebuild store is invalid')
    }
    this.store = store
  }

  async rebuild(input: PresentationRebuildInput): Promise<PresentationRebuildResult> {
    const parsed = parseInput(input)
    const fingerprint = createPresentationSourceFingerprint(
      parsed.sourceKind,
      parsed.sourceRecordBytes,
    )
    if (fingerprint.sourceRecordCount !== parsed.sourceRecords.length) {
      throw new TypeError('Presentation source records and bytes must have the same length')
    }

    const expected: AgentPresentationSidecarSnapshot = {
      header: {
        schemaVersion: AGENT_PRESENTATION_SCHEMA_VERSION,
        sourceKind: parsed.sourceKind,
        sourceFingerprint: fingerprint.sourceFingerprint,
        sourceRecordCount: fingerprint.sourceRecordCount,
        projectionVersion: AGENT_PRESENTATION_PROJECTION_VERSION,
      },
      items: projectPersistentItems(parsed),
    }

    return enqueuePresentationRebuild(parsed.sessionId, async () => {
      const existing = await this.readRebuildable(parsed.sessionId)
      if (existing && isDeepStrictEqual(existing, expected)) {
        return { snapshot: existing, reused: true }
      }

      await this.store.replace(parsed.sessionId, expected.header, expected.items)
      const persisted = await this.store.read(parsed.sessionId)
      if (!persisted || !isDeepStrictEqual(persisted, expected)) {
        throw new Error('Presentation sidecar verification failed after replacement')
      }
      return { snapshot: persisted, reused: false }
    })
  }

  private async readRebuildable(
    sessionId: string,
  ): Promise<AgentPresentationSidecarSnapshot | null> {
    try {
      return await this.store.read(sessionId)
    } catch (error) {
      if (isDerivedCorruption(error)) return null
      throw error
    }
  }
}

async function enqueuePresentationRebuild<T>(
  sessionId: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = presentationRebuildTails.get(sessionId) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>(resolve => {
    release = resolve
  })
  const tail = previous.catch(() => undefined).then(() => current)
  presentationRebuildTails.set(sessionId, tail)

  await previous.catch(() => undefined)
  try {
    return await operation()
  } finally {
    release()
    if (presentationRebuildTails.get(sessionId) === tail) {
      presentationRebuildTails.delete(sessionId)
    }
  }
}

function parseInput(value: unknown): ParsedRebuildInput {
  const input = snapshotRecord(value)
  const sourceKind = input?.get('sourceKind')
  const required = sourceKind === 'claude-sdk-message'
    ? ['sourceKind', 'sessionId', 'fallbackTimestamp', 'sourceRecords', 'sourceRecordBytes']
    : ['sourceKind', 'sessionId', 'sourceRecords', 'sourceRecordBytes']
  if (!input
    || (sourceKind !== 'claude-sdk-message' && sourceKind !== 'codex-runtime-event')
    || !hasExactKeys(input, required)
    || !isIdentifier(input.get('sessionId'))) {
    throw new TypeError('Presentation rebuild input is invalid')
  }

  const sourceRecords = snapshotArray(input.get('sourceRecords'))
  const sourceRecordBytes = snapshotArray(input.get('sourceRecordBytes'))
  if (!sourceRecords || !sourceRecordBytes) {
    throw new TypeError('Presentation rebuild source arrays are invalid')
  }
  if (sourceKind === 'claude-sdk-message'
    && !isNonNegativeSafeInteger(input.get('fallbackTimestamp'))) {
    throw new TypeError('Claude Presentation fallback timestamp is invalid')
  }

  return {
    sourceKind,
    sessionId: input.get('sessionId') as string,
    ...(sourceKind === 'claude-sdk-message'
      ? { fallbackTimestamp: input.get('fallbackTimestamp') as number }
      : {}),
    sourceRecords,
    sourceRecordBytes: sourceRecordBytes as readonly (Uint8Array | Buffer)[],
  }
}

function projectPersistentItems(input: ParsedRebuildInput): AgentPresentationItem[] {
  const projected = input.sourceKind === 'claude-sdk-message'
    ? projectClaudePresentationHistory(
        input.sourceRecords as readonly SDKMessage[],
        {
          sessionId: input.sessionId,
          fallbackTimestamp: input.fallbackTimestamp!,
        },
      )
    : projectCodexHistory(input.sourceRecords as readonly AgentRuntimeEvent[])
  return projected.filter(item => item.durability === 'persistent')
}

function projectCodexHistory(
  events: readonly AgentRuntimeEvent[],
): AgentPresentationItem[] {
  const projector = new CodexPresentationProjector()
  return events.flatMap(event => projector.project(event))
}

function isDerivedCorruption(error: unknown): boolean {
  return error instanceof PresentationSidecarStoreError
    && (error.code === 'corrupt_snapshot'
      || error.code === 'line_too_large'
      || error.code === 'snapshot_too_large')
}

function snapshotRecord(value: unknown): DataRecord | null {
  if (typeof value !== 'object'
    || value === null
    || Array.isArray(value)
    || nodeUtilTypes.isProxy(value)) return null
  try {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    const descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<
      PropertyKey,
      PropertyDescriptor | undefined
    >
    const keys = Reflect.ownKeys(descriptors)
    if (keys.some(key => typeof key !== 'string')) return null
    const result = new Map<string, unknown>()
    for (const key of keys) {
      if (typeof key !== 'string') return null
      const descriptor = descriptors[key]
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null
      result.set(key, descriptor.value)
    }
    return result
  } catch {
    return null
  }
}

function snapshotArray(value: unknown): readonly unknown[] | null {
  if (!Array.isArray(value) || nodeUtilTypes.isProxy(value)) return null
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype) return null
    const descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<
      PropertyKey,
      PropertyDescriptor | undefined
    >
    const keys = Reflect.ownKeys(descriptors)
    const lengthDescriptor = descriptors.length
    const length = lengthDescriptor && 'value' in lengthDescriptor
      ? lengthDescriptor.value
      : undefined
    if (typeof length !== 'number'
      || !Number.isSafeInteger(length)
      || length < 0
      || length > 100_000
      || keys.length !== length + 1) return null
    const result: unknown[] = []
    for (let index = 0; index < length; index += 1) {
      const descriptor = descriptors[String(index)]
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return null
      result.push(descriptor.value)
    }
    return keys.every(key => key === 'length'
      || (typeof key === 'string'
        && /^\d+$/u.test(key)
        && Number(key) < length
        && String(Number(key)) === key))
      ? result
      : null
  } catch {
    return null
  }
}

function hasExactKeys(value: DataRecord, required: readonly string[]): boolean {
  return value.size === required.length
    && required.every(key => value.has(key))
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 128
    && value === value.trim()
    && !/[\s\u0000-\u001f\u007f]/u.test(value)
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
