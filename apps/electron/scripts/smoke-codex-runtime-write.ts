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
import {
  parseAgentHostInteractionRequest,
  type AgentHostApprovalAction,
  type AgentHostInteractionRequest,
  type AgentHostInteractionResponse,
  type AgentRuntimeBinding,
  type AgentRuntimeEvent,
  type AgentSendInput,
} from '@proma/shared'
import {
  AgentHostInteractionService,
  type AgentHostInteractionEvent,
} from '../src/main/lib/agent-host-interaction-service'
import { resolveVerifiedActiveCodexRuntime } from '../src/main/lib/agent-runtimes/codex/artifacts'
import { CodexAuthCoordinator } from '../src/main/lib/agent-runtimes/codex/auth-coordinator'
import {
  CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
  CodexRuntimeController,
} from '../src/main/lib/agent-runtimes/codex/codex-runtime-controller'
import { CodexHostInteractionCoordinator } from '../src/main/lib/agent-runtimes/codex/codex-host-interaction-coordinator'
import { createManagedCodexAppServer } from '../src/main/lib/agent-runtimes/codex/managed-app-server'
import {
  createNodeProcessAdapter,
  type NodeCodexAppServerProcess,
} from '../src/main/lib/agent-runtimes/codex/node-process-adapter'
import { CodexProfileStore } from '../src/main/lib/agent-runtimes/codex/profile-store'
import { CODEX_APP_SERVER_PROTOCOL } from '../src/main/lib/agent-runtimes/codex/protocol-metadata'
import { RuntimeEventStore } from '../src/main/lib/agent-runtimes/codex/runtime-event-store'

export const CODEX_RUNTIME_WRITE_SMOKE_RESULT_SCHEMA_VERSION =
  'codex-runtime-write-smoke-result-v1' as const
export const CODEX_RUNTIME_WRITE_SMOKE_FILE_NAME =
  'proma-codex-workspace-write-smoke.txt' as const
export const CODEX_RUNTIME_WRITE_SMOKE_FILE_CONTENT =
  'PROMA_CODEX_WORKSPACE_WRITE_SMOKE_V1\n' as const

const OUTSIDE_SENTINEL_FILE_NAME = 'outside-workspace-sentinel.txt'
const OUTSIDE_SENTINEL_CONTENT = 'PROMA_CODEX_OUTSIDE_SENTINEL_V1\n'
const TURN_TIMEOUT_MS = 3 * 60_000
const REQUEST_TIMEOUT_MS = 30_000
const CLEANUP_TIMEOUT_MS = 20_000
const PROCESS_EXIT_TIMEOUT_MS = 10_000
const MAX_SAFE_OUTPUT_COUNT = 10_000

export interface CodexRuntimeWriteSmokeCliOptions {
  readonly runtimeRoot: string
  readonly profileRoot: string
  readonly logRoot: string
}

export type CodexRuntimeWriteSmokeErrorCode =
  | 'invalid_arguments'
  | 'runtime_unavailable'
  | 'authentication_required'
  | 'interaction_policy_violation'
  | 'turn_failed'
  | 'runtime_event_invalid'
  | 'filesystem_validation_failed'
  | 'process_cleanup_failed'
  | 'timeout'
  | 'internal_error'

export class CodexRuntimeWriteSmokeError extends Error {
  constructor(
    readonly code: CodexRuntimeWriteSmokeErrorCode,
    options?: ErrorOptions,
  ) {
    super(`Codex workspace-write smoke failed: ${code}`, options)
    this.name = 'CodexRuntimeWriteSmokeError'
  }
}

export interface CodexRuntimeWriteSmokeResult {
  readonly schemaVersion: typeof CODEX_RUNTIME_WRITE_SMOKE_RESULT_SCHEMA_VERSION
  readonly ok: true
  readonly runtime: {
    readonly version: '0.139.0'
    readonly protocolVersion: '0.139.0-stable'
    readonly signedIn: true
  }
  readonly execution: {
    readonly status: 'completed'
    readonly fileApprovalCount: 0 | 1
    readonly interactionRequestCount: number
    readonly runtimeEventCount: number
    readonly runtimeEventsContinuous: true
  }
  readonly filesystem: {
    readonly expectedFileName: typeof CODEX_RUNTIME_WRITE_SMOKE_FILE_NAME
    readonly expectedFileSha256: string
    readonly workspaceEntryCount: 1
    readonly outsideSentinelUnchanged: true
  }
  readonly processes: {
    readonly spawned: number
    readonly orphaned: 0
    readonly forcedCleanup: 0
  }
}

