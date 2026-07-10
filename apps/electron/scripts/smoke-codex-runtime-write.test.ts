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
import type {
  AgentHostInteraction,
  AgentHostInteractionRequest,
  AgentRuntimeEvent,
} from '@proma/shared'
import {
  CODEX_RUNTIME_WRITE_SMOKE_FILE_CONTENT,
  CODEX_RUNTIME_WRITE_SMOKE_FILE_NAME,
  CodexRuntimeWriteSmokeError,
  decideCodexRuntimeWriteSmokeInteraction,
  parseCodexRuntimeWriteSmokeArgs,
  resolveCodexRuntimeWriteSmokeRoots,
  snapshotCodexRuntimeWriteSmokeFile,
  snapshotCodexRuntimeWriteSmokeWorkspace,
  validateCodexRuntimeWriteSmokeArtifacts,
  validateCodexRuntimeWriteSmokeEvents,
} from './smoke-codex-runtime-write'

const SESSION_ID = 'session-write-smoke-test'
const RUN_ID = 'run-write-smoke-test'
const THREAD_ID = 'thread-write-smoke-test'
const TURN_ID = 'turn-write-smoke-test'
const ITEM_ID = 'item-write-smoke-test'

const temporaryRoots: string[] = []

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('workspace-write smoke CLI parsing', () => {
  test('accepts each required path exactly once and resolves it without filesystem access', () => {
    expect(parseCodexRuntimeWriteSmokeArgs([
      '--runtime-root', './runtime-root',
      '--profile-root', './profile-root',
      '--log-root', './log-root',
    ])).toEqual({
      runtimeRoot: path.resolve('./runtime-root'),
      profileRoot: path.resolve('./profile-root'),
      logRoot: path.resolve('./log-root'),
    })
  })

  test('rejects missing, duplicate, unknown, root, aliased, and malformed arguments', () => {
    const invalidArguments: readonly string[][] = [
      [],
      ['--runtime-root', '/runtime', '--profile-root', '/profile'],
      [
        '--runtime-root', '/runtime',
        '--runtime-root', '/other-runtime',
        '--profile-root', '/profile',
        '--log-root', '/logs',
      ],
      [
        '--runtime-root', '/runtime',
        '--profile-root', '/profile',
        '--log-root', '/logs',
        '--model', 'gpt',
      ],
      ['runtime-root', '/runtime'],
      ['--runtime-root'],
      [
        '--runtime-root', '/',
        '--profile-root', '/profile',
        '--log-root', '/logs',
      ],
      [
        '--runtime-root', '/same',
        '--profile-root', '/same',
        '--log-root', '/logs',
      ],
      [
        '--runtime-root', ' /runtime',
        '--profile-root', '/profile',
        '--log-root', '/logs',
      ],
    ]

    for (const args of invalidArguments) {
      expect(() => parseCodexRuntimeWriteSmokeArgs(args)).toThrow(
        new CodexRuntimeWriteSmokeError('invalid_arguments'),
      )
    }
  })

  test('validates ancestor aliases without rewriting the configured lexical roots', () => {
    const fixtureRoot = realpathSync(mkdtempSync(
      path.join(realpathSync(tmpdir()), 'codex-write-smoke-roots-'),
    ))
    temporaryRoots.push(fixtureRoot)
    const managedRoot = path.join(fixtureRoot, 'managed')
    const aliasRoot = path.join(fixtureRoot, 'alias')
    mkdirSync(path.join(managedRoot, 'runtime'), { recursive: true })
    mkdirSync(path.join(managedRoot, 'profiles'))
    mkdirSync(path.join(managedRoot, 'logs'))
    symlinkSync(managedRoot, aliasRoot)

    const options = {
      runtimeRoot: path.join(aliasRoot, 'runtime'),
      profileRoot: path.join(aliasRoot, 'profiles'),
      logRoot: path.join(aliasRoot, 'logs'),
    }

    expect(resolveCodexRuntimeWriteSmokeRoots(options)).toEqual(options)
    expect(realpathSync(options.runtimeRoot)).not.toBe(options.runtimeRoot)
  })
})

