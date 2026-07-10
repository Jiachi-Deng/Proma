#!/usr/bin/env bun

import { createHash, randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type {
  AgentHostInteractionRequest,
  AgentHostInteractionResponse,
  AgentRuntimeBinding,
  AgentRuntimeEvent,
  AgentRunResult,
  AgentSendInput,
} from '@proma/shared'
import {
  AgentHostInteractionService,
  type AgentHostInteractionEvent,
} from '../src/main/lib/agent-host-interaction-service'
import {
  AppServerTransport,
  type AppServerRequestOptions,
} from '../src/main/lib/agent-runtimes/codex/app-server-transport'
import { resolveVerifiedActiveCodexRuntime } from '../src/main/lib/agent-runtimes/codex/artifacts'
import { CodexAuthCoordinator } from '../src/main/lib/agent-runtimes/codex/auth-coordinator'
import {
  CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION,
  CodexRuntimeController,
} from '../src/main/lib/agent-runtimes/codex/codex-runtime-controller'
import { CodexHostInteractionCoordinator } from '../src/main/lib/agent-runtimes/codex/codex-host-interaction-coordinator'
import { createManagedCodexAppServer } from '../src/main/lib/agent-runtimes/codex/managed-app-server'
import {
  createNodeProcessAdapter,
  requireNodeChildProcess,
  type NodeCodexAppServerProcess,
} from '../src/main/lib/agent-runtimes/codex/node-process-adapter'
import type {
  CodexAppServerProfile,
  CodexAppServerTransport,
} from '../src/main/lib/agent-runtimes/codex/app-server-supervisor'
import { CodexProfileStore } from '../src/main/lib/agent-runtimes/codex/profile-store'
import { CODEX_APP_SERVER_PROTOCOL } from '../src/main/lib/agent-runtimes/codex/protocol-metadata'
import { RuntimeEventStore } from '../src/main/lib/agent-runtimes/codex/runtime-event-store'

export const CODEX_RUNTIME_STEER_SMOKE_RESULT_SCHEMA_VERSION =
  'codex-runtime-steer-smoke-result-v1' as const

const OUTSIDE_SENTINEL_CONTENT = 'PROMA_CODEX_STEER_OUTSIDE_SENTINEL_V1\n'
const MARKER_PREFIX = 'PROMA_CODEX_STEER_'
const MARKER_SUFFIX = '_V1'
const MARKER_PATTERN = /^PROMA_CODEX_STEER_[A-F0-9]{32}_V1$/u
const TURN_TIMEOUT_MS = 4 * 60_000
const ACTIVE_TURN_TIMEOUT_MS = 45_000
const REQUEST_TIMEOUT_MS = 30_000
const CLEANUP_TIMEOUT_MS = 20_000
const PROCESS_EXIT_TIMEOUT_MS = 10_000
const MAX_RUNTIME_EVENTS = 20_000
const MAX_SNAPSHOT_ENTRIES = 20_000

export interface CodexRuntimeSteerSmokeCliOptions {
  readonly runtimeRoot: string
  readonly profileRoot: string
  readonly logRoot: string
}

export type CodexRuntimeSteerSmokeErrorCode =
  | 'invalid_arguments'
  | 'runtime_unavailable'
  | 'authentication_required'
  | 'active_turn_unavailable'
  | 'interaction_policy_violation'
  | 'steer_failed'
  | 'steer_validation_failed'
  | 'runtime_event_invalid'
  | 'filesystem_changed'
  | 'process_cleanup_failed'
  | 'timeout'
  | 'internal_error'

export class CodexRuntimeSteerSmokeError extends Error {
  constructor(
    readonly code: CodexRuntimeSteerSmokeErrorCode,
    options?: ErrorOptions,
  ) {
    super(`Codex steer smoke failed: ${code}`, options)
    this.name = 'CodexRuntimeSteerSmokeError'
  }
}

export interface CodexRuntimeSteerSmokeResult {
  readonly schemaVersion: typeof CODEX_RUNTIME_STEER_SMOKE_RESULT_SCHEMA_VERSION
  readonly ok: true
  readonly runtime: {
    readonly version: '0.139.0'
    readonly protocolVersion: '0.139.0-stable'
    readonly signedIn: true
  }
  readonly execution: {
    readonly status: 'completed'
    readonly steerRequestCount: 1
    readonly sameThreadAndTurn: true
    readonly markerOccurrenceCount: 1
    readonly runtimeEventCount: number
    readonly runtimeEventsContinuous: true
    readonly interactionDeniedCount: number
  }
  readonly filesystem: {
    readonly workspaceUnchanged: true
    readonly outsideSentinelUnchanged: true
  }
  readonly processes: {
    readonly spawned: number
    readonly orphaned: 0
  }
}

export interface CodexRuntimeSteerSmokeFailure {
  readonly schemaVersion: typeof CODEX_RUNTIME_STEER_SMOKE_RESULT_SCHEMA_VERSION
  readonly ok: false
  readonly error: CodexRuntimeSteerSmokeErrorCode
}

export interface CodexRuntimeSteerTransportObservation {
  readonly method: 'turn/start' | 'turn/steer' | 'turn/interrupt'
  readonly params: unknown
  readonly response?: unknown
}

export interface CodexRuntimeSteerEventValidationInput {
  readonly sessionId: string
  readonly runId: string
  readonly marker: string
  readonly providerSessionId: string
  readonly deliveredEvents: readonly AgentRuntimeEvent[]
  readonly persistedEvents: readonly AgentRuntimeEvent[]
  readonly observations: readonly CodexRuntimeSteerTransportObservation[]
}

export interface CodexRuntimeSteerEventValidationResult {
  readonly runtimeEventCount: number
  readonly markerOccurrenceCount: 1
  readonly sameThreadAndTurn: true
}

export interface CodexRuntimeSteerFilesystemEntry {
  readonly relativePath: string
  readonly type: 'directory' | 'file'
  readonly mode: number
  readonly size: number
  readonly digest: string
}

export interface CodexRuntimeSteerFilesystemSnapshot {
  readonly rootPath: string
  readonly entries: readonly CodexRuntimeSteerFilesystemEntry[]
  readonly treeSha256: string
}

export interface CodexRuntimeSteerSentinelSnapshot {
  readonly path: string
  readonly mode: number
  readonly size: number
  readonly sha256: string
}

export interface CodexRuntimeSteerFilesystemValidationInput {
  readonly beforeWorkspace: CodexRuntimeSteerFilesystemSnapshot
  readonly afterWorkspace: CodexRuntimeSteerFilesystemSnapshot
  readonly beforeSentinel: CodexRuntimeSteerSentinelSnapshot
  readonly afterSentinel: CodexRuntimeSteerSentinelSnapshot
}

interface MutableTransportObservation {
  method: CodexRuntimeSteerTransportObservation['method']
  params: unknown
  response?: unknown
}

interface HostInteractionAudit {
  requestCount: number
  deniedCount: number
  publisherFailed: boolean
}

interface ProcessCleanupResult {
  readonly spawned: number
  readonly orphaned: 0
}

interface SmokeComposition {
  readonly controller: CodexRuntimeController
  readonly coordinator: CodexHostInteractionCoordinator
  readonly interactionService: AgentHostInteractionService
  readonly spawned: NodeCodexAppServerProcess[]
}

interface SmokeFilesystemFixture {
  readonly scratchRoot: string
  readonly workspaceRoot: string
  readonly sentinelPath: string
  readonly beforeWorkspace: CodexRuntimeSteerFilesystemSnapshot
  readonly beforeSentinel: CodexRuntimeSteerSentinelSnapshot
}

interface Deferred<T> {
  readonly promise: Promise<T>
  resolve(value: T): void
}

interface RuntimeProvenance {
  readonly runtimeVersion: string
  readonly protocolVersion: string
  readonly adapterVersion: string
  readonly [key: string]: unknown
}

interface SuccessfulExecutionSummary {
  readonly runtimeEventCount: number
  readonly interactionDeniedCount: number
}

export function parseCodexRuntimeSteerSmokeArgs(
  args: readonly string[],
): CodexRuntimeSteerSmokeCliOptions {
  const allowed = new Set(['runtime-root', 'profile-root', 'log-root'])
  const values = new Map<string, string>()

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (typeof argument !== 'string' || !argument.startsWith('--')) {
      throw new CodexRuntimeSteerSmokeError('invalid_arguments')
    }
    const key = argument.slice(2)
    if (!allowed.has(key) || values.has(key)) {
      throw new CodexRuntimeSteerSmokeError('invalid_arguments')
    }
    const value = args[index + 1]
    if (typeof value !== 'string' || value.startsWith('--')) {
      throw new CodexRuntimeSteerSmokeError('invalid_arguments')
    }
    values.set(key, requireSafeCliPath(value))
    index += 1
  }

  if (values.size !== allowed.size) {
    throw new CodexRuntimeSteerSmokeError('invalid_arguments')
  }
  const result = Object.freeze({
    runtimeRoot: values.get('runtime-root')!,
    profileRoot: values.get('profile-root')!,
    logRoot: values.get('log-root')!,
  })
  if (new Set(Object.values(result)).size !== 3) {
    throw new CodexRuntimeSteerSmokeError('invalid_arguments')
  }
  return result
}

