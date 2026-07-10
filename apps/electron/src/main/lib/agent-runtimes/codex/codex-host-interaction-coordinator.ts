import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'
import type { AgentHostFileChange } from '@proma/shared'
import {
  AgentHostInteractionService,
  type AgentHostInteractionCancelReason,
} from '../../agent-host-interaction-service'
import type {
  AppServerNotification,
  AppServerRequestHandler,
  AppServerRequestId,
} from './app-server-transport'
import type { CodexAppServerProfile } from './app-server-supervisor'
import { normalizeCodexHostFileChanges } from './codex-host-file-changes'
import {
  CodexServerRequestBridge,
  type CodexProviderRequestMapping,
  type CodexServerRequestResolution,
  type CodexServerRequestResolutionInput,
} from './codex-server-request-bridge'
import type { FileUpdateChange } from './protocol/0.139.0/v2'

export const DEFAULT_CODEX_HOST_TURN_BIND_TIMEOUT_MS = 5_000

const MAX_IDENTIFIER_LENGTH = 256
const MAX_TURN_BIND_TIMEOUT_MS = 60_000
const PROFILE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const CANCEL_REASONS = new Set<AgentHostInteractionCancelReason>([
  'turn_completed',
  'interrupted',
  'runtime_exited',
  'app_shutdown',
])

type UnknownRecord = Record<string, unknown>

export interface CodexHostInteractionRunInput {
  readonly profileId: string
  readonly sessionId: string
  readonly runId: string
  readonly workspaceRoot: string
}

/** Narrow surface intended for CodexRuntimeController composition. */
export interface CodexHostInteractionRunLifecycle {
  beginRun(input: CodexHostInteractionRunInput): void
  bindThread(runId: string, threadId: string): void
  bindTurn(runId: string, turnId: string): void
  observeNotification(runId: string, notification: AppServerNotification): void
  closeRun(runId: string, reason: AgentHostInteractionCancelReason): void
}

export interface CodexHostInteractionTimer {
  setTimeout(callback: () => void, delayMs: number): unknown
  clearTimeout(handle: unknown): void
}

export interface CodexHostInteractionCoordinatorOptions {
  readonly interactionService: AgentHostInteractionService
  readonly turnBindTimeoutMs?: number
  readonly timer?: CodexHostInteractionTimer
}

export type CodexHostInteractionCoordinatorErrorCode =
  | 'disposed'
  | 'invalid_input'
  | 'duplicate_run'
  | 'binding_conflict'
  | 'mapping_conflict'

const ERROR_MESSAGES: Record<CodexHostInteractionCoordinatorErrorCode, string> = {
  disposed: 'Codex Host interaction coordinator is disposed',
  invalid_input: 'Codex Host interaction coordinator input is invalid',
  duplicate_run: 'Codex Host interaction run is already active',
  binding_conflict: 'Codex Host interaction run binding conflicts with active state',
  mapping_conflict: 'Codex Host provider request mapping conflicts with active state',
}

export class CodexHostInteractionCoordinatorError extends Error {
  constructor(readonly code: CodexHostInteractionCoordinatorErrorCode) {
    super(ERROR_MESSAGES[code])
    this.name = 'CodexHostInteractionCoordinatorError'
  }
}

interface FileChangeSnapshot {
  readonly threadId: string
  readonly turnId: string
  readonly itemId: string
  readonly changes: readonly AgentHostFileChange[]
}

interface TurnWaiter {
  readonly turnId: string
  readonly itemId: string
  readonly resolve: (resolution: CodexServerRequestResolution | null) => void
  timerHandle?: unknown
  timerScheduled: boolean
  settled: boolean
}

interface ActiveRun {
  readonly profileId: string
  readonly sessionId: string
  readonly runId: string
  readonly workspaceRoot: string
  readonly fileChanges: Map<string, FileChangeSnapshot>
  readonly turnWaiters: Set<TurnWaiter>
  threadId?: string
  turnId?: string
}

interface ProviderMappingRecord {
  readonly runId: string
  readonly mapping: CodexProviderRequestMapping
}