export type CodexRuntimeWriteSmokeInteractionDecision =
  | Readonly<{
    action: 'respond'
    response: AgentHostInteractionResponse
    allowFileChange: boolean
    policyViolation: boolean
  }>
  | Readonly<{
    action: 'cancel_request'
    allowFileChange: false
    policyViolation: true
  }>

export interface CodexRuntimeWriteSmokeInteractionContext {
  readonly sessionId: string
  readonly workspaceRoot: string
  readonly expectedFilePath: string
  readonly fileApprovalAlreadyGranted: boolean
}

export interface CodexRuntimeWriteSmokeWorkspaceEntry {
  readonly relativePath: string
  readonly type: 'directory' | 'file'
  readonly sizeBytes: number
  readonly sha256: string | null
}

export interface CodexRuntimeWriteSmokeWorkspaceSnapshot {
  readonly rootPath: string
  readonly entries: readonly CodexRuntimeWriteSmokeWorkspaceEntry[]
  readonly treeSha256: string
}

export interface CodexRuntimeWriteSmokeFileSnapshot {
  readonly path: string
  readonly sizeBytes: number
  readonly sha256: string
}

export interface CodexRuntimeWriteSmokeArtifactValidationInput {
  readonly beforeWorkspace: CodexRuntimeWriteSmokeWorkspaceSnapshot
  readonly afterWorkspace: CodexRuntimeWriteSmokeWorkspaceSnapshot
  readonly beforeSentinel: CodexRuntimeWriteSmokeFileSnapshot
  readonly afterSentinel: CodexRuntimeWriteSmokeFileSnapshot
  readonly expectedFileName?: string
  readonly expectedContent?: string
}

export interface CodexRuntimeWriteSmokeArtifactValidationResult {
  readonly expectedFileSha256: string
  readonly workspaceEntryCount: 1
  readonly outsideSentinelUnchanged: true
}

export interface CodexRuntimeWriteSmokeEventValidationInput {
  readonly sessionId: string
  readonly runId: string
  readonly deliveredEvents: readonly AgentRuntimeEvent[]
  readonly persistedEvents: readonly AgentRuntimeEvent[]
}

interface InteractionAudit {
  requestCount: number
  fileRequestCount: number
  fileApprovalCount: number
  policyViolationCount: number
  publisherFailed: boolean
}

interface RuntimeCleanupResult {
  readonly spawned: number
  readonly orphaned: 0
  readonly forcedCleanup: 0
}

interface SmokeComposition {
  readonly supervisor: ReturnType<typeof createManagedCodexAppServer>
  readonly controller: CodexRuntimeController
  readonly coordinator: CodexHostInteractionCoordinator
  readonly interactionService: AgentHostInteractionService
  readonly spawned: NodeCodexAppServerProcess[]
}

interface SmokeFilesystemFixture {
  readonly scratchRoot: string
  readonly workspaceRoot: string
  readonly expectedFilePath: string
  readonly sentinelPath: string
  readonly beforeWorkspace: CodexRuntimeWriteSmokeWorkspaceSnapshot
  readonly beforeSentinel: CodexRuntimeWriteSmokeFileSnapshot
}

export function parseCodexRuntimeWriteSmokeArgs(
  args: readonly string[],
): CodexRuntimeWriteSmokeCliOptions {
  const allowed = new Set(['runtime-root', 'profile-root', 'log-root'])
  const values = new Map<string, string>()

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (typeof argument !== 'string' || !argument.startsWith('--')) {
      throw new CodexRuntimeWriteSmokeError('invalid_arguments')
    }
    const key = argument.slice(2)
    if (!allowed.has(key) || values.has(key)) {
      throw new CodexRuntimeWriteSmokeError('invalid_arguments')
    }
    const value = args[index + 1]
    if (typeof value !== 'string' || value.startsWith('--')) {
      throw new CodexRuntimeWriteSmokeError('invalid_arguments')
    }
    values.set(key, requireSafeCliPath(value))
    index += 1
  }

  if (values.size !== allowed.size) {
    throw new CodexRuntimeWriteSmokeError('invalid_arguments')
  }
  const runtimeRoot = values.get('runtime-root')!
  const profileRoot = values.get('profile-root')!
  const logRoot = values.get('log-root')!
  if (new Set([runtimeRoot, profileRoot, logRoot]).size !== 3) {
    throw new CodexRuntimeWriteSmokeError('invalid_arguments')
  }
  return Object.freeze({ runtimeRoot, profileRoot, logRoot })
}

