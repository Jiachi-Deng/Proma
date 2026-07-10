import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AgentRuntimeEvent } from '@proma/shared'
import {
  CODEX_RUNTIME_STEER_SMOKE_RESULT_SCHEMA_VERSION,
  CodexRuntimeSteerSmokeError,
  createCodexRuntimeSteerMarker,
  createCodexRuntimeSteerSmokeFailure,
  createCodexRuntimeSteerSmokeResult,
  parseCodexRuntimeSteerSmokeArgs,
  resolveCodexRuntimeSteerSmokeRoots,
  runCodexRuntimeSteerSmoke,
  snapshotCodexRuntimeSteerSentinel,
  snapshotCodexRuntimeSteerWorkspace,
  validateCodexRuntimeSteerEvents,
  validateCodexRuntimeSteerFilesystemUnchanged,
  type CodexRuntimeSteerSmokeErrorCode,
  type CodexRuntimeSteerTransportObservation,
} from './smoke-codex-runtime-steer'

const SESSION_ID = 'session-steer-smoke-test'
const RUN_ID = 'run-steer-smoke-test'
const THREAD_ID = 'thread-steer-smoke-test'
const TURN_ID = 'turn-steer-smoke-test'
const MARKER = 'PROMA_CODEX_STEER_1234567890ABCDEF1234567890ABCDEF_V1'

const temporaryRoots: string[] = []

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('Codex runtime steer smoke CLI', () => {
  test('accepts exactly the three managed roots in any order', () => {
    const root = createTempRoot()
    const runtimeRoot = path.join(root, 'runtime')
    const profileRoot = path.join(root, 'profiles')
    const logRoot = path.join(root, 'logs')

    const parsed = parseCodexRuntimeSteerSmokeArgs([
      '--profile-root', profileRoot,
      '--runtime-root', runtimeRoot,
      '--log-root', logRoot,
    ])

    expect(parsed).toEqual({ runtimeRoot, profileRoot, logRoot })
    expect(Object.isFrozen(parsed)).toBe(true)
  })

  test('rejects unknown, duplicate, missing, aliased, root, and control-character values', () => {
    const root = createTempRoot()
    const valid = [
      '--runtime-root', path.join(root, 'runtime'),
      '--profile-root', path.join(root, 'profiles'),
      '--log-root', path.join(root, 'logs'),
    ]
    const cases: string[][] = [
      [],
      ['runtime'],
      ['--unknown', root, ...valid],
      [...valid, '--runtime-root', path.join(root, 'other-runtime')],
      ['--runtime-root', '--profile-root', root, '--log-root', root],
      ['--runtime-root', '/', '--profile-root', root, '--log-root', root],
      ['--runtime-root', `${root}\nleak`, '--profile-root', root, '--log-root', root],
      ['--runtime-root', ` ${root}`, '--profile-root', root, '--log-root', root],
      [
        '--runtime-root', path.join(root, 'same'),
        '--profile-root', path.join(root, 'same'),
        '--log-root', path.join(root, 'logs'),
      ],
    ]

    for (const args of cases) {
      expectSmokeCode(() => parseCodexRuntimeSteerSmokeArgs(args), 'invalid_arguments')
    }
  })

  test('resolves existing lexical roots, creates logs, and rejects symlink or duplicate roots', () => {
    const root = createTempRoot()
    const runtimeRoot = createDirectory(path.join(root, 'runtime'))
    const profileRoot = createDirectory(path.join(root, 'profiles'))
    const logRoot = path.join(root, 'logs')

    expect(resolveCodexRuntimeSteerSmokeRoots({
      runtimeRoot,
      profileRoot,
      logRoot,
    })).toEqual({ runtimeRoot, profileRoot, logRoot })

    const runtimeLink = path.join(root, 'runtime-link')
    symlinkSync(runtimeRoot, runtimeLink, 'dir')
    expectSmokeCode(() => resolveCodexRuntimeSteerSmokeRoots({
      runtimeRoot: runtimeLink,
      profileRoot,
      logRoot,
    }), 'runtime_unavailable')
    expectSmokeCode(() => resolveCodexRuntimeSteerSmokeRoots({
      runtimeRoot,
      profileRoot: runtimeRoot,
      logRoot,
    }), 'invalid_arguments')
    expectSmokeCode(() => resolveCodexRuntimeSteerSmokeRoots({
      runtimeRoot,
      profileRoot,
      logRoot,
      leakedProfile: 'private-profile',
    } as never), 'invalid_arguments')
  })
})