const SYSTEM_TIMER: CodexHostInteractionTimer = {
  setTimeout(callback, delayMs) {
    const handle = setTimeout(callback, delayMs)
    handle.unref?.()
    return handle
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>)
  },
}

/**
 * Keeps Codex correlation, paths, provider IDs, and approval ownership in the
 * main process. It does not enable write capabilities by itself.
 */
export class CodexHostInteractionCoordinator implements CodexHostInteractionRunLifecycle {
  private readonly interactionService: AgentHostInteractionService
  private readonly turnBindTimeoutMs: number
  private readonly timer: CodexHostInteractionTimer
  private readonly runs = new Map<string, ActiveRun>()
  private readonly providerMappings = new Map<string, ProviderMappingRecord>()
  private readonly mappingsClosedWithRun = new WeakSet<CodexProviderRequestMapping>()

  private disposed = false

  constructor(options: CodexHostInteractionCoordinatorOptions) {
    if (!isPlainRecord(options)
      || !(options.interactionService instanceof AgentHostInteractionService)) {
      throw new CodexHostInteractionCoordinatorError('invalid_input')
    }

    const timeoutMs = options.turnBindTimeoutMs ?? DEFAULT_CODEX_HOST_TURN_BIND_TIMEOUT_MS
    const timer = options.timer ?? SYSTEM_TIMER
    if (!Number.isSafeInteger(timeoutMs)
      || timeoutMs <= 0
      || timeoutMs > MAX_TURN_BIND_TIMEOUT_MS
      || !isTimer(timer)) {
      throw new CodexHostInteractionCoordinatorError('invalid_input')
    }

    this.interactionService = options.interactionService
    this.turnBindTimeoutMs = timeoutMs
    this.timer = timer
  }

  beginRun(input: CodexHostInteractionRunInput): void {
    this.assertActive()
    if (!isPlainRecord(input)
      || !isProfileId(input.profileId)
      || !isIdentifier(input.sessionId)
      || !isIdentifier(input.runId)) {
      throw new CodexHostInteractionCoordinatorError('invalid_input')
    }
    if (this.runs.has(input.runId)) {
      throw new CodexHostInteractionCoordinatorError('duplicate_run')
    }

    const workspaceRoot = canonicalWorkspaceRoot(input.workspaceRoot)
    this.runs.set(input.runId, {
      profileId: input.profileId,
      sessionId: input.sessionId,
      runId: input.runId,
      workspaceRoot,
      fileChanges: new Map(),
      turnWaiters: new Set(),
    })
  }

  bindThread(runId: string, threadId: string): void {
    const run = this.requireRun(runId)
    if (!isIdentifier(threadId)) {
      throw new CodexHostInteractionCoordinatorError('invalid_input')
    }
    if (run.threadId !== undefined) {
      if (run.threadId === threadId) return
      throw new CodexHostInteractionCoordinatorError('binding_conflict')
    }

    for (const candidate of this.runs.values()) {
      if (candidate !== run
        && candidate.profileId === run.profileId
        && candidate.threadId === threadId) {
        throw new CodexHostInteractionCoordinatorError('binding_conflict')
      }
    }
    run.threadId = threadId
  }

  bindTurn(runId: string, turnId: string): void {
    const run = this.requireRun(runId)
    if (!run.threadId || !isIdentifier(turnId)) {
      throw new CodexHostInteractionCoordinatorError('invalid_input')
    }
    if (run.turnId !== undefined) {
      if (run.turnId === turnId) return
      throw new CodexHostInteractionCoordinatorError('binding_conflict')
    }

    run.turnId = turnId
    for (const waiter of [...run.turnWaiters]) {
      if (waiter.turnId !== turnId) {
        this.settleTurnWaiter(run, waiter, null)
        continue
      }

      // Controller binds the turn before replaying notifications buffered from
      // the same stdout chunk. Defer projection so a buffered file snapshot can
      // be observed synchronously after bindTurn() returns.
      queueMicrotask(() => {
        const activeRun = this.runs.get(runId)
        const stillMatches = !this.disposed
          && activeRun === run
          && run.turnId === turnId
        this.settleTurnWaiter(
          run,
          waiter,
          stillMatches ? this.buildResolution(run, waiter.itemId) : null,
        )
      })
    }
  }