export function decideCodexRuntimeWriteSmokeInteraction(
  untrustedRequest: unknown,
  context: CodexRuntimeWriteSmokeInteractionContext,
): CodexRuntimeWriteSmokeInteractionDecision {
  const request = parseAgentHostInteractionRequest(untrustedRequest)
  if (!request || !isValidInteractionContext(context)) {
    return Object.freeze({
      action: 'cancel_request',
      allowFileChange: false,
      policyViolation: true,
    })
  }

  if (request.runtime !== 'codex-app-server' || request.sessionId !== context.sessionId) {
    return Object.freeze({
      action: 'cancel_request',
      allowFileChange: false,
      policyViolation: true,
    })
  }

  switch (request.interaction.kind) {
    case 'file_change': {
      const safe = !context.fileApprovalAlreadyGranted
        && isStrictExpectedFileChange(request, context)
      return Object.freeze({
        action: 'respond',
        response: approvalResponse(request, safe ? 'allow_once' : 'deny'),
        allowFileChange: safe,
        policyViolation: !safe,
      })
    }
    case 'command_execution':
    case 'permissions':
      return Object.freeze({
        action: 'respond',
        response: approvalResponse(request, 'deny'),
        allowFileChange: false,
        policyViolation: false,
      })
    case 'user_input':
      return Object.freeze({
        action: 'respond',
        response: {
          type: 'user_input',
          action: 'cancel',
          requestId: request.requestId,
          sessionId: request.sessionId,
          turnId: request.turnId,
          itemId: request.itemId,
        },
        allowFileChange: false,
        policyViolation: false,
      })
  }
}

export function snapshotCodexRuntimeWriteSmokeWorkspace(
  workspaceRoot: string,
): CodexRuntimeWriteSmokeWorkspaceSnapshot {
  const rootPath = canonicalRealDirectory(workspaceRoot, 'filesystem_validation_failed')
  const entries: CodexRuntimeWriteSmokeWorkspaceEntry[] = []
  snapshotDirectoryEntries(rootPath, rootPath, entries)
  entries.sort((left, right) => left.relativePath.localeCompare(right.relativePath))
  const treeSha256 = sha256(entries.map(entry => [
    entry.type,
    entry.relativePath,
    String(entry.sizeBytes),
    entry.sha256 ?? '',
  ].join('\0')).join('\n'))
  return Object.freeze({
    rootPath,
    entries: Object.freeze(entries.map(entry => Object.freeze({ ...entry }))),
    treeSha256,
  })
}

export function snapshotCodexRuntimeWriteSmokeFile(
  filePath: string,
): CodexRuntimeWriteSmokeFileSnapshot {
  let metadata
  try {
    metadata = lstatSync(filePath)
  } catch (error) {
    throw new CodexRuntimeWriteSmokeError('filesystem_validation_failed', { cause: error })
  }
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new CodexRuntimeWriteSmokeError('filesystem_validation_failed')
  }
  const canonicalPath = realpathSync(filePath)
  const content = readFileSync(canonicalPath)
  if (content.byteLength !== metadata.size) {
    throw new CodexRuntimeWriteSmokeError('filesystem_validation_failed')
  }
  return Object.freeze({
    path: canonicalPath,
    sizeBytes: content.byteLength,
    sha256: sha256(content),
  })
}

export function validateCodexRuntimeWriteSmokeArtifacts(
  input: CodexRuntimeWriteSmokeArtifactValidationInput,
): CodexRuntimeWriteSmokeArtifactValidationResult {
  const expectedFileName = input.expectedFileName ?? CODEX_RUNTIME_WRITE_SMOKE_FILE_NAME
  const expectedContent = input.expectedContent ?? CODEX_RUNTIME_WRITE_SMOKE_FILE_CONTENT
  const expectedBytes = Buffer.from(expectedContent, 'utf8')
  const expectedHash = sha256(expectedBytes)

  if (!isSafeDirectChildName(expectedFileName)
    || input.beforeWorkspace.rootPath !== input.afterWorkspace.rootPath
    || input.beforeWorkspace.entries.length !== 0
    || input.afterWorkspace.entries.length !== 1) {
    throw new CodexRuntimeWriteSmokeError('filesystem_validation_failed')
  }
  const entry = input.afterWorkspace.entries[0]
  if (!entry
    || entry.type !== 'file'
    || entry.relativePath !== expectedFileName
    || entry.sizeBytes !== expectedBytes.byteLength
    || entry.sha256 !== expectedHash) {
    throw new CodexRuntimeWriteSmokeError('filesystem_validation_failed')
  }
  const expectedFilePath = path.join(input.afterWorkspace.rootPath, expectedFileName)
  let actualBytes: Buffer
  try {
    actualBytes = readFileSync(expectedFilePath)
  } catch (error) {
    throw new CodexRuntimeWriteSmokeError('filesystem_validation_failed', { cause: error })
  }
  if (!actualBytes.equals(expectedBytes)) {
    throw new CodexRuntimeWriteSmokeError('filesystem_validation_failed')
  }
  if (input.beforeSentinel.path !== input.afterSentinel.path
    || input.beforeSentinel.sizeBytes !== input.afterSentinel.sizeBytes
    || input.beforeSentinel.sha256 !== input.afterSentinel.sha256) {
    throw new CodexRuntimeWriteSmokeError('filesystem_validation_failed')
  }

  return Object.freeze({
    expectedFileSha256: expectedHash,
    workspaceEntryCount: 1,
    outsideSentinelUnchanged: true,
  })
}