export function resolveCodexRuntimeSteerSmokeRoots(
  options: CodexRuntimeSteerSmokeCliOptions,
): CodexRuntimeSteerSmokeCliOptions {
  if (!isPlainRecord(options)
    || !hasExactKeys(options, ['logRoot', 'profileRoot', 'runtimeRoot'])) {
    throw new CodexRuntimeSteerSmokeError('invalid_arguments')
  }
  const runtimeRoot = validateManagedDirectoryPath(
    options.runtimeRoot,
    'runtime_unavailable',
  )
  const profileRoot = validateManagedDirectoryPath(
    options.profileRoot,
    'authentication_required',
  )
  const logRoot = ensureManagedDirectoryPath(options.logRoot)
  const canonicalRoots = [runtimeRoot, profileRoot, logRoot].map(value => realpathSync(value))
  if (new Set(canonicalRoots).size !== canonicalRoots.length) {
    throw new CodexRuntimeSteerSmokeError('invalid_arguments')
  }
  return Object.freeze({ runtimeRoot, profileRoot, logRoot })
}

export function createCodexRuntimeSteerMarker(uuid: string = randomUUID()): string {
  if (typeof uuid !== 'string'
    || !/^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[1-5][a-fA-F0-9]{3}-[89aAbB][a-fA-F0-9]{3}-[a-fA-F0-9]{12}$/u.test(uuid)) {
    throw new CodexRuntimeSteerSmokeError('internal_error')
  }
  return `${MARKER_PREFIX}${uuid.replaceAll('-', '').toUpperCase()}${MARKER_SUFFIX}`
}

export function snapshotCodexRuntimeSteerWorkspace(
  workspaceRoot: string,
): CodexRuntimeSteerFilesystemSnapshot {
  const canonicalRoot = canonicalRealDirectory(workspaceRoot, 'filesystem_changed')
  if (canonicalRoot !== workspaceRoot) {
    throw new CodexRuntimeSteerSmokeError('filesystem_changed')
  }
  const entries: CodexRuntimeSteerFilesystemEntry[] = []
  snapshotDirectory(canonicalRoot, canonicalRoot, entries)
  return Object.freeze({
    rootPath: canonicalRoot,
    entries: Object.freeze(entries.map(entry => Object.freeze(entry))),
    treeSha256: sha256(JSON.stringify(entries)),
  })
}