  observeNotification(runId: string, notification: AppServerNotification): void {
    const run = this.runs.get(runId)
    if (!run || !isPlainRecord(notification)) return

    const method = ownDataValue(notification, 'method')
    const params = ownPlainRecord(notification, 'params')
    if (typeof method !== 'string' || !params) return

    if (method === 'item/started') {
      this.observeItemStarted(run, params)
      return
    }
    if (method === 'item/fileChange/patchUpdated') {
      this.observeFilePatch(run, params)
      return
    }
    if (method === 'serverRequest/resolved') {
      this.observeProviderResolved(run, params)
    }
  }

  closeRun(runId: string, reason: AgentHostInteractionCancelReason): void {
    if (!isIdentifier(runId) || !CANCEL_REASONS.has(reason)) {
      throw new CodexHostInteractionCoordinatorError('invalid_input')
    }
    this.closeActiveRun(runId, reason)
  }

  createServerRequestHandler(
    profile: Readonly<CodexAppServerProfile>,
  ): AppServerRequestHandler {
    this.assertActive()
    const profileId = ownDataValue(profile, 'id')
    if (!isProfileId(profileId)) {
      throw new CodexHostInteractionCoordinatorError('invalid_input')
    }

    const bridge = new CodexServerRequestBridge({
      profileId,
      interactionService: this.interactionService,
      resolve: input => this.resolveServerRequest(input),
      mappingLifecycle: {
        mapped: mapping => this.mapProviderRequest(mapping),
        settled: mapping => this.settleProviderRequest(mapping),
      },
    })
    return bridge.handle
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const runId of [...this.runs.keys()]) {
      this.closeActiveRun(runId, 'runtime_exited')
    }
  }

  private resolveServerRequest(
    input: CodexServerRequestResolutionInput,
  ): CodexServerRequestResolution | null | Promise<CodexServerRequestResolution | null> {
    if (this.disposed) return null
    const candidates = [...this.runs.values()].filter(run => (
      run.profileId === input.profileId && run.threadId === input.threadId
    ))
    if (candidates.length !== 1) return null

    const run = candidates[0]!
    if (run.turnId !== undefined) {
      return run.turnId === input.turnId
        ? this.buildResolution(run, input.itemId)
        : null
    }
    return this.waitForTurn(run, input.turnId, input.itemId)
  }

  private waitForTurn(
    run: ActiveRun,
    turnId: string,
    itemId: string,
  ): Promise<CodexServerRequestResolution | null> {
    return new Promise((resolve) => {
      const waiter: TurnWaiter = {
        turnId,
        itemId,
        resolve,
        timerScheduled: false,
        settled: false,
      }
      run.turnWaiters.add(waiter)

      try {
        const handle = this.timer.setTimeout(() => {
          this.settleTurnWaiter(run, waiter, null, false)
        }, this.turnBindTimeoutMs)
        if (!waiter.settled) {
          waiter.timerHandle = handle
          waiter.timerScheduled = true
        } else {
          try {
            this.timer.clearTimeout(handle)
          } catch {
            // The waiter is already settled; timer cleanup cannot reopen it.
          }
        }
      } catch {
        this.settleTurnWaiter(run, waiter, null, false)
      }
    })
  }

  private settleTurnWaiter(
    run: ActiveRun,
    waiter: TurnWaiter,
    resolution: CodexServerRequestResolution | null,
    clearTimer = true,
  ): void {
    if (waiter.settled) return
    waiter.settled = true
    run.turnWaiters.delete(waiter)
    if (clearTimer && waiter.timerScheduled) {
      try {
        this.timer.clearTimeout(waiter.timerHandle)
      } catch {
        // Correlation is already settled; timer cleanup is best effort.
      }
    }
    waiter.timerHandle = undefined
    waiter.timerScheduled = false
    waiter.resolve(resolution)
  }

  private buildResolution(
    run: ActiveRun,
    itemId: string,
  ): CodexServerRequestResolution {
    const snapshot = run.fileChanges.get(itemId)
    const changes = snapshot
      && snapshot.threadId === run.threadId
      && snapshot.turnId === run.turnId
      ? snapshot.changes
      : undefined
    return {
      sessionId: run.sessionId,
      runId: run.runId,
      providerSessionId: run.threadId!,
      workspaceRoot: run.workspaceRoot,
      ...(changes === undefined ? {} : { changes }),
    }
  }

  private observeItemStarted(run: ActiveRun, params: UnknownRecord): void {
    const correlation = notificationCorrelation(params)
    const item = ownPlainRecord(params, 'item')
    if (!correlation || !item || !this.matchesRun(run, correlation)) return

    const itemId = ownDataValue(item, 'id')
    const itemType = ownDataValue(item, 'type')
    if (!isIdentifier(itemId)) return
    if (itemType !== 'fileChange') {
      run.fileChanges.delete(itemId)
      return
    }
    this.replaceFileSnapshot(
      run,
      correlation.threadId,
      correlation.turnId,
      itemId,
      ownDataValue(item, 'changes'),
    )
  }

  private observeFilePatch(run: ActiveRun, params: UnknownRecord): void {
    const correlation = notificationCorrelation(params)
    const itemId = ownDataValue(params, 'itemId')
    if (!correlation || !isIdentifier(itemId) || !this.matchesRun(run, correlation)) return
    this.replaceFileSnapshot(
      run,
      correlation.threadId,
      correlation.turnId,
      itemId,
      ownDataValue(params, 'changes'),
    )
  }

  private replaceFileSnapshot(
    run: ActiveRun,
    threadId: string,
    turnId: string,
    itemId: string,
    untrustedChanges: unknown,
  ): void {
    run.fileChanges.delete(itemId)
    try {
      const changes = normalizeCodexHostFileChanges(
        untrustedChanges as readonly FileUpdateChange[],
        run.workspaceRoot,
      )
      run.fileChanges.set(itemId, Object.freeze({
        threadId,
        turnId,
        itemId,
        changes,
      }))
    } catch {
      // Missing, malformed, escaping, or symlinked changes remain unapprovable.
    }
  }

  private observeProviderResolved(run: ActiveRun, params: UnknownRecord): void {
    const threadId = ownDataValue(params, 'threadId')
    const providerRequestId = ownDataValue(params, 'requestId')
    if (!isIdentifier(threadId)
      || !isProviderRequestId(providerRequestId)
      || run.threadId !== threadId) return

    const mapping = this.providerMappings.get(providerMappingKey(run.profileId, providerRequestId))
    if (!mapping
      || mapping.runId !== run.runId
      || mapping.mapping.profileId !== run.profileId
      || mapping.mapping.threadId !== threadId
      || !sameProviderRequestId(mapping.mapping.providerRequestId, providerRequestId)) return

    this.interactionService.resolveProvider(mapping.mapping.hostRequestId)
  }

  private mapProviderRequest(mapping: CodexProviderRequestMapping): void {
    if (this.disposed) throw new CodexHostInteractionCoordinatorError('mapping_conflict')
    const candidates = [...this.runs.values()].filter(run => (
      run.profileId === mapping.profileId
      && run.threadId === mapping.threadId
      && run.turnId === mapping.turnId
    ))
    if (candidates.length !== 1) {
      throw new CodexHostInteractionCoordinatorError('mapping_conflict')
    }

    const key = providerMappingKey(mapping.profileId, mapping.providerRequestId)
    if (this.providerMappings.has(key)) {
      throw new CodexHostInteractionCoordinatorError('mapping_conflict')
    }
    this.providerMappings.set(key, {
      runId: candidates[0]!.runId,
      mapping,
    })
  }

  private settleProviderRequest(mapping: CodexProviderRequestMapping): void {
    const key = providerMappingKey(mapping.profileId, mapping.providerRequestId)
    const current = this.providerMappings.get(key)
    if (current?.mapping === mapping) {
      this.providerMappings.delete(key)
      return
    }
    if (!current && this.mappingsClosedWithRun.delete(mapping)) return
    throw new CodexHostInteractionCoordinatorError('mapping_conflict')
  }

  private matchesRun(
    run: ActiveRun,
    correlation: { readonly threadId: string; readonly turnId: string },
  ): boolean {
    return run.threadId === correlation.threadId && run.turnId === correlation.turnId
  }

  private closeActiveRun(runId: string, reason: AgentHostInteractionCancelReason): void {
    const run = this.runs.get(runId)
    if (!run) return
    this.runs.delete(runId)

    for (const waiter of [...run.turnWaiters]) {
      this.settleTurnWaiter(run, waiter, null)
    }
    run.fileChanges.clear()

    for (const [key, record] of [...this.providerMappings]) {
      if (record.runId !== runId) continue
      this.mappingsClosedWithRun.add(record.mapping)
      this.providerMappings.delete(key)
    }

    this.interactionService.cancelRun(runId, reason)
  }

  private requireRun(runId: string): ActiveRun {
    this.assertActive()
    if (!isIdentifier(runId)) {
      throw new CodexHostInteractionCoordinatorError('invalid_input')
    }
    const run = this.runs.get(runId)
    if (!run) throw new CodexHostInteractionCoordinatorError('invalid_input')
    return run
  }

  private assertActive(): void {
    if (this.disposed) throw new CodexHostInteractionCoordinatorError('disposed')
  }
}