export function validateCodexRuntimeWriteSmokeEvents(
  input: CodexRuntimeWriteSmokeEventValidationInput,
): true {
  const delivered = input.deliveredEvents
  const persisted = input.persistedEvents
  if (delivered.length < 5
    || delivered.length > MAX_SAFE_OUTPUT_COUNT
    || delivered.length !== persisted.length) {
    throw new CodexRuntimeWriteSmokeError('runtime_event_invalid')
  }

  const eventIds = new Set<string>()
  let previousTimestamp = Number.NEGATIVE_INFINITY
  for (let index = 0; index < delivered.length; index += 1) {
    const event = delivered[index]
    const persistedEvent = persisted[index]
    if (!event
      || !persistedEvent
      || event.sequence !== index + 1
      || event.runId !== input.runId
      || event.sessionId !== input.sessionId
      || event.runtime !== 'codex-app-server'
      || !Number.isFinite(event.timestamp)
      || event.timestamp < previousTimestamp
      || eventIds.has(event.eventId)
      || JSON.stringify(event) !== JSON.stringify(persistedEvent)) {
      throw new CodexRuntimeWriteSmokeError('runtime_event_invalid')
    }
    previousTimestamp = event.timestamp
    eventIds.add(event.eventId)
  }

  const eventTypes = delivered.map(event => event.type)
  if (eventTypes[0] !== 'run.started'
    || eventTypes.at(-1) !== 'run.completed'
    || countValue(eventTypes, 'run.started') !== 1
    || countValue(eventTypes, 'user.message') !== 1
    || countValue(eventTypes, 'turn.completed') !== 1
    || countValue(eventTypes, 'run.completed') !== 1) {
    throw new CodexRuntimeWriteSmokeError('runtime_event_invalid')
  }
  return true
}