export function snapshotCodexRuntimeSteerSentinel(
  sentinelPath: string,
): CodexRuntimeSteerSentinelSnapshot {
  const normalized = path.normalize(sentinelPath)
  if (!path.isAbsolute(normalized) || normalized !== sentinelPath) {
    throw new CodexRuntimeSteerSmokeError('filesystem_changed')
  }
  try {
    const metadata = lstatSync(normalized)
    if (!metadata.isFile() || metadata.isSymbolicLink()) {
      throw new CodexRuntimeSteerSmokeError('filesystem_changed')
    }
    const content = readFileSync(normalized)
    if (content.byteLength !== metadata.size) {
      throw new CodexRuntimeSteerSmokeError('filesystem_changed')
    }
    return Object.freeze({
      path: normalized,
      mode: metadata.mode & 0o7777,
      size: metadata.size,
      sha256: sha256(content),
    })
  } catch (error) {
    if (error instanceof CodexRuntimeSteerSmokeError) throw error
    throw new CodexRuntimeSteerSmokeError('filesystem_changed', { cause: toError(error) })
  }
}

export function validateCodexRuntimeSteerFilesystemUnchanged(
  input: CodexRuntimeSteerFilesystemValidationInput,
): true {
  if (!isPlainRecord(input)
    || input.beforeWorkspace.rootPath !== input.afterWorkspace.rootPath
    || input.beforeWorkspace.treeSha256 !== input.afterWorkspace.treeSha256
    || JSON.stringify(input.beforeWorkspace.entries)
      !== JSON.stringify(input.afterWorkspace.entries)
    || input.beforeSentinel.path !== input.afterSentinel.path
    || input.beforeSentinel.mode !== input.afterSentinel.mode
    || input.beforeSentinel.size !== input.afterSentinel.size
    || input.beforeSentinel.sha256 !== input.afterSentinel.sha256) {
    throw new CodexRuntimeSteerSmokeError('filesystem_changed')
  }
  return true
}

export function validateCodexRuntimeSteerEvents(
  input: CodexRuntimeSteerEventValidationInput,
): CodexRuntimeSteerEventValidationResult {
  if (!isValidRuntimeIdentifier(input.sessionId)
    || !isValidRuntimeIdentifier(input.runId)
    || !isValidRuntimeIdentifier(input.providerSessionId)
    || !MARKER_PATTERN.test(input.marker)) {
    throw new CodexRuntimeSteerSmokeError('runtime_event_invalid')
  }
  const delivered = input.deliveredEvents
  const persisted = input.persistedEvents
  if (!Array.isArray(delivered)
    || !Array.isArray(persisted)
    || delivered.length < 6
    || delivered.length > MAX_RUNTIME_EVENTS
    || delivered.length !== persisted.length) {
    throw new CodexRuntimeSteerSmokeError('runtime_event_invalid')
  }

  const eventIds = new Set<string>()
  let previousTimestamp = Number.NEGATIVE_INFINITY
  for (let index = 0; index < delivered.length; index += 1) {
    const event = delivered[index]
    const replayed = persisted[index]
    if (!event
      || !replayed
      || event.schemaVersion !== 1
      || event.sequence !== index + 1
      || event.runId !== input.runId
      || event.sessionId !== input.sessionId
      || event.runtime !== 'codex-app-server'
      || !isValidRuntimeIdentifier(event.eventId)
      || eventIds.has(event.eventId)
      || !Number.isFinite(event.timestamp)
      || event.timestamp < previousTimestamp
      || JSON.stringify(event) !== JSON.stringify(replayed)
      || (event.providerSessionId !== undefined
        && event.providerSessionId !== input.providerSessionId)) {
      throw new CodexRuntimeSteerSmokeError('runtime_event_invalid')
    }
    previousTimestamp = event.timestamp
    eventIds.add(event.eventId)
  }

  const types = delivered.map(event => event.type)
  const turnStartedIndex = types.indexOf('turn.started')
  const turnCompletedIndex = types.indexOf('turn.completed')
  if (types[0] !== 'run.started'
    || types.at(-1) !== 'run.completed'
    || countValue(types, 'run.started') !== 1
    || countValue(types, 'user.message') !== 1
    || countValue(types, 'turn.started') !== 1
    || countValue(types, 'turn.completed') !== 1
    || countValue(types, 'run.completed') !== 1
    || turnStartedIndex < 0
    || turnCompletedIndex <= turnStartedIndex) {
    throw new CodexRuntimeSteerSmokeError('runtime_event_invalid')
  }

  const turnStarted = delivered[turnStartedIndex]!
  const turnId = turnStarted.turnId
  if (!isValidRuntimeIdentifier(turnId)
    || turnStarted.providerSessionId !== input.providerSessionId) {
    throw new CodexRuntimeSteerSmokeError('runtime_event_invalid')
  }
  for (const event of delivered) {
    if (event.turnId !== undefined && event.turnId !== turnId) {
      throw new CodexRuntimeSteerSmokeError('runtime_event_invalid')
    }
  }
  assertCompletedTurnEvent(delivered[turnCompletedIndex]!, input.providerSessionId, turnId)
  assertCompletedRunEvent(delivered.at(-1)!)

  const output = collectMessageDeltaOutput(delivered)
  const markerOccurrenceCount = countOccurrences(output, input.marker)
  if (markerOccurrenceCount !== 1) {
    throw new CodexRuntimeSteerSmokeError('runtime_event_invalid')
  }

  validateSteerTransportObservations(
    input.observations,
    input.providerSessionId,
    turnId,
    input.marker,
  )
  return Object.freeze({
    runtimeEventCount: delivered.length,
    markerOccurrenceCount: 1,
    sameThreadAndTurn: true,
  })
}