describe('Codex runtime steer marker', () => {
  test('creates a bounded marker from a UUID without path or profile material', () => {
    expect(createCodexRuntimeSteerMarker(
      '12345678-90ab-4def-8123-4567890abcde',
    )).toBe('PROMA_CODEX_STEER_1234567890AB4DEF81234567890ABCDE_V1')
  })

  test('rejects malformed marker entropy', () => {
    for (const value of ['', 'not-a-uuid', '../profile', '12345678-90ab-0def-0123-4567890abcde']) {
      expectSmokeCode(() => createCodexRuntimeSteerMarker(value), 'internal_error')
    }
  })
})

describe('Codex runtime steer event and transport validation', () => {
  test('accepts one same-turn steer, continuous replay, completion, and split marker output', () => {
    const events = createContinuousEvents()
    expect(validateCodexRuntimeSteerEvents({
      sessionId: SESSION_ID,
      runId: RUN_ID,
      marker: MARKER,
      providerSessionId: THREAD_ID,
      deliveredEvents: events,
      persistedEvents: structuredClone(events),
      observations: validObservations(MARKER),
    })).toEqual({
      runtimeEventCount: events.length,
      markerOccurrenceCount: 1,
      sameThreadAndTurn: true,
    })
  })

  test('rejects sequence gaps, duplicate IDs, replay divergence, and missing completion', () => {
    const gaps = createContinuousEvents().map(event => ({ ...event }))
    gaps[3]!.sequence = 5
    expectInvalidEvents(gaps, structuredClone(gaps), validObservations(MARKER))

    const duplicateIds = createContinuousEvents().map(event => ({ ...event }))
    duplicateIds[2]!.eventId = duplicateIds[1]!.eventId
    expectInvalidEvents(
      duplicateIds,
      structuredClone(duplicateIds),
      validObservations(MARKER),
    )

    const delivered = createContinuousEvents()
    const divergentReplay = structuredClone(delivered)
    divergentReplay[4]!.payload = { changed: true }
    expectInvalidEvents(delivered, divergentReplay, validObservations(MARKER))

    const missingTerminal = createContinuousEvents().slice(0, -1)
    expectInvalidEvents(
      missingTerminal,
      structuredClone(missingTerminal),
      validObservations(MARKER),
    )
  })

  test('rejects cross-thread, cross-turn, failed terminal, and absent or repeated marker output', () => {
    const crossThread = createContinuousEvents().map(event => ({ ...event }))
    crossThread[4]!.providerSessionId = 'thread-other'
    expectInvalidEvents(
      crossThread,
      structuredClone(crossThread),
      validObservations(MARKER),
    )

    const crossTurn = createContinuousEvents().map(event => ({ ...event }))
    crossTurn[5]!.turnId = 'turn-other'
    expectInvalidEvents(
      crossTurn,
      structuredClone(crossTurn),
      validObservations(MARKER),
    )

    const failedTerminal = structuredClone(createContinuousEvents())
    const failedPayload = failedTerminal[6]!.payload as {
      params: { turn: { status: string } }
    }
    failedPayload.params.turn.status = 'failed'
    expectInvalidEvents(
      failedTerminal,
      structuredClone(failedTerminal),
      validObservations(MARKER),
    )

    const missingMarker = createContinuousEvents('NO_STEER_MARKER')
    expectInvalidEvents(
      missingMarker,
      structuredClone(missingMarker),
      validObservations(MARKER),
    )
    const repeatedMarker = createContinuousEvents(`${MARKER}\n${MARKER}`)
    expectInvalidEvents(
      repeatedMarker,
      structuredClone(repeatedMarker),
      validObservations(MARKER),
    )
  })

  test('rejects duplicate steer, interrupt, wrong IDs, and network-enabled turn start', () => {
    const events = createContinuousEvents()
    const duplicateSteer = validObservations(MARKER)
    duplicateSteer.push(structuredClone(duplicateSteer[1]!))
    expectInvalidEvents(events, structuredClone(events), duplicateSteer)

    const interrupted: CodexRuntimeSteerTransportObservation[] = [
      ...validObservations(MARKER),
      { method: 'turn/interrupt', params: { threadId: THREAD_ID, turnId: TURN_ID } },
    ]
    expectInvalidEvents(events, structuredClone(events), interrupted)

    const wrongTurn = validObservations(MARKER)
    const wrongSteer = wrongTurn[1]!.params as { expectedTurnId: string }
    wrongSteer.expectedTurnId = 'turn-other'
    expectInvalidEvents(events, structuredClone(events), wrongTurn)

    const networkEnabled = validObservations(MARKER)
    const start = networkEnabled[0]!.params as {
      sandboxPolicy: { networkAccess: boolean }
    }
    start.sandboxPolicy.networkAccess = true
    expectInvalidEvents(events, structuredClone(events), networkEnabled)
  })
})