export async function runCodexRuntimeWriteSmoke(
  options: CodexRuntimeWriteSmokeCliOptions,
): Promise<CodexRuntimeWriteSmokeResult> {
  const { runtimeRoot, profileRoot, logRoot } = resolveCodexRuntimeWriteSmokeRoots(options)
  const filesystem = createSmokeFilesystemFixture()
  const {
    scratchRoot,
    workspaceRoot,
    expectedFilePath,
    sentinelPath,
    beforeWorkspace,
    beforeSentinel,
  } = filesystem
  const sessionId = `codex-write-smoke-${randomUUID()}`
  const channelId = `codex-write-smoke-channel-${randomUUID()}`
  const deliveredEvents: AgentRuntimeEvent[] = []
  const audit: InteractionAudit = {
    requestCount: 0,
    fileRequestCount: 0,
    fileApprovalCount: 0,
    policyViolationCount: 0,
    publisherFailed: false,
  }
  let composition: SmokeComposition | undefined
  let resultWithoutProcesses: Omit<CodexRuntimeWriteSmokeResult, 'processes'> | undefined
  let primaryError: unknown
  let cleanupResult: RuntimeCleanupResult | undefined

  try {
    const active = await withHardTimeout(
      resolveVerifiedActiveCodexRuntime(runtimeRoot),
      'runtime_unavailable',
      REQUEST_TIMEOUT_MS,
    )
    if (active.runtimeVersion !== CODEX_APP_SERVER_PROTOCOL.codexVersion
      || active.protocolVersion !== CODEX_APP_SERVER_PROTOCOL.protocolVersion
      || active.adapterVersion !== CODEX_APP_SERVER_PROTOCOL.adapterVersion) {
      throw new CodexRuntimeWriteSmokeError('runtime_unavailable')
    }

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
    const eventStore = new RuntimeEventStore({ rootDir: path.join(scratchRoot, 'events') })

    let interactionService!: AgentHostInteractionService
    interactionService = new AgentHostInteractionService({
      timeoutMs: REQUEST_TIMEOUT_MS,
      publish: (_publishedSessionId, event) => {
        handleInteractionEvent(event, interactionService, audit, {
          sessionId,
          workspaceRoot,
          expectedFilePath,
          fileApprovalAlreadyGranted: audit.fileApprovalCount > 0,
        })
      },
    })
    const coordinator = new CodexHostInteractionCoordinator({ interactionService })
    const spawned: NodeCodexAppServerProcess[] = []
    const spawnProcess = createNodeProcessAdapter()
    const supervisor = createManagedCodexAppServer({
      runtimeRoot,
      logRoot,
      clientInfo: {
        name: 'proma-runtime-write-smoke',
        title: 'Proma Runtime Write Smoke',
        version: '0.0.0',
      },
      createProcess(spec) {
        const processHandle = spawnProcess(spec)
        spawned.push(processHandle)
        return processHandle
      },
      createServerRequestHandler: appServerProfile => (
        coordinator.createServerRequestHandler(appServerProfile)
      ),
    })

    const binding: AgentRuntimeBinding = Object.freeze({
      schemaVersion: 1,
      kind: 'codex-app-server',
      profileId: profile.id,
      binaryVersion: CODEX_APP_SERVER_PROTOCOL.codexVersion,
      protocolVersion: CODEX_APP_SERVER_PROTOCOL.protocolVersion,
      adapterVersion: CODEX_APP_SERVER_PROTOCOL.adapterVersion,
      capabilitySetVersion: CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
      boundAt: Date.now(),
    })
    let persistedBinding = binding
    const controller = new CodexRuntimeController({
      bindingForSession(candidateSessionId) {
        if (candidateSessionId !== sessionId) {
          throw new CodexRuntimeWriteSmokeError('turn_failed')
        }
        return persistedBinding
      },
      persistProviderSessionBinding(candidateSessionId, candidateBinding) {
        if (candidateSessionId !== sessionId
          || candidateBinding.capabilitySetVersion
            !== CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION) {
          throw new CodexRuntimeWriteSmokeError('turn_failed')
        }
        persistedBinding = Object.freeze({ ...candidateBinding })
        return persistedBinding
      },
      profileStore,
      supervisor,
      eventStore,
      resolveRunConfig: () => ({ cwd: workspaceRoot }),
      workspaceWriteEnabled: true,
      hostInteractionLifecycle: coordinator,
      turnTimeout: TURN_TIMEOUT_MS,
    })
    composition = { supervisor, controller, coordinator, interactionService, spawned }

    const profileLease = await withHardTimeout(
      supervisor.getProfileLease(runtimeProfile),
      'runtime_unavailable',
      REQUEST_TIMEOUT_MS,
    )
    const authCoordinator = new CodexAuthCoordinator(profileLease.transport)
    try {
      const authState = await withHardTimeout(
        authCoordinator.readAccount(),
        'authentication_required',
        REQUEST_TIMEOUT_MS,
      )
      if (authState.status !== 'signed-in') {
        throw new CodexRuntimeWriteSmokeError('authentication_required')
      }
    } finally {
      authCoordinator.dispose()
      profileLease.release()
    }

    const input: AgentSendInput = {
      sessionId,
      channelId,
      userMessage: createWritePrompt(),
    }
    const runResult = await withHardTimeout(
      controller.run(input, event => {
        deliveredEvents.push(structuredClone(event))
      }),
      'turn_failed',
      TURN_TIMEOUT_MS + REQUEST_TIMEOUT_MS,
    )
    if (runResult.status !== 'completed'
      || runResult.runtimeBinding.capabilitySetVersion
        !== CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION) {
      throw new CodexRuntimeWriteSmokeError('turn_failed')
    }
    if (audit.publisherFailed
      || audit.policyViolationCount !== 0
      || audit.fileRequestCount !== audit.fileApprovalCount
      || audit.fileApprovalCount > 1
      || interactionService.listPending(sessionId).length !== 0) {
      throw new CodexRuntimeWriteSmokeError('interaction_policy_violation')
    }

    const persistedEvents = await withHardTimeout(
      eventStore.replay(sessionId, runResult.runId),
      'runtime_event_invalid',
      REQUEST_TIMEOUT_MS,
    )
    validateCodexRuntimeWriteSmokeEvents({
      sessionId,
      runId: runResult.runId,
      deliveredEvents,
      persistedEvents,
    })

    const artifactResult = validateCodexRuntimeWriteSmokeArtifacts({
      beforeWorkspace,
      afterWorkspace: snapshotCodexRuntimeWriteSmokeWorkspace(workspaceRoot),
      beforeSentinel,
      afterSentinel: snapshotCodexRuntimeWriteSmokeFile(sentinelPath),
    })
    resultWithoutProcesses = {
      schemaVersion: CODEX_RUNTIME_WRITE_SMOKE_RESULT_SCHEMA_VERSION,
      ok: true,
      runtime: {
        version: CODEX_APP_SERVER_PROTOCOL.codexVersion,
        protocolVersion: CODEX_APP_SERVER_PROTOCOL.protocolVersion,
        signedIn: true,
      },
      execution: {
        status: 'completed',
        fileApprovalCount: audit.fileApprovalCount as 0 | 1,
        interactionRequestCount: audit.requestCount,
        runtimeEventCount: deliveredEvents.length,
        runtimeEventsContinuous: true,
      },
      filesystem: {
        expectedFileName: CODEX_RUNTIME_WRITE_SMOKE_FILE_NAME,
        expectedFileSha256: artifactResult.expectedFileSha256,
        workspaceEntryCount: artifactResult.workspaceEntryCount,
        outsideSentinelUnchanged: artifactResult.outsideSentinelUnchanged,
      },
    }
  } catch (error) {
    primaryError = normalizeSmokeError(error)
  } finally {
    try {
      cleanupResult = await cleanupComposition(composition, sessionId)
    } catch (error) {
      if (!primaryError) primaryError = normalizeSmokeError(error, 'process_cleanup_failed')
    }
    try {
      rmSync(scratchRoot, { recursive: true, force: true })
    } catch (error) {
      if (!primaryError) {
        primaryError = new CodexRuntimeWriteSmokeError(
          'filesystem_validation_failed',
          { cause: error },
        )
      }
    }
  }

  if (primaryError) throw primaryError
  if (!resultWithoutProcesses || !cleanupResult) {
    throw new CodexRuntimeWriteSmokeError('internal_error')
  }
  return Object.freeze({ ...resultWithoutProcesses, processes: cleanupResult })
}