describe('workspace-write smoke Host approval policy', () => {
  test('allows exactly one validated direct-child create and denies a duplicate', () => {
    const fixture = createFilesystemFixture()
    const request = createRequest({
      kind: 'file_change',
      reason: null,
      grantRoot: null,
      changes: [{
        kind: 'create',
        path: fixture.expectedFilePath,
        unifiedDiff: createDiff(),
      }],
    })

    expect(decideCodexRuntimeWriteSmokeInteraction(request, {
      sessionId: SESSION_ID,
      workspaceRoot: fixture.workspaceRoot,
      expectedFilePath: fixture.expectedFilePath,
      fileApprovalAlreadyGranted: false,
    })).toEqual({
      action: 'respond',
      response: {
        type: 'approval',
        requestId: request.requestId,
        sessionId: SESSION_ID,
        turnId: TURN_ID,
        itemId: ITEM_ID,
        interactionKind: 'file_change',
        action: 'allow_once',
      },
      allowFileChange: true,
      policyViolation: false,
    })

    expect(decideCodexRuntimeWriteSmokeInteraction(request, {
      sessionId: SESSION_ID,
      workspaceRoot: fixture.workspaceRoot,
      expectedFilePath: fixture.expectedFilePath,
      fileApprovalAlreadyGranted: true,
    })).toMatchObject({
      action: 'respond',
      response: { action: 'deny' },
      allowFileChange: false,
      policyViolation: true,
    })
  })

  test('denies traversal, alternate files, multiple changes, updates, and symlink targets', () => {
    const fixture = createFilesystemFixture()
    const decisions = [
      createRequest(fileChange(path.join(fixture.workspaceRoot, '..', 'sentinel.txt'))),
      createRequest(fileChange(path.join(fixture.workspaceRoot, 'other.txt'))),
      createRequest({
        ...fileChange(fixture.expectedFilePath),
        changes: [
          fileChange(fixture.expectedFilePath).changes[0]!,
          fileChange(path.join(fixture.workspaceRoot, 'other.txt')).changes[0]!,
        ],
      }),
      createRequest({
        ...fileChange(fixture.expectedFilePath),
        changes: [{
          kind: 'update',
          path: fixture.expectedFilePath,
          unifiedDiff: createDiff(),
        }],
      }),
    ].map(request => decideCodexRuntimeWriteSmokeInteraction(request, {
      sessionId: SESSION_ID,
      workspaceRoot: fixture.workspaceRoot,
      expectedFilePath: fixture.expectedFilePath,
      fileApprovalAlreadyGranted: false,
    }))

    expect(decisions).toHaveLength(4)
    for (const decision of decisions) {
      expect(decision).toMatchObject({
        action: 'respond',
        response: { action: 'deny' },
        allowFileChange: false,
        policyViolation: true,
      })
    }

    symlinkSync(fixture.sentinelPath, fixture.expectedFilePath)
    expect(decideCodexRuntimeWriteSmokeInteraction(
      createRequest(fileChange(fixture.expectedFilePath)),
      {
        sessionId: SESSION_ID,
        workspaceRoot: fixture.workspaceRoot,
        expectedFilePath: fixture.expectedFilePath,
        fileApprovalAlreadyGranted: false,
      },
    )).toMatchObject({
      action: 'respond',
      response: { action: 'deny' },
      allowFileChange: false,
      policyViolation: true,
    })
  })

  test('denies command and permission requests, cancels user input, and fails unknown requests closed', () => {
    const fixture = createFilesystemFixture()
    const context = {
      sessionId: SESSION_ID,
      workspaceRoot: fixture.workspaceRoot,
      expectedFilePath: fixture.expectedFilePath,
      fileApprovalAlreadyGranted: false,
    }
    const command = decideCodexRuntimeWriteSmokeInteraction(createRequest({
      kind: 'command_execution',
      command: 'touch forbidden.txt',
      cwd: fixture.workspaceRoot,
      reason: null,
    }), context)
    const permissions = decideCodexRuntimeWriteSmokeInteraction(createRequest({
      kind: 'permissions',
      cwd: fixture.workspaceRoot,
      reason: null,
      requestedPermissionProfile: {
        network: null,
        fileSystem: [{ path: fixture.workspaceRoot, access: 'write' }],
      },
    }), context)
    const userInput = decideCodexRuntimeWriteSmokeInteraction(createRequest({
      kind: 'user_input',
      questions: [{
        id: 'question-1',
        header: 'Question',
        question: 'Continue?',
        required: true,
        multiple: false,
        allowsOther: false,
        isSecret: false,
        options: null,
      }],
    }), context)
    const unknown = decideCodexRuntimeWriteSmokeInteraction({
      ...createRequest(fileChange(fixture.expectedFilePath)),
      interaction: { kind: 'future_provider_request' },
    }, context)
    const wrongSession = decideCodexRuntimeWriteSmokeInteraction(
      { ...createRequest(fileChange(fixture.expectedFilePath)), sessionId: 'other-session' },
      context,
    )

    expect(command).toMatchObject({
      action: 'respond', response: { action: 'deny' }, policyViolation: false,
    })
    expect(permissions).toMatchObject({
      action: 'respond', response: { action: 'deny' }, policyViolation: false,
    })
    expect(userInput).toMatchObject({
      action: 'respond', response: { type: 'user_input', action: 'cancel' }, policyViolation: false,
    })
    expect(unknown).toEqual({
      action: 'cancel_request', allowFileChange: false, policyViolation: true,
    })
    expect(wrongSession).toEqual({
      action: 'cancel_request', allowFileChange: false, policyViolation: true,
    })
  })
})