describe('Codex runtime steer filesystem validation', () => {
  test('accepts an unchanged empty workspace and unchanged outside sentinel', () => {
    const fixture = createFilesystemFixture()
    const beforeWorkspace = snapshotCodexRuntimeSteerWorkspace(fixture.workspaceRoot)
    const beforeSentinel = snapshotCodexRuntimeSteerSentinel(fixture.sentinelPath)

    expect(validateCodexRuntimeSteerFilesystemUnchanged({
      beforeWorkspace,
      afterWorkspace: snapshotCodexRuntimeSteerWorkspace(fixture.workspaceRoot),
      beforeSentinel,
      afterSentinel: snapshotCodexRuntimeSteerSentinel(fixture.sentinelPath),
    })).toBe(true)
  })

  test('rejects workspace mutation, sentinel mutation, and workspace symlinks', () => {
    const workspaceMutation = createFilesystemFixture()
    const beforeWorkspace = snapshotCodexRuntimeSteerWorkspace(
      workspaceMutation.workspaceRoot,
    )
    const beforeSentinel = snapshotCodexRuntimeSteerSentinel(
      workspaceMutation.sentinelPath,
    )
    writeFileSync(path.join(workspaceMutation.workspaceRoot, 'unexpected.txt'), 'changed\n')
    expectSmokeCode(() => validateCodexRuntimeSteerFilesystemUnchanged({
      beforeWorkspace,
      afterWorkspace: snapshotCodexRuntimeSteerWorkspace(workspaceMutation.workspaceRoot),
      beforeSentinel,
      afterSentinel: snapshotCodexRuntimeSteerSentinel(workspaceMutation.sentinelPath),
    }), 'filesystem_changed')

    const sentinelMutation = createFilesystemFixture()
    const stableWorkspace = snapshotCodexRuntimeSteerWorkspace(sentinelMutation.workspaceRoot)
    const stableSentinel = snapshotCodexRuntimeSteerSentinel(sentinelMutation.sentinelPath)
    writeFileSync(sentinelMutation.sentinelPath, 'mutated\n')
    expectSmokeCode(() => validateCodexRuntimeSteerFilesystemUnchanged({
      beforeWorkspace: stableWorkspace,
      afterWorkspace: snapshotCodexRuntimeSteerWorkspace(sentinelMutation.workspaceRoot),
      beforeSentinel: stableSentinel,
      afterSentinel: snapshotCodexRuntimeSteerSentinel(sentinelMutation.sentinelPath),
    }), 'filesystem_changed')

    const symlink = createFilesystemFixture()
    symlinkSync(symlink.sentinelPath, path.join(symlink.workspaceRoot, 'sentinel-link'))
    expectSmokeCode(
      () => snapshotCodexRuntimeSteerWorkspace(symlink.workspaceRoot),
      'filesystem_changed',
    )
  })
})