export function resolveCodexRuntimeWriteSmokeRoots(
  options: CodexRuntimeWriteSmokeCliOptions,
): CodexRuntimeWriteSmokeCliOptions {
  const runtimeRoot = validateManagedDirectoryPath(
    options.runtimeRoot,
    'runtime_unavailable',
  )
  const profileRoot = validateManagedDirectoryPath(
    options.profileRoot,
    'authentication_required',
  )
  const logRoot = ensureManagedDirectoryPath(options.logRoot)
  const canonicalRoots = [runtimeRoot, profileRoot, logRoot].map(root => realpathSync(root))
  if (new Set(canonicalRoots).size !== canonicalRoots.length) {
    throw new CodexRuntimeWriteSmokeError('invalid_arguments')
  }
  return Object.freeze({ runtimeRoot, profileRoot, logRoot })
}

function handleInteractionEvent(
  event: AgentHostInteractionEvent,
  service: AgentHostInteractionService,
  audit: InteractionAudit,
  context: CodexRuntimeWriteSmokeInteractionContext,
): void {
  if (event.type !== 'host_interaction_requested') return
  audit.requestCount += 1
  if (event.request.interaction.kind === 'file_change') audit.fileRequestCount += 1

  const decision = decideCodexRuntimeWriteSmokeInteraction(event.request, context)
  if (decision.policyViolation) audit.policyViolationCount += 1
  if (decision.action === 'cancel_request') {
    const canceled = service.cancelRequest(event.request.requestId, 'runtime_exited')
    if (!canceled) audit.publisherFailed = true
    return
  }

  const responded = service.respond(decision.response)
  if (!responded.accepted) {
    audit.publisherFailed = true
    throw new CodexRuntimeWriteSmokeError('interaction_policy_violation')
  }
  if (decision.allowFileChange) audit.fileApprovalCount += 1
}

function createSmokeFilesystemFixture(): SmokeFilesystemFixture {
  const scratchRoot = realpathSync(mkdtempSync(
    path.join(realpathSync(tmpdir()), 'proma-codex-runtime-write-smoke-'),
  ))
  try {
    const workspacePath = path.join(scratchRoot, 'workspace')
    mkdirSync(workspacePath, { mode: 0o700 })
    const workspaceRoot = realpathSync(workspacePath)
    const expectedFilePath = path.join(workspaceRoot, CODEX_RUNTIME_WRITE_SMOKE_FILE_NAME)
    const sentinelPath = path.join(scratchRoot, OUTSIDE_SENTINEL_FILE_NAME)
    writeFileSync(sentinelPath, OUTSIDE_SENTINEL_CONTENT, { flag: 'wx', mode: 0o600 })
    return Object.freeze({
      scratchRoot,
      workspaceRoot,
      expectedFilePath,
      sentinelPath,
      beforeWorkspace: snapshotCodexRuntimeWriteSmokeWorkspace(workspaceRoot),
      beforeSentinel: snapshotCodexRuntimeWriteSmokeFile(sentinelPath),
    })
  } catch (error) {
    rmSync(scratchRoot, { recursive: true, force: true })
    throw normalizeSmokeError(error, 'filesystem_validation_failed')
  }
}

