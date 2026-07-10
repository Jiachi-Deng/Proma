import { describe, expect, test } from 'bun:test'
import type {
  CodexRuntimeInstallProgressPayload,
  CodexRuntimeLoginCompletion,
  CodexRuntimeSetupSnapshot,
} from '@proma/shared'
import {
  canAttemptCodexRuntimeSessionBinding,
  formatCodexRuntimeByteCount,
  getCodexRuntimeErrorMessage,
  getCodexRuntimeInstallProgressPercent,
  getCodexRuntimeLoginCompletionError,
  shouldRenderCodexRuntimeSettings,
} from './CodexRuntimeSettings'

describe('Codex Runtime settings visibility', () => {
  test('given no snapshot or a disabled snapshot when deciding visibility then it stays hidden', () => {
    expect(shouldRenderCodexRuntimeSettings(null)).toBe(false)
    expect(shouldRenderCodexRuntimeSettings(createSnapshot({ enabled: false }))).toBe(false)
  })

  test('given an enabled snapshot when deciding visibility then it renders', () => {
    expect(shouldRenderCodexRuntimeSettings(createSnapshot({ enabled: true }))).toBe(true)
  })
})

describe('Codex Runtime install progress', () => {
  test('given byte progress when calculating percentage then it rounds and clamps the result', () => {
    expect(getCodexRuntimeInstallProgressPercent(createProgress({
      downloadedBytes: 51,
      totalBytes: 100,
    }))).toBe(51)
    expect(getCodexRuntimeInstallProgressPercent(createProgress({
      downloadedBytes: 120,
      totalBytes: 100,
    }))).toBe(100)
    expect(getCodexRuntimeInstallProgressPercent(createProgress({
      downloadedBytes: -10,
      totalBytes: 100,
    }))).toBe(0)
  })

  test('given missing totals when calculating percentage then it remains indeterminate', () => {
    expect(getCodexRuntimeInstallProgressPercent(createProgress())).toBeNull()
    expect(getCodexRuntimeInstallProgressPercent(createProgress({ totalBytes: 0 }))).toBeNull()
  })

  test('given the complete stage when calculating percentage then it reports one hundred', () => {
    expect(getCodexRuntimeInstallProgressPercent(createProgress({ stage: 'complete' }))).toBe(100)
  })

  test('given byte counts when formatting progress then it uses compact binary units', () => {
    expect(formatCodexRuntimeByteCount(0)).toBe('0 B')
    expect(formatCodexRuntimeByteCount(1536)).toBe('1.5 KB')
    expect(formatCodexRuntimeByteCount(10 * 1024 * 1024)).toBe('10 MB')
  })
})

describe('Codex Runtime login and session binding affordances', () => {
  test('given a signed-in installed profile and current session when checking binding then API attempt is allowed', () => {
    const snapshot = createSnapshot({
      installed: true,
      loginStatus: 'signed-in',
      profileId: 'profile-default',
    })

    expect(canAttemptCodexRuntimeSessionBinding(snapshot, 'session-1')).toBe(true)
  })

  test('given signed-out, missing profile, missing runtime, or no current session when checking binding then it is blocked', () => {
    expect(canAttemptCodexRuntimeSessionBinding(createSnapshot({
      installed: true,
      loginStatus: 'signed-out',
      profileId: 'profile-default',
    }), 'session-1')).toBe(false)
    expect(canAttemptCodexRuntimeSessionBinding(createSnapshot({
      installed: true,
      loginStatus: 'signed-in',
    }), 'session-1')).toBe(false)
    expect(canAttemptCodexRuntimeSessionBinding(createSnapshot({
      installed: false,
      loginStatus: 'signed-in',
      profileId: 'profile-default',
    }), 'session-1')).toBe(false)
    expect(canAttemptCodexRuntimeSessionBinding(createSnapshot({
      installed: true,
      loginStatus: 'signed-in',
      profileId: 'profile-default',
    }), null)).toBe(false)
  })

  test('given terminal login completion when mapping errors then only failure is surfaced', () => {
    expect(getCodexRuntimeLoginCompletionError(createCompletion('succeeded'))).toBeNull()
    expect(getCodexRuntimeLoginCompletionError(createCompletion('canceled'))).toBeNull()
    expect(getCodexRuntimeLoginCompletionError(createCompletion('failed'))).toBe(
      'ChatGPT 登录失败，请重试',
    )
  })

  test('given an Error, string, or unknown value when presenting failure then it chooses a useful message', () => {
    expect(getCodexRuntimeErrorMessage(new Error('IPC failed'), 'fallback')).toBe('IPC failed')
    expect(getCodexRuntimeErrorMessage('  canceled  ', 'fallback')).toBe('canceled')
    expect(getCodexRuntimeErrorMessage({ code: 'UNKNOWN' }, 'fallback')).toBe('fallback')
  })
})

function createSnapshot(
  overrides: Partial<CodexRuntimeSetupSnapshot> = {},
): CodexRuntimeSetupSnapshot {
  return {
    enabled: true,
    installed: false,
    rollbackAvailable: false,
    loginStatus: 'signed-out',
    installAvailable: true,
    ...overrides,
  }
}

function createProgress(
  overrides: Partial<CodexRuntimeInstallProgressPayload> = {},
): CodexRuntimeInstallProgressPayload {
  return {
    runtimeId: 'codex',
    stage: 'downloading',
    ...overrides,
  }
}

function createCompletion(
  status: CodexRuntimeLoginCompletion['status'],
): CodexRuntimeLoginCompletion {
  return { status }
}