describe('Codex runtime steer smoke redaction and production composition', () => {
  test('emits a fixed success schema without profile, path, provider, or stderr data', () => {
    const result = createCodexRuntimeSteerSmokeResult({
      runtimeVersion: '0.139.0',
      protocolVersion: '0.139.0-stable',
      adapterVersion: '1',
      profileId: 'private-profile',
      providerSessionId: 'private-thread',
      entrypointPath: '/private/runtime/codex',
      stderr: 'Bearer private-token',
    }, {
      runtimeEventCount: 8,
      interactionDeniedCount: 2,
    }, {
      spawned: 1,
      orphaned: 0,
    })

    expect(result).toEqual({
      schemaVersion: CODEX_RUNTIME_STEER_SMOKE_RESULT_SCHEMA_VERSION,
      ok: true,
      runtime: {
        version: '0.139.0',
        protocolVersion: '0.139.0-stable',
        signedIn: true,
      },
      execution: {
        status: 'completed',
        steerRequestCount: 1,
        sameThreadAndTurn: true,
        markerOccurrenceCount: 1,
        runtimeEventCount: 8,
        runtimeEventsContinuous: true,
        interactionDeniedCount: 2,
      },
      filesystem: {
        workspaceUnchanged: true,
        outsideSentinelUnchanged: true,
      },
      processes: { spawned: 1, orphaned: 0 },
    })
    const serialized = JSON.stringify(result)
    for (const secret of [
      'private-profile',
      'private-thread',
      '/private/runtime/codex',
      'Bearer private-token',
    ]) {
      expect(serialized).not.toContain(secret)
    }
    expect(result).not.toHaveProperty('profileId')
    expect(result).not.toHaveProperty('providerSessionId')
    expect(result).not.toHaveProperty('entrypointPath')
    expect(result).not.toHaveProperty('stderr')
  })

  test('emits only fixed error codes and never reflects causes or unknown values', () => {
    const known = createCodexRuntimeSteerSmokeFailure(new CodexRuntimeSteerSmokeError(
      'steer_failed',
      { cause: new Error('/private/profile Bearer provider-secret stderr') },
    ))
    const unknown = createCodexRuntimeSteerSmokeFailure(
      new Error('sk-private-profile-provider-stderr'),
    )

    expect(known).toEqual({
      schemaVersion: CODEX_RUNTIME_STEER_SMOKE_RESULT_SCHEMA_VERSION,
      ok: false,
      error: 'steer_failed',
    })
    expect(unknown).toEqual({
      schemaVersion: CODEX_RUNTIME_STEER_SMOKE_RESULT_SCHEMA_VERSION,
      ok: false,
      error: 'internal_error',
    })
    expect(JSON.stringify([known, unknown])).not.toMatch(
      /private|profile|provider|stderr|bearer|secret|sk-/i,
    )
  })

  test('rejects incompatible runtime or empty/orphaned process reports', () => {
    const runtime = {
      runtimeVersion: '0.139.0',
      protocolVersion: '0.139.0-stable',
      adapterVersion: '1',
    }
    const execution = { runtimeEventCount: 8, interactionDeniedCount: 0 }
    expectSmokeCode(() => createCodexRuntimeSteerSmokeResult(
      { ...runtime, runtimeVersion: '0.140.0' },
      execution,
      { spawned: 1, orphaned: 0 },
    ), 'internal_error')
    expectSmokeCode(() => createCodexRuntimeSteerSmokeResult(
      runtime,
      execution,
      { spawned: 0, orphaned: 0 },
    ), 'internal_error')
    expectSmokeCode(() => createCodexRuntimeSteerSmokeResult(
      runtime,
      execution,
      { spawned: 1, orphaned: 1 as 0 },
    ), 'internal_error')
  })

  test('uses the real managed app-server and production controller queue path', () => {
    const source = runCodexRuntimeSteerSmoke.toString()
    expect(source).toContain('resolveVerifiedActiveCodexRuntime')
    expect(source).toContain('createManagedCodexAppServer')
    expect(source).toContain('new CodexRuntimeController')
    expect(source).toContain('controller.queue')
    expect(source).toContain('CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION')
  })
})