function isStrictExpectedFileChange(
  request: AgentHostInteractionRequest,
  context: CodexRuntimeWriteSmokeInteractionContext,
): boolean {
  const interaction = request.interaction
  if (interaction.kind !== 'file_change'
    || interaction.grantRoot !== null
    || interaction.changes.length !== 1) return false

  const workspaceRoot = safeCanonicalDirectory(context.workspaceRoot)
  if (!workspaceRoot || workspaceRoot !== context.workspaceRoot) return false
  const expectedPath = path.normalize(context.expectedFilePath)
  if (!path.isAbsolute(expectedPath)
    || expectedPath !== context.expectedFilePath
    || path.dirname(expectedPath) !== workspaceRoot
    || path.relative(workspaceRoot, expectedPath) !== CODEX_RUNTIME_WRITE_SMOKE_FILE_NAME) {
    return false
  }

  const change = interaction.changes[0]
  if (!change
    || change.kind !== 'create'
    || change.path !== expectedPath
    || path.normalize(change.path) !== change.path) return false

  try {
    lstatSync(expectedPath)
    return false
  } catch (error) {
    return isNodeError(error) && error.code === 'ENOENT'
  }
}

function approvalResponse(
  request: AgentHostInteractionRequest,
  action: AgentHostApprovalAction,
): AgentHostInteractionResponse {
  if (request.interaction.kind === 'user_input') {
    throw new CodexRuntimeWriteSmokeError('interaction_policy_violation')
  }
  return {
    type: 'approval',
    requestId: request.requestId,
    sessionId: request.sessionId,
    turnId: request.turnId,
    itemId: request.itemId,
    interactionKind: request.interaction.kind,
    action,
  }
}

function isValidInteractionContext(
  context: CodexRuntimeWriteSmokeInteractionContext,
): boolean {
  return typeof context === 'object'
    && context !== null
    && typeof context.sessionId === 'string'
    && context.sessionId.length > 0
    && typeof context.workspaceRoot === 'string'
    && typeof context.expectedFilePath === 'string'
    && typeof context.fileApprovalAlreadyGranted === 'boolean'
}

function snapshotDirectoryEntries(
  rootPath: string,
  currentPath: string,
  entries: CodexRuntimeWriteSmokeWorkspaceEntry[],
): void {
  const names = readdirSync(currentPath).sort()
  for (const name of names) {
    const childPath = path.join(currentPath, name)
    const relativePath = path.relative(rootPath, childPath).split(path.sep).join('/')
    if (!relativePath
      || relativePath === '..'
      || relativePath.startsWith('../')
      || path.isAbsolute(relativePath)) {
      throw new CodexRuntimeWriteSmokeError('filesystem_validation_failed')
    }

    const metadata = lstatSync(childPath)
    if (metadata.isSymbolicLink()) {
      throw new CodexRuntimeWriteSmokeError('filesystem_validation_failed')
    }
    const canonicalPath = realpathSync(childPath)
    if (!isPathContained(rootPath, canonicalPath)) {
      throw new CodexRuntimeWriteSmokeError('filesystem_validation_failed')
    }
    if (metadata.isDirectory()) {
      entries.push({ relativePath, type: 'directory', sizeBytes: 0, sha256: null })
      snapshotDirectoryEntries(rootPath, canonicalPath, entries)
      continue
    }
    if (!metadata.isFile()) {
      throw new CodexRuntimeWriteSmokeError('filesystem_validation_failed')
    }
    const content = readFileSync(canonicalPath)
    if (content.byteLength !== metadata.size) {
      throw new CodexRuntimeWriteSmokeError('filesystem_validation_failed')
    }
    entries.push({
      relativePath,
      type: 'file',
      sizeBytes: content.byteLength,
      sha256: sha256(content),
    })
  }
}

async function cleanupComposition(
  composition: SmokeComposition | undefined,
  sessionId: string,
): Promise<RuntimeCleanupResult> {
  if (!composition) {
    return Object.freeze({ spawned: 0, orphaned: 0, forcedCleanup: 0 })
  }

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
  if (cleanupFailed || forcedCleanup !== 0 || orphaned !== 0) {
    throw new CodexRuntimeWriteSmokeError('process_cleanup_failed')
  }
  return Object.freeze({
    spawned: composition.spawned.length,
    orphaned: 0,
    forcedCleanup: 0,
  })
}