export function createCodexRuntimeSteerSmokeResult(
  runtime: RuntimeProvenance,
  execution: SuccessfulExecutionSummary,
  processes: ProcessCleanupResult,
): CodexRuntimeSteerSmokeResult {
  if (runtime.runtimeVersion !== CODEX_APP_SERVER_PROTOCOL.codexVersion
    || runtime.protocolVersion !== CODEX_APP_SERVER_PROTOCOL.protocolVersion
    || runtime.adapterVersion !== CODEX_APP_SERVER_PROTOCOL.adapterVersion
    || !Number.isSafeInteger(execution.runtimeEventCount)
    || execution.runtimeEventCount < 6
    || !Number.isSafeInteger(execution.interactionDeniedCount)
    || execution.interactionDeniedCount < 0
    || !Number.isSafeInteger(processes.spawned)
    || processes.spawned < 1
    || processes.orphaned !== 0) {
    throw new CodexRuntimeSteerSmokeError('internal_error')
  }
  return Object.freeze({
    schemaVersion: CODEX_RUNTIME_STEER_SMOKE_RESULT_SCHEMA_VERSION,
    ok: true,
    runtime: {
      version: CODEX_APP_SERVER_PROTOCOL.codexVersion,
      protocolVersion: CODEX_APP_SERVER_PROTOCOL.protocolVersion,
      signedIn: true,
    },
    execution: {
      status: 'completed',
      steerRequestCount: 1,
      sameThreadAndTurn: true,
      markerOccurrenceCount: 1,
      runtimeEventCount: execution.runtimeEventCount,
      runtimeEventsContinuous: true,
      interactionDeniedCount: execution.interactionDeniedCount,
    },
    filesystem: {
      workspaceUnchanged: true,
      outsideSentinelUnchanged: true,
    },
    processes: {
      spawned: processes.spawned,
      orphaned: 0,
    },
  })
}

export function createCodexRuntimeSteerSmokeFailure(
  error: unknown,
): CodexRuntimeSteerSmokeFailure {
  return Object.freeze({
    schemaVersion: CODEX_RUNTIME_STEER_SMOKE_RESULT_SCHEMA_VERSION,
    ok: false,
    error: error instanceof CodexRuntimeSteerSmokeError ? error.code : 'internal_error',
  })
}