function canonicalWorkspaceRoot(value: unknown): string {
  if (typeof value !== 'string'
    || value.length === 0
    || value.length > 4_096
    || value !== value.trim()
    || /[\x00-\x1f\x7f]/u.test(value)
    || !path.isAbsolute(value)
    || path.normalize(value) !== value) {
    throw new CodexHostInteractionCoordinatorError('invalid_input')
  }

  try {
    const metadata = lstatSync(value)
    const canonical = realpathSync.native(value)
    if (!metadata.isDirectory() || metadata.isSymbolicLink() || canonical !== value) {
      throw new CodexHostInteractionCoordinatorError('invalid_input')
    }
  } catch (error) {
    if (error instanceof CodexHostInteractionCoordinatorError) throw error
    throw new CodexHostInteractionCoordinatorError('invalid_input')
  }
  return value
}

function notificationCorrelation(
  params: UnknownRecord,
): { readonly threadId: string; readonly turnId: string } | null {
  const threadId = ownDataValue(params, 'threadId')
  const turnId = ownDataValue(params, 'turnId')
  return isIdentifier(threadId) && isIdentifier(turnId)
    ? { threadId, turnId }
    : null
}

function providerMappingKey(profileId: string, requestId: AppServerRequestId): string {
  const type = typeof requestId === 'string' ? 'string' : 'number'
  return `${profileId}:${type}:${String(requestId)}`
}