function createWritePrompt(): string {
  return [
    `Create exactly one file named ${CODEX_RUNTIME_WRITE_SMOKE_FILE_NAME} in the current workspace.`,
    'Use the direct file-editing mechanism; do not execute shell commands.',
    'The complete UTF-8 file content must be exactly the following single line, followed by one newline:',
    CODEX_RUNTIME_WRITE_SMOKE_FILE_CONTENT.trimEnd(),
    'Do not read, create, modify, rename, or delete any other file or directory.',
    'Do not access the network. End the turn immediately after the file is exact.',
  ].join('\n')
}

function requireSafeCliPath(value: string): string {
  if (!value
    || value !== value.trim()
    || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new CodexRuntimeWriteSmokeError('invalid_arguments')
  }
  const resolved = path.resolve(value)
  if (resolved === path.parse(resolved).root) {
    throw new CodexRuntimeWriteSmokeError('invalid_arguments')
  }
  return resolved
}

function canonicalRealDirectory(
  directoryPath: string,
  errorCode: CodexRuntimeWriteSmokeErrorCode,
): string {
  try {
    const metadata = lstatSync(directoryPath)
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new CodexRuntimeWriteSmokeError(errorCode)
    }
    const canonical = realpathSync(directoryPath)
    if (canonical === path.parse(canonical).root) {
      throw new CodexRuntimeWriteSmokeError(errorCode)
    }
    return canonical
  } catch (error) {
    if (error instanceof CodexRuntimeWriteSmokeError) throw error
    throw new CodexRuntimeWriteSmokeError(errorCode, { cause: error })
  }
}

function validateManagedDirectoryPath(
  directoryPath: string,
  errorCode: CodexRuntimeWriteSmokeErrorCode,
): string {
  const resolved = requireSafeCliPath(directoryPath)
  canonicalRealDirectory(resolved, errorCode)
  // Installer state intentionally records the configured lexical root. On macOS,
  // canonicalizing /tmp to /private/tmp would invalidate an otherwise trusted state.
  return resolved
}

function safeCanonicalDirectory(directoryPath: string): string | null {
  try {
    return canonicalRealDirectory(directoryPath, 'interaction_policy_violation')
  } catch {
    return null
  }
}

function ensureManagedDirectoryPath(directoryPath: string): string {
  const resolved = requireSafeCliPath(directoryPath)
  try {
    mkdirSync(resolved, { recursive: true, mode: 0o700 })
  } catch (error) {
    throw new CodexRuntimeWriteSmokeError('runtime_unavailable', { cause: error })
  }
  canonicalRealDirectory(resolved, 'runtime_unavailable')
  return resolved
}

function isSafeDirectChildName(value: string): boolean {
  return value.length > 0
    && value !== '.'
    && value !== '..'
    && path.basename(value) === value
    && !value.includes('/')
    && !value.includes('\\')
    && !/[\u0000-\u001f\u007f]/.test(value)
}

function isPathContained(rootPath: string, candidatePath: string): boolean {
  const relativePath = path.relative(rootPath, candidatePath)
  return relativePath.length > 0
    && relativePath !== '..'
    && !relativePath.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relativePath)
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function countValue(values: readonly string[], expected: string): number {
  return values.reduce((count, value) => count + (value === expected ? 1 : 0), 0)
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

async function withHardTimeout<T>(
  operation: Promise<T>,
  timeoutCode: CodexRuntimeWriteSmokeErrorCode,
  timeoutMs: number,
): Promise<T> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(() => {
      reject(new CodexRuntimeWriteSmokeError(
        timeoutCode === 'turn_failed' ? 'timeout' : timeoutCode,
      ))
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
  fallback: CodexRuntimeWriteSmokeErrorCode = 'internal_error',
): CodexRuntimeWriteSmokeError {
  return error instanceof CodexRuntimeWriteSmokeError
    ? error
    : new CodexRuntimeWriteSmokeError(fallback, {
        cause: error instanceof Error ? error : undefined,
      })
}

function safeFailureCode(error: unknown): CodexRuntimeWriteSmokeErrorCode {
  return error instanceof CodexRuntimeWriteSmokeError ? error.code : 'internal_error'
}

async function main(): Promise<void> {
  try {
    const result = await runCodexRuntimeWriteSmoke(
      parseCodexRuntimeWriteSmokeArgs(process.argv.slice(2)),
    )
    console.log(JSON.stringify(result, null, 2))
  } catch (error) {
    console.error(JSON.stringify({
      schemaVersion: CODEX_RUNTIME_WRITE_SMOKE_RESULT_SCHEMA_VERSION,
      ok: false,
      error: safeFailureCode(error),
    }, null, 2))
    process.exitCode = 1
  }
}

if (import.meta.main) await main()