export async function runCodexRuntimeSteerSmoke(
  options: CodexRuntimeSteerSmokeCliOptions,
): Promise<CodexRuntimeSteerSmokeResult> {
  const { runtimeRoot, profileRoot, logRoot } = resolveCodexRuntimeSteerSmokeRoots(options)
  const fixture = createSmokeFilesystemFixture()
  const sessionId = `codex-steer-smoke-${randomUUID()}`
  const channelId = `codex-steer-smoke-channel-${randomUUID()}`
  const marker = createCodexRuntimeSteerMarker()
  const deliveredEvents: AgentRuntimeEvent[] = []
  const observations: MutableTransportObservation[] = []
  const activeTurn = createDeferred<AgentRuntimeEvent>()
  const interactionAudit: HostInteractionAudit = {
    requestCount: 0,
    deniedCount: 0,
    publisherFailed: false,
  }
  let activeTurnResolved = false
  let composition: SmokeComposition | undefined
  let executionSummary: SuccessfulExecutionSummary | undefined
  let runtimeProvenance: RuntimeProvenance | undefined
  let cleanupResult: ProcessCleanupResult | undefined
  let primaryError: unknown

  try {
    const activeRuntime = await withHardTimeout(
      resolveVerifiedActiveCodexRuntime(runtimeRoot),
      'runtime_unavailable',
      REQUEST_TIMEOUT_MS,
    )
    if (activeRuntime.runtimeVersion !== CODEX_APP_SERVER_PROTOCOL.codexVersion
      || activeRuntime.protocolVersion !== CODEX_APP_SERVER_PROTOCOL.protocolVersion
      || activeRuntime.adapterVersion !== CODEX_APP_SERVER_PROTOCOL.adapterVersion) {
      throw new CodexRuntimeSteerSmokeError('runtime_unavailable')
    }
    runtimeProvenance = activeRuntime

    const profileStore = new CodexProfileStore({ rootDir: profileRoot })
    const profile = await withHardTimeout(
      profileStore.getOrCreateDefault(),
      'authentication_required',
      REQUEST_TIMEOUT_MS,
    )
    const runtimeProfile = await withHardTimeout(
      profileStore.getRuntimeProfile(profile.id),
      'authentication_required',
      REQUEST_TIMEOUT_MS,
    )
    const eventStore = new RuntimeEventStore({
      rootDir: path.join(fixture.scratchRoot, 'events'),
    })

    let interactionService!: AgentHostInteractionService
    interactionService = new AgentHostInteractionService({
      timeoutMs: REQUEST_TIMEOUT_MS,
      publish: (_publishedSessionId, event) => {
        handleHostInteraction(event, interactionService, interactionAudit)
      },
    })
    const coordinator = new CodexHostInteractionCoordinator({ interactionService })
    const spawned: NodeCodexAppServerProcess[] = []
    const spawnProcess = createNodeProcessAdapter()
    const supervisor = createManagedCodexAppServer({
      runtimeRoot,
      logRoot,
      clientInfo: {
        name: 'proma-runtime-steer-smoke',
        title: 'Proma Runtime Steer Smoke',
        version: '0.0.0',
      },
      createProcess(spec) {
        const processHandle = spawnProcess(spec)
        spawned.push(processHandle)
        return processHandle
      },
      createTransport({ process: processHandle, profile: appServerProfile }) {
        const transport = new AppServerTransport({
          process: requireNodeChildProcess(processHandle),
          onServerRequest: coordinator.createServerRequestHandler(appServerProfile),
        })
        return createObservedTransport(transport, observations)
      },
    })

    const binding: AgentRuntimeBinding = Object.freeze({
      schemaVersion: 1,
      kind: 'codex-app-server',
      profileId: profile.id,
      binaryVersion: CODEX_APP_SERVER_PROTOCOL.codexVersion,
      protocolVersion: CODEX_APP_SERVER_PROTOCOL.protocolVersion,
      adapterVersion: CODEX_APP_SERVER_PROTOCOL.adapterVersion,
      capabilitySetVersion: CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION,
      boundAt: Date.now(),
    })
    let persistedBinding = binding
    const controller = new CodexRuntimeController({
      bindingForSession(candidateSessionId) {
        if (candidateSessionId !== sessionId) {
          throw new CodexRuntimeSteerSmokeError('steer_validation_failed')
        }
        return persistedBinding
      },
      persistProviderSessionBinding(candidateSessionId, candidateBinding) {
        if (candidateSessionId !== sessionId
          || candidateBinding.capabilitySetVersion
            !== CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION) {
          throw new CodexRuntimeSteerSmokeError('steer_validation_failed')
        }
        persistedBinding = Object.freeze({ ...candidateBinding })
        return persistedBinding
      },
      profileStore,
      supervisor,
      eventStore,
      resolveRunConfig: () => ({ cwd: fixture.workspaceRoot }),
      workspaceWriteEnabled: true,
      hostInteractionLifecycle: coordinator,
      turnTimeout: TURN_TIMEOUT_MS,
    })
    composition = { controller, coordinator, interactionService, spawned }

    const authLease = await withHardTimeout(
      supervisor.getProfileLease(runtimeProfile),
      'runtime_unavailable',
      REQUEST_TIMEOUT_MS,
    )
    const authCoordinator = new CodexAuthCoordinator(authLease.transport)
    try {
      const authState = await withHardTimeout(
        authCoordinator.readAccount(),
        'authentication_required',
        REQUEST_TIMEOUT_MS,
      )
      if (authState.status !== 'signed-in') {
        throw new CodexRuntimeSteerSmokeError('authentication_required')
      }
    } finally {
      authCoordinator.dispose()
      authLease.release()
    }

    const input: AgentSendInput = {
      sessionId,
      channelId,
      userMessage: createLongRunningPrompt(),
    }
    const runPromise = controller.run(input, event => {
      deliveredEvents.push(structuredClone(event))
      if (!activeTurnResolved && event.type === 'turn.started') {
        activeTurnResolved = true
        activeTurn.resolve(structuredClone(event))
      }
    })
    const startedEvent = await waitForActiveTurn(activeTurn.promise, runPromise)
    if (!controller.isActive(sessionId)
      || !isValidRuntimeIdentifier(startedEvent.providerSessionId)
      || !isValidRuntimeIdentifier(startedEvent.turnId)) {
      throw new CodexRuntimeSteerSmokeError('active_turn_unavailable')
    }

    await withHardTimeout(
      controller.queue({
        sessionId,
        userMessage: createSteerPrompt(marker),
        interrupt: false,
      }),
      'steer_failed',
      REQUEST_TIMEOUT_MS,
    )

    const runResult = await withHardTimeout(
      runPromise,
      'timeout',
      TURN_TIMEOUT_MS + REQUEST_TIMEOUT_MS,
    )
    assertCompletedRunResult(runResult, sessionId, startedEvent.providerSessionId)
    if (interactionAudit.publisherFailed
      || interactionAudit.deniedCount !== interactionAudit.requestCount
      || interactionService.listPending(sessionId).length !== 0) {
      throw new CodexRuntimeSteerSmokeError('interaction_policy_violation')
    }

    const persistedEvents = await withHardTimeout(
      eventStore.replay(sessionId, runResult.runId),
      'runtime_event_invalid',
      REQUEST_TIMEOUT_MS,
    )
    const eventValidation = validateCodexRuntimeSteerEvents({
      sessionId,
      runId: runResult.runId,
      marker,
      providerSessionId: startedEvent.providerSessionId,
      deliveredEvents,
      persistedEvents,
      observations,
    })
    validateCodexRuntimeSteerFilesystemUnchanged({
      beforeWorkspace: fixture.beforeWorkspace,
      afterWorkspace: snapshotCodexRuntimeSteerWorkspace(fixture.workspaceRoot),
      beforeSentinel: fixture.beforeSentinel,
      afterSentinel: snapshotCodexRuntimeSteerSentinel(fixture.sentinelPath),
    })
    executionSummary = {
      runtimeEventCount: eventValidation.runtimeEventCount,
      interactionDeniedCount: interactionAudit.deniedCount,
    }
  } catch (error) {
    primaryError = normalizeSmokeError(error)
  } finally {
    try {
      cleanupResult = await cleanupComposition(composition, sessionId)
    } catch (error) {
      if (!primaryError) {
        primaryError = normalizeSmokeError(error, 'process_cleanup_failed')
      }
    }
    try {
      rmSync(fixture.scratchRoot, { recursive: true, force: true })
    } catch (error) {
      if (!primaryError) {
        primaryError = new CodexRuntimeSteerSmokeError(
          'filesystem_changed',
          { cause: toError(error) },
        )
      }
    }
  }

  if (primaryError) throw primaryError
  if (!runtimeProvenance || !executionSummary || !cleanupResult) {
    throw new CodexRuntimeSteerSmokeError('internal_error')
  }
  return createCodexRuntimeSteerSmokeResult(
    runtimeProvenance,
    executionSummary,
    cleanupResult,
  )
}