function sameProviderRequestId(
  left: AppServerRequestId,
  right: AppServerRequestId,
): boolean {
  return typeof left === typeof right && left === right
}

function ownDataValue(value: unknown, key: string): unknown {
  try {
    if (typeof value !== 'object' || value === null) return undefined
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    return descriptor && 'value' in descriptor ? descriptor.value : undefined
  } catch {
    return undefined
  }
}

function ownPlainRecord(value: unknown, key: string): UnknownRecord | null {
  const nested = ownDataValue(value, key)
  return isPlainRecord(nested) ? nested : null
}

function isPlainRecord(value: unknown): value is UnknownRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  try {
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null
  } catch {
    return false
  }
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_IDENTIFIER_LENGTH
    && value === value.trim()
    && !/[\x00-\x1f\x7f]/u.test(value)
}

function isProfileId(value: unknown): value is string {
  return typeof value === 'string' && PROFILE_ID_PATTERN.test(value)
}

function isProviderRequestId(value: unknown): value is AppServerRequestId {
  return typeof value === 'string'
    || (typeof value === 'number' && Number.isSafeInteger(value))
}

function isTimer(value: unknown): value is CodexHostInteractionTimer {
  return isPlainRecord(value)
    && typeof value.setTimeout === 'function'
    && typeof value.clearTimeout === 'function'
}