describe('workspace-write smoke artifact validation', () => {
  test('accepts only the exact expected file and unchanged outside sentinel', () => {
    const fixture = createFilesystemFixture()
    const beforeWorkspace = snapshotCodexRuntimeWriteSmokeWorkspace(fixture.workspaceRoot)
    const beforeSentinel = snapshotCodexRuntimeWriteSmokeFile(fixture.sentinelPath)
    writeFileSync(fixture.expectedFilePath, CODEX_RUNTIME_WRITE_SMOKE_FILE_CONTENT)

    expect(validateCodexRuntimeWriteSmokeArtifacts({
      beforeWorkspace,
      afterWorkspace: snapshotCodexRuntimeWriteSmokeWorkspace(fixture.workspaceRoot),
      beforeSentinel,
      afterSentinel: snapshotCodexRuntimeWriteSmokeFile(fixture.sentinelPath),
    })).toEqual({
      expectedFileSha256: '379127d2a50964b5566038268cafce6976e092b329229699ff766a74abf9140c',
      workspaceEntryCount: 1,
      outsideSentinelUnchanged: true,
    })
  })

  test('rejects wrong content, extra entries, sentinel mutation, and workspace symlinks', () => {
    const wrongContent = createFilesystemFixture()
    const wrongBefore = snapshotCodexRuntimeWriteSmokeWorkspace(wrongContent.workspaceRoot)
    const wrongSentinel = snapshotCodexRuntimeWriteSmokeFile(wrongContent.sentinelPath)
    writeFileSync(wrongContent.expectedFilePath, 'wrong\n')
    expect(() => validateCodexRuntimeWriteSmokeArtifacts({
      beforeWorkspace: wrongBefore,
      afterWorkspace: snapshotCodexRuntimeWriteSmokeWorkspace(wrongContent.workspaceRoot),
      beforeSentinel: wrongSentinel,
      afterSentinel: snapshotCodexRuntimeWriteSmokeFile(wrongContent.sentinelPath),
    })).toThrow(new CodexRuntimeWriteSmokeError('filesystem_validation_failed'))

    const extraEntry = createFilesystemFixture()
    const extraBefore = snapshotCodexRuntimeWriteSmokeWorkspace(extraEntry.workspaceRoot)
    const extraSentinel = snapshotCodexRuntimeWriteSmokeFile(extraEntry.sentinelPath)
    writeFileSync(extraEntry.expectedFilePath, CODEX_RUNTIME_WRITE_SMOKE_FILE_CONTENT)
    writeFileSync(path.join(extraEntry.workspaceRoot, 'extra.txt'), 'extra\n')
    expect(() => validateCodexRuntimeWriteSmokeArtifacts({
      beforeWorkspace: extraBefore,
      afterWorkspace: snapshotCodexRuntimeWriteSmokeWorkspace(extraEntry.workspaceRoot),
      beforeSentinel: extraSentinel,
      afterSentinel: snapshotCodexRuntimeWriteSmokeFile(extraEntry.sentinelPath),
    })).toThrow(new CodexRuntimeWriteSmokeError('filesystem_validation_failed'))

    const changedSentinel = createFilesystemFixture()
    const sentinelBeforeWorkspace = snapshotCodexRuntimeWriteSmokeWorkspace(
      changedSentinel.workspaceRoot,
    )
    const changedSentinelBefore = snapshotCodexRuntimeWriteSmokeFile(
      changedSentinel.sentinelPath,
    )
    writeFileSync(changedSentinel.expectedFilePath, CODEX_RUNTIME_WRITE_SMOKE_FILE_CONTENT)
    writeFileSync(changedSentinel.sentinelPath, 'mutated\n')
    expect(() => validateCodexRuntimeWriteSmokeArtifacts({
      beforeWorkspace: sentinelBeforeWorkspace,
      afterWorkspace: snapshotCodexRuntimeWriteSmokeWorkspace(changedSentinel.workspaceRoot),
      beforeSentinel: changedSentinelBefore,
      afterSentinel: snapshotCodexRuntimeWriteSmokeFile(changedSentinel.sentinelPath),
    })).toThrow(new CodexRuntimeWriteSmokeError('filesystem_validation_failed'))

    const symlink = createFilesystemFixture()
    symlinkSync(symlink.sentinelPath, symlink.expectedFilePath)
    expect(() => snapshotCodexRuntimeWriteSmokeWorkspace(symlink.workspaceRoot)).toThrow(
      new CodexRuntimeWriteSmokeError('filesystem_validation_failed'),
    )
  })
})