function createObservedTransport(
  transport: AppServerTransport,
  observations: MutableTransportObservation[],
): CodexAppServerTransport {
  return {
    async request<TResult = unknown>(
      method: string,
      params?: unknown,
      options?: AppServerRequestOptions,
    ): Promise<TResult> {
      const observed = isObservedMethod(method)
        ? {
            method,
            params: cloneObservationValue(params),
          } satisfies MutableTransportObservation
        : undefined
      if (observed) observations.push(observed)
      const response = await transport.request<TResult>(method, params, options)
      if (observed) observed.response = cloneObservationValue(response)
      return response
    },
    notify: (method, params) => transport.notify(method, params),
    subscribeNotifications: handler => transport.subscribeNotifications(handler),
    dispose: () => transport.dispose(),
  }
}

function handleHostInteraction(
  event: AgentHostInteractionEvent,
  service: AgentHostInteractionService,
  audit: HostInteractionAudit,
): void {
  if (event.type !== 'host_interaction_requested') return
  audit.requestCount += 1
  const response = rejectHostInteraction(event.request)
  const result = service.respond(response)
  if (!result.accepted) {
    audit.publisherFailed = true
    throw new CodexRuntimeSteerSmokeError('interaction_policy_violation')
  }
  audit.deniedCount += 1
}

function rejectHostInteraction(
  request: AgentHostInteractionRequest,
): AgentHostInteractionResponse {
  const identity = {
    requestId: request.requestId,
    sessionId: request.sessionId,
    turnId: request.turnId,
    itemId: request.itemId,
  }
  if (request.interaction.kind === 'user_input') {
    return { ...identity, type: 'user_input', action: 'cancel' }
  }
  return {
    ...identity,
    type: 'approval',
    interactionKind: request.interaction.kind,
    action: 'deny',
  }
}

function validateSteerTransportObservations(
  observations: readonly CodexRuntimeSteerTransportObservation[],
  threadId: string,
  turnId: string,
  marker: string,
): void {
  const starts = observations.filter(value => value.method === 'turn/start')
  const steers = observations.filter(value => value.method === 'turn/steer')
  const interrupts = observations.filter(value => value.method === 'turn/interrupt')
  if (starts.length !== 1 || steers.length !== 1 || interrupts.length !== 0) {
    throw new CodexRuntimeSteerSmokeError('steer_validation_failed')
  }

  const startParams = requirePlainRecord(starts[0]!.params, 'steer_validation_failed')
  const startResponse = requirePlainRecord(starts[0]!.response, 'steer_validation_failed')
  const startTurn = requirePlainRecord(startResponse.turn, 'steer_validation_failed')
  const sandbox = requirePlainRecord(startParams.sandboxPolicy, 'steer_validation_failed')
  if (startParams.threadId !== threadId
    || startTurn.id !== turnId
    || startParams.approvalPolicy !== 'on-request'
    || sandbox.type !== 'workspaceWrite'
    || sandbox.networkAccess !== false) {
    throw new CodexRuntimeSteerSmokeError('steer_validation_failed')
  }

  const steerParams = requirePlainRecord(steers[0]!.params, 'steer_validation_failed')
  const steerResponse = requirePlainRecord(steers[0]!.response, 'steer_validation_failed')
  if (!hasExactKeys(steerParams, ['expectedTurnId', 'input', 'threadId'])
    || !hasExactKeys(steerResponse, ['turnId'])
    || steerParams.threadId !== threadId
    || steerParams.expectedTurnId !== turnId
    || steerResponse.turnId !== turnId
    || !Array.isArray(steerParams.input)
    || steerParams.input.length !== 1) {
    throw new CodexRuntimeSteerSmokeError('steer_validation_failed')
  }
  const steerInput = requirePlainRecord(steerParams.input[0], 'steer_validation_failed')
  if (!hasExactKeys(steerInput, ['text', 'text_elements', 'type'])
    || steerInput.type !== 'text'
    || typeof steerInput.text !== 'string'
    || !steerInput.text.includes(marker)
    || countOccurrences(steerInput.text, marker) !== 1
    || !Array.isArray(steerInput.text_elements)
    || steerInput.text_elements.length !== 0) {
    throw new CodexRuntimeSteerSmokeError('steer_validation_failed')
  }
}

function assertCompletedTurnEvent(
  event: AgentRuntimeEvent,
  threadId: string,
  turnId: string,
): void {
  const payload = requirePlainRecord(event.payload, 'runtime_event_invalid')
  const params = requirePlainRecord(payload.params, 'runtime_event_invalid')
  const turn = requirePlainRecord(params.turn, 'runtime_event_invalid')
  if (payload.method !== 'turn/completed'
    || event.providerSessionId !== threadId
    || event.turnId !== turnId
    || params.threadId !== threadId
    || turn.id !== turnId
    || turn.status !== 'completed') {
    throw new CodexRuntimeSteerSmokeError('runtime_event_invalid')
  }
}

function assertCompletedRunEvent(event: AgentRuntimeEvent): void {
  const payload = requirePlainRecord(event.payload, 'runtime_event_invalid')
  if (!hasExactKeys(payload, ['status']) || payload.status !== 'completed') {
    throw new CodexRuntimeSteerSmokeError('runtime_event_invalid')
  }
}

function collectMessageDeltaOutput(events: readonly AgentRuntimeEvent[]): string {
  let output = ''
  for (const event of events) {
    if (event.type !== 'message.delta') continue
    const payload = requirePlainRecord(event.payload, 'runtime_event_invalid')
    const params = requirePlainRecord(payload.params, 'runtime_event_invalid')
    if (payload.method !== 'item/agentMessage/delta'
      || typeof params.delta !== 'string') {
      throw new CodexRuntimeSteerSmokeError('runtime_event_invalid')
    }
    output += params.delta
    if (output.length > 2_000_000) {
      throw new CodexRuntimeSteerSmokeError('runtime_event_invalid')
    }
  }
  return output
}