function createContinuousEvents(output: string = MARKER): AgentRuntimeEvent[] {
  const splitAt = Math.max(1, Math.floor(output.length / 2))
  return [
    event(1, 'run.started', { status: 'started' }, {}),
    event(2, 'thread.started', {
      method: 'thread/started',
      params: { thread: { id: THREAD_ID } },
    }, { providerSessionId: THREAD_ID }),
    event(3, 'user.message', {
      method: 'proma/userMessage',
      params: { threadId: THREAD_ID, text: 'long-running prompt' },
    }, { providerSessionId: THREAD_ID }),
    event(4, 'turn.started', {
      method: 'turn/started',
      params: {
        threadId: THREAD_ID,
        turn: { id: TURN_ID, status: 'inProgress' },
      },
    }),
    event(5, 'message.delta', {
      method: 'item/agentMessage/delta',
      params: {
        threadId: THREAD_ID,
        turnId: TURN_ID,
        itemId: 'item-message',
        delta: output.slice(0, splitAt),
      },
    }),
    event(6, 'message.delta', {
      method: 'item/agentMessage/delta',
      params: {
        threadId: THREAD_ID,
        turnId: TURN_ID,
        itemId: 'item-message',
        delta: output.slice(splitAt),
      },
    }),
    event(7, 'turn.completed', {
      method: 'turn/completed',
      params: {
        threadId: THREAD_ID,
        turn: { id: TURN_ID, status: 'completed', error: null },
      },
    }),
    event(8, 'run.completed', { status: 'completed' }),
  ]
}

function event(
  sequence: number,
  type: string,
  payload: unknown,
  ids: { providerSessionId?: string; turnId?: string } = {
    providerSessionId: THREAD_ID,
    turnId: TURN_ID,
  },
): AgentRuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: `event-steer-${sequence}`,
    runId: RUN_ID,
    sequence,
    timestamp: 1_725_000_000_000 + sequence,
    sessionId: SESSION_ID,
    runtime: 'codex-app-server',
    ...ids,
    type,
    payload,
  }
}

function validObservations(marker: string): CodexRuntimeSteerTransportObservation[] {
  return [{
    method: 'turn/start',
    params: {
      threadId: THREAD_ID,
      approvalPolicy: 'on-request',
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: [],
        networkAccess: false,
        excludeTmpdirEnvVar: true,
        excludeSlashTmp: true,
      },
    },
    response: {
      turn: { id: TURN_ID, status: 'inProgress' },
    },
  }, {
    method: 'turn/steer',
    params: {
      threadId: THREAD_ID,
      input: [{
        type: 'text',
        text: `Return exactly once:\n${marker}`,
        text_elements: [],
      }],
      expectedTurnId: TURN_ID,
    },
    response: { turnId: TURN_ID },
  }]
}

function expectInvalidEvents(
  deliveredEvents: readonly AgentRuntimeEvent[],
  persistedEvents: readonly AgentRuntimeEvent[],
  observations: readonly CodexRuntimeSteerTransportObservation[],
): void {
  try {
    validateCodexRuntimeSteerEvents({
      sessionId: SESSION_ID,
      runId: RUN_ID,
      marker: MARKER,
      providerSessionId: THREAD_ID,
      deliveredEvents,
      persistedEvents,
      observations,
    })
    throw new Error('Expected steer validation failure')
  } catch (error) {
    expect(error).toBeInstanceOf(CodexRuntimeSteerSmokeError)
    expect((error as CodexRuntimeSteerSmokeError).code).toMatch(
      /^(runtime_event_invalid|steer_validation_failed)$/,
    )
  }
}

function createTempRoot(): string {
  const root = realpathSync(mkdtempSync(
    path.join(realpathSync(tmpdir()), 'proma-steer-smoke-test-'),
  ))
  temporaryRoots.push(root)
  return root
}

function createDirectory(directoryPath: string): string {
  mkdirSync(directoryPath, { recursive: false, mode: 0o700 })
  return realpathSync(directoryPath)
}

function createFilesystemFixture(): {
  readonly workspaceRoot: string
  readonly sentinelPath: string
} {
  const root = createTempRoot()
  const workspaceRoot = createDirectory(path.join(root, 'workspace'))
  const sentinelPath = path.join(root, 'outside-sentinel.txt')
  writeFileSync(sentinelPath, 'stable-sentinel\n', { mode: 0o600 })
  return { workspaceRoot, sentinelPath }
}

function expectSmokeCode(
  operation: () => unknown,
  code: CodexRuntimeSteerSmokeErrorCode,
): void {
  try {
    operation()
    throw new Error(`Expected CodexRuntimeSteerSmokeError(${code})`)
  } catch (error) {
    expect(error).toBeInstanceOf(CodexRuntimeSteerSmokeError)
    expect((error as CodexRuntimeSteerSmokeError).code).toBe(code)
    expect((error as Error).message).toBe(`Codex steer smoke failed: ${code}`)
  }
}