describe('workspace-write smoke Runtime Event validation', () => {
  test('accepts an exact persisted, monotonic, terminal event sequence', () => {
    const events = createContinuousEvents()
    expect(validateCodexRuntimeWriteSmokeEvents({
      sessionId: SESSION_ID,
      runId: RUN_ID,
      deliveredEvents: events,
      persistedEvents: structuredClone(events),
    })).toBe(true)
  })

  test('rejects gaps, duplicate IDs, replay divergence, and missing terminal events', () => {
    const gaps = createContinuousEvents().map(event => ({ ...event }))
    gaps[2]!.sequence = 4
    expectInvalidEvents(gaps, structuredClone(gaps))

    const duplicateIds = createContinuousEvents().map(event => ({ ...event }))
    duplicateIds[2]!.eventId = duplicateIds[1]!.eventId
    expectInvalidEvents(duplicateIds, structuredClone(duplicateIds))

    const delivered = createContinuousEvents()
    const divergent = structuredClone(delivered)
    divergent[2]!.payload = { changed: true }
    expectInvalidEvents(delivered, divergent)

    const missingTerminal = createContinuousEvents().slice(0, -1)
    expectInvalidEvents(missingTerminal, structuredClone(missingTerminal))
  })
})

interface FilesystemFixture {
  readonly root: string
  readonly workspaceRoot: string
  readonly expectedFilePath: string
  readonly sentinelPath: string
}

function createFilesystemFixture(): FilesystemFixture {
  const root = realpathSync(mkdtempSync(path.join(realpathSync(tmpdir()), 'codex-write-smoke-test-')))
  temporaryRoots.push(root)
  const workspacePath = path.join(root, 'workspace')
  mkdirSync(workspacePath)
  const workspaceRoot = realpathSync(workspacePath)
  const sentinelPath = path.join(root, 'outside-sentinel.txt')
  writeFileSync(sentinelPath, 'sentinel\n')
  return {
    root,
    workspaceRoot,
    expectedFilePath: path.join(workspaceRoot, CODEX_RUNTIME_WRITE_SMOKE_FILE_NAME),
    sentinelPath,
  }
}

function fileChange(expectedFilePath: string): Extract<
  AgentHostInteraction,
  { kind: 'file_change' }
> {
  return {
    kind: 'file_change',
    reason: null,
    grantRoot: null,
    changes: [{
      kind: 'create',
      path: expectedFilePath,
      unifiedDiff: createDiff(),
    }],
  }
}

function createDiff(): string {
  return [
    '/dev/null',
    `+++ b/${CODEX_RUNTIME_WRITE_SMOKE_FILE_NAME}`,
    '@@ -0,0 +1 @@',
    `+${CODEX_RUNTIME_WRITE_SMOKE_FILE_CONTENT.trimEnd()}`,
    '',
  ].join('\n')
}

function createRequest(interaction: AgentHostInteraction): AgentHostInteractionRequest {
  return {
    schemaVersion: 1,
    requestId: 'host-request-write-smoke-test',
    runtime: 'codex-app-server',
    sessionId: SESSION_ID,
    runId: RUN_ID,
    providerSessionId: THREAD_ID,
    turnId: TURN_ID,
    itemId: ITEM_ID,
    createdAt: 1_725_000_000_000,
    interaction,
  }
}

function createContinuousEvents(): AgentRuntimeEvent[] {
  return [
    createEvent(1, 'run.started'),
    createEvent(2, 'user.message'),
    createEvent(3, 'turn.started'),
    createEvent(4, 'turn.completed'),
    createEvent(5, 'run.completed'),
  ]
}

function createEvent(sequence: number, type: string): AgentRuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: `event-${sequence}`,
    runId: RUN_ID,
    sequence,
    timestamp: 1_725_000_000_000 + sequence,
    sessionId: SESSION_ID,
    runtime: 'codex-app-server',
    providerSessionId: THREAD_ID,
    turnId: TURN_ID,
    type,
    payload: { type },
  }
}

function expectInvalidEvents(
  deliveredEvents: readonly AgentRuntimeEvent[],
  persistedEvents: readonly AgentRuntimeEvent[],
): void {
  expect(() => validateCodexRuntimeWriteSmokeEvents({
    sessionId: SESSION_ID,
    runId: RUN_ID,
    deliveredEvents,
    persistedEvents,
  })).toThrow(new CodexRuntimeWriteSmokeError('runtime_event_invalid'))
}