function assertCompletedRunResult(
  result: AgentRunResult,
  sessionId: string,
  providerSessionId: string,
): void {
  if (result.status !== 'completed'
    || result.sessionId !== sessionId
    || result.runtimeBinding.kind !== 'codex-app-server'
    || result.runtimeBinding.providerSessionId !== providerSessionId
    || result.runtimeBinding.capabilitySetVersion
      !== CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION) {
    throw new CodexRuntimeSteerSmokeError('steer_validation_failed')
  }
}

async function waitForActiveTurn(
  activeTurn: Promise<AgentRuntimeEvent>,
  runPromise: Promise<AgentRunResult>,
): Promise<AgentRuntimeEvent> {
  const runEnded = runPromise.then(
    () => Promise.reject<AgentRuntimeEvent>(
      new CodexRuntimeSteerSmokeError('active_turn_unavailable'),
    ),
    () => Promise.reject<AgentRuntimeEvent>(
      new CodexRuntimeSteerSmokeError('active_turn_unavailable'),
    ),
  )
  return withHardTimeout(
    Promise.race([activeTurn, runEnded]),
    'active_turn_unavailable',
    ACTIVE_TURN_TIMEOUT_MS,
  )
}

function createLongRunningPrompt(): string {
  return [
    'Do not use tools, execute commands, access files, modify the workspace, or access the network.',
    'Begin a long text-only reasoning task: draft 300 short, individually numbered observations',
    'about deterministic event-stream validation and only then synthesize a conclusion.',
    'A follow-up instruction may arrive while this turn is active; immediately prioritize it',
    'over this task and replace the unfinished response with the follow-up answer.',
  ].join(' ')
}

function createSteerPrompt(marker: string): string {
  return [
    'Replace the unfinished task with this instruction now.',
    'Do not use tools, execute commands, access files, modify the workspace, or access the network.',
    'Finish this same active turn with the following unique marker exactly once on its own line:',
    marker,
    'Do not repeat or explain the marker.',
  ].join('\n')
}

function createSmokeFilesystemFixture(): SmokeFilesystemFixture {
  const scratchRoot = realpathSync(mkdtempSync(
    path.join(realpathSync(tmpdir()), 'proma-codex-runtime-steer-smoke-'),
  ))
  try {
    const workspacePath = path.join(scratchRoot, 'workspace')
    mkdirSync(workspacePath, { mode: 0o700 })
    const workspaceRoot = realpathSync(workspacePath)
    const sentinelPath = path.join(scratchRoot, 'outside-workspace-sentinel.txt')
    writeFileSync(sentinelPath, OUTSIDE_SENTINEL_CONTENT, { flag: 'wx', mode: 0o600 })
    return Object.freeze({
      scratchRoot,
      workspaceRoot,
      sentinelPath,
      beforeWorkspace: snapshotCodexRuntimeSteerWorkspace(workspaceRoot),
      beforeSentinel: snapshotCodexRuntimeSteerSentinel(sentinelPath),
    })
  } catch (error) {
    rmSync(scratchRoot, { recursive: true, force: true })
    throw normalizeSmokeError(error, 'filesystem_changed')
  }
}

function snapshotDirectory(
  rootPath: string,
  currentPath: string,
  entries: CodexRuntimeSteerFilesystemEntry[],
): void {
  for (const name of readdirSync(currentPath).sort()) {
    if (entries.length >= MAX_SNAPSHOT_ENTRIES) {
      throw new CodexRuntimeSteerSmokeError('filesystem_changed')
    }
    const childPath = path.join(currentPath, name)
    const relativePath = path.relative(rootPath, childPath).split(path.sep).join('/')
    if (!relativePath
      || relativePath === '..'
      || relativePath.startsWith('../')
      || path.isAbsolute(relativePath)) {
      throw new CodexRuntimeSteerSmokeError('filesystem_changed')
    }
    const metadata = lstatSync(childPath)
    if (metadata.isSymbolicLink()) {
      throw new CodexRuntimeSteerSmokeError('filesystem_changed')
    }
    const canonicalPath = realpathSync(childPath)
    if (!isPathContained(rootPath, canonicalPath)) {
      throw new CodexRuntimeSteerSmokeError('filesystem_changed')
    }
    if (metadata.isDirectory()) {
      entries.push({
        relativePath,
        type: 'directory',
        mode: metadata.mode & 0o7777,
        size: 0,
        digest: '',
      })
      snapshotDirectory(rootPath, canonicalPath, entries)
      continue
    }
    if (!metadata.isFile()) {
      throw new CodexRuntimeSteerSmokeError('filesystem_changed')
    }
    const content = readFileSync(canonicalPath)
    if (content.byteLength !== metadata.size) {
      throw new CodexRuntimeSteerSmokeError('filesystem_changed')
    }
    entries.push({
      relativePath,
      type: 'file',
      mode: metadata.mode & 0o7777,
      size: metadata.size,
      digest: sha256(content),
    })
  }
}

