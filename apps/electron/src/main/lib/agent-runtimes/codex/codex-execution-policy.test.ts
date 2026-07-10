import { describe, expect, test } from 'bun:test'
import {
  CODEX_READ_ONLY_CAPABILITIES,
  CODEX_READ_ONLY_CAPABILITY_SET_VERSION,
  CODEX_WORKSPACE_WRITE_CAPABILITIES,
  CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
  CODEX_WORKSPACE_WRITE_V2_CAPABILITIES,
  CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION,
  resolveCodexExecutionPolicy,
} from './codex-execution-policy'

const READ_ONLY_CAPABILITIES = {
  textStreaming: true,
  reasoning: true,
  usage: true,
  history: true,
  interrupt: true,
  queue: false,
  commandExecution: false,
  fileChanges: false,
  webSearch: false,
  approvals: false,
  requestUserInput: false,
  mcp: false,
  fork: false,
  fileRewind: false,
  automation: false,
  headless: false,
  delegation: false,
  backgroundTasks: false,
}

const WORKSPACE_WRITE_CAPABILITIES = {
  ...READ_ONLY_CAPABILITIES,
  commandExecution: true,
  fileChanges: true,
  webSearch: true,
  approvals: true,
  requestUserInput: true,
}

const WORKSPACE_WRITE_V2_CAPABILITIES = {
  ...WORKSPACE_WRITE_CAPABILITIES,
  queue: true,
  mcp: true,
}

describe('Codex execution policy', () => {
  test('exports exact frozen read-only and workspace-write capability sets', () => {
    expect(CODEX_READ_ONLY_CAPABILITY_SET_VERSION).toBe('codex-read-only-v1')
    expect(CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION).toBe('codex-workspace-write-v1')
    expect(CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION).toBe('codex-workspace-write-v2')
    expect(CODEX_READ_ONLY_CAPABILITIES).toEqual(READ_ONLY_CAPABILITIES)
    expect(CODEX_WORKSPACE_WRITE_CAPABILITIES).toEqual(WORKSPACE_WRITE_CAPABILITIES)
    expect(CODEX_WORKSPACE_WRITE_V2_CAPABILITIES).toEqual(WORKSPACE_WRITE_V2_CAPABILITIES)
    expect(Object.isFrozen(CODEX_READ_ONLY_CAPABILITIES)).toBe(true)
    expect(Object.isFrozen(CODEX_WORKSPACE_WRITE_CAPABILITIES)).toBe(true)
    expect(Object.isFrozen(CODEX_WORKSPACE_WRITE_V2_CAPABILITIES)).toBe(true)
  })

  test('always resolves legacy read-only policy even when workspace write is enabled', () => {
    expect(resolveCodexExecutionPolicy(
      CODEX_READ_ONLY_CAPABILITY_SET_VERSION,
      { workspaceWriteEnabled: true },
    )).toEqual({
      capabilitySetVersion: 'codex-read-only-v1',
      capabilities: READ_ONLY_CAPABILITIES,
      approvalPolicy: 'never',
      sandboxMode: 'read-only',
      turnSandbox: {
        type: 'readOnly',
        networkAccess: false,
      },
      hostInteractions: false,
    })
  })

  test('resolves the exact workspace-write policy only behind its kill switch', () => {
    expect(resolveCodexExecutionPolicy(
      CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
      { workspaceWriteEnabled: true },
    )).toEqual({
      capabilitySetVersion: 'codex-workspace-write-v1',
      capabilities: WORKSPACE_WRITE_CAPABILITIES,
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxMode: 'workspace-write',
      turnSandbox: {
        type: 'workspaceWrite',
        writableRoots: [],
        networkAccess: false,
        excludeTmpdirEnvVar: true,
        excludeSlashTmp: true,
      },
      hostInteractions: true,
    })

    expect(() => resolveCodexExecutionPolicy(
      CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
      { workspaceWriteEnabled: false },
    )).toThrow('Codex workspace-write execution policy is disabled')
  })

  test('adds queue and MCP only for the versioned Phase 4B capability set', () => {
    const resolved = resolveCodexExecutionPolicy(
      CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION,
      { workspaceWriteEnabled: true },
    )

    expect(resolved).toEqual({
      capabilitySetVersion: 'codex-workspace-write-v2',
      capabilities: WORKSPACE_WRITE_V2_CAPABILITIES,
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxMode: 'workspace-write',
      turnSandbox: {
        type: 'workspaceWrite',
        writableRoots: [],
        networkAccess: false,
        excludeTmpdirEnvVar: true,
        excludeSlashTmp: true,
      },
      hostInteractions: true,
    })
    expect(resolveCodexExecutionPolicy(
      CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
      { workspaceWriteEnabled: true },
    ).capabilities).toEqual(WORKSPACE_WRITE_CAPABILITIES)
    expect(() => resolveCodexExecutionPolicy(
      CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION,
      { workspaceWriteEnabled: false },
    )).toThrow('Codex workspace-write execution policy is disabled')
  })

  test('returns deeply frozen policies that cannot contaminate later resolutions', () => {
    const workspaceWrite = resolveCodexExecutionPolicy(
      CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
      { workspaceWriteEnabled: true },
    )
    const writableRoots = workspaceWrite.turnSandbox.type === 'workspaceWrite'
      ? workspaceWrite.turnSandbox.writableRoots
      : []

    expect(Object.isFrozen(workspaceWrite)).toBe(true)
    expect(Object.isFrozen(workspaceWrite.capabilities)).toBe(true)
    expect(Object.isFrozen(workspaceWrite.turnSandbox)).toBe(true)
    expect(Object.isFrozen(writableRoots)).toBe(true)
    expect(Reflect.set(workspaceWrite, 'approvalPolicy', 'never')).toBe(false)
    expect(Reflect.set(workspaceWrite.capabilities, 'mcp', true)).toBe(false)
    expect(() => writableRoots.push('/private/tmp')).toThrow()

    const resolvedAgain = resolveCodexExecutionPolicy(
      CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
      { workspaceWriteEnabled: true },
    )
    expect(resolvedAgain.approvalPolicy).toBe('on-request')
    expect(resolvedAgain.capabilities.mcp).toBe(false)
    expect(resolvedAgain.turnSandbox).toEqual({
      type: 'workspaceWrite',
      writableRoots: [],
      networkAccess: false,
      excludeTmpdirEnvVar: true,
      excludeSlashTmp: true,
    })
    expect(resolvedAgain).not.toBe(workspaceWrite)
    expect(resolvedAgain.turnSandbox).not.toBe(workspaceWrite.turnSandbox)
  })

  test('rejects unknown capability sets without reflecting untrusted input', () => {
    const unknown = 'codex-secret-profile-token'
    expect(() => resolveCodexExecutionPolicy(
      unknown,
      { workspaceWriteEnabled: true },
    )).toThrow('Unsupported Codex capability set version')

    try {
      resolveCodexExecutionPolicy(unknown, { workspaceWriteEnabled: false })
      throw new Error('Expected unknown capability set to fail')
    } catch (error) {
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toBe('Unsupported Codex capability set version')
      expect((error as Error).message).not.toContain(unknown)
    }
  })

  test('rejects non-boolean kill-switch inputs at the policy boundary', () => {
    for (const options of [undefined, null, {}, { workspaceWriteEnabled: 'true' }]) {
      expect(() => resolveCodexExecutionPolicy(
        CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
        options as never,
      )).toThrow('Invalid Codex execution policy options')
    }
  })
})