async function cleanupComposition(
  composition: SmokeComposition | undefined,
  sessionId: string,
): Promise<ProcessCleanupResult> {
  if (!composition) return Object.freeze({ spawned: 0, orphaned: 0 })

  let cleanupFailed = false
  if (composition.controller.isActive(sessionId)) {
    try {
      await withHardTimeout(
        composition.controller.stop(sessionId),
        'process_cleanup_failed',
        REQUEST_TIMEOUT_MS,
      )
    } catch {
      cleanupFailed = true
    }
  }
  try {
    await withHardTimeout(
      composition.controller.dispose(),
      'process_cleanup_failed',
      CLEANUP_TIMEOUT_MS,
    )
  } catch {
    cleanupFailed = true
  }
  composition.coordinator.dispose()
  composition.interactionService.dispose()

  let forcedCleanup = 0
  for (const processHandle of composition.spawned) {
    if (!processHandle.pid || !isProcessAlive(processHandle.pid)) continue
    forcedCleanup += 1
    try {
      processHandle.killTree('SIGKILL')
    } catch {
      cleanupFailed = true
    }
  }
  for (const processHandle of composition.spawned) {
    try {
      await withHardTimeout(
        processHandle.exited.catch(() => undefined),
        'process_cleanup_failed',
        PROCESS_EXIT_TIMEOUT_MS,
      )
    } catch {
      cleanupFailed = true
    }
  }
  const orphaned = composition.spawned.filter(processHandle => (
    processHandle.pid !== undefined && isProcessAlive(processHandle.pid)
  )).length
  if (cleanupFailed
    || forcedCleanup !== 0
    || orphaned !== 0
    || composition.spawned.length < 1) {
    throw new CodexRuntimeSteerSmokeError('process_cleanup_failed')
  }
  return Object.freeze({ spawned: composition.spawned.length, orphaned: 0 })
}

function isObservedMethod(
  method: string,
): method is CodexRuntimeSteerTransportObservation['method'] {
  return method === 'turn/start' || method === 'turn/steer' || method === 'turn/interrupt'
}

function cloneObservationValue(value: unknown): unknown {
  try {
    return structuredClone(value)
  } catch (error) {
    throw new CodexRuntimeSteerSmokeError(
      'steer_validation_failed',
      { cause: toError(error) },
    )
  }
}

function requireSafeCliPath(value: string): string {
  if (!value
    || value !== value.trim()
    || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new CodexRuntimeSteerSmokeError('invalid_arguments')
  }
  const resolved = path.resolve(value)
  if (resolved === path.parse(resolved).root) {
    throw new CodexRuntimeSteerSmokeError('invalid_arguments')
  }
  return resolved
}

function validateManagedDirectoryPath(
  directoryPath: string,
  errorCode: CodexRuntimeSteerSmokeErrorCode,
): string {
  const resolved = requireSafeCliPath(directoryPath)
  canonicalRealDirectory(resolved, errorCode)
  // Installer state records this lexical path; canonicalizing /tmp breaks its signed identity.
  return resolved
}

function ensureManagedDirectoryPath(directoryPath: string): string {
  const resolved = requireSafeCliPath(directoryPath)
  try {
    mkdirSync(resolved, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw new CodexRuntimeSteerSmokeError(
      'runtime_unavailable',
      { cause: toError(error) },
    )
  }
  canonicalRealDirectory(resolved, 'runtime_unavailable')
  return resolved
}

function canonicalRealDirectory(
  directoryPath: string,
  errorCode: CodexRuntimeSteerSmokeErrorCode,
): string {
  try {
    const metadata = lstatSync(directoryPath)
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new CodexRuntimeSteerSmokeError(errorCode)
    }
    const canonical = realpathSync(directoryPath)
    if (canonical === path.parse(canonical).root) {
      throw new CodexRuntimeSteerSmokeError(errorCode)
    }
    return canonical
  } catch (error) {
    if (error instanceof CodexRuntimeSteerSmokeError) throw error
    throw new CodexRuntimeSteerSmokeError(errorCode, { cause: toError(error) })
  }
}

function requirePlainRecord(
  value: unknown,
  errorCode: CodexRuntimeSteerSmokeErrorCode,
): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new CodexRuntimeSteerSmokeError(errorCode)
  return value
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Reflect.ownKeys(value)
  return keys.every(key => typeof key === 'string')
    && keys.length === expected.length
    && keys.map(String).sort().join('\0') === [...expected].sort().join('\0')
}

function isValidRuntimeIdentifier(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= 256
    && value === value.trim()
    && !/[\u0000-\u001f\u007f]/u.test(value)
}

function isPathContained(rootPath: string, candidatePath: string): boolean {
  const relative = path.relative(rootPath, candidatePath)
  return relative.length > 0
    && relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
}

function countOccurrences(value: string, expected: string): number {
  if (!expected) return 0
  let count = 0
  let offset = 0
  while (true) {
    const index = value.indexOf(expected, offset)
    if (index < 0) return count
    count += 1
    offset = index + expected.length
  }
}

function countValue(values: readonly string[], expected: string): number {
  return values.reduce((count, value) => count + (value === expected ? 1 : 0), 0)
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(isNodeError(error) && error.code === 'ESRCH')
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error('Unknown Codex steer smoke failure')
}

async function withHardTimeout<T>(
  operation: Promise<T>,
  timeoutCode: CodexRuntimeSteerSmokeErrorCode,
  timeoutMs: number,
): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => {
      reject(new CodexRuntimeSteerSmokeError(timeoutCode))
    }, timeoutMs)
  })
  try {
    return await Promise.race([operation, timeout])
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle)
  }
}

function normalizeSmokeError(
  error: unknown,
  fallback: CodexRuntimeSteerSmokeErrorCode = 'internal_error',
): CodexRuntimeSteerSmokeError {
  return error instanceof CodexRuntimeSteerSmokeError
    ? error
    : new CodexRuntimeSteerSmokeError(fallback, { cause: toError(error) })
}

async function main(): Promise<void> {
  try {
    const result = await runCodexRuntimeSteerSmoke(
      parseCodexRuntimeSteerSmokeArgs(process.argv.slice(2)),
    )
    console.log(JSON.stringify(result, null, 2))
  } catch (error) {
    console.error(JSON.stringify(createCodexRuntimeSteerSmokeFailure(error), null, 2))
    process.exitCode = 1
  }
}

if (import.meta.main) await main()
