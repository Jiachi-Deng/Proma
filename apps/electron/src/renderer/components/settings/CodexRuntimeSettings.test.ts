import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import type {
  AgentRuntimeBinding,
  AgentSessionMeta,
  CodexRuntimeInstallProgressPayload,
  CodexRuntimeLoginCompletion,
  CodexRuntimeSetupSnapshot,
} from '@proma/shared'
import {
  applyCodexRuntimeBindingToSessions,
  canSubmitCodexRuntimeApiKeyLogin,
  canAttemptCodexRuntimeSessionBinding,
  formatCodexRuntimeByteCount,
  getCodexRuntimeErrorMessage,
  getCodexRuntimeApiKeyLoginErrorMessage,
  getCodexRuntimeInstallProgressPercent,
  getCodexRuntimeLoginCompletionError,
  getCodexRuntimeLoginWaitErrorMessage,
  shouldRenderCodexRuntimeSettings,
} from './CodexRuntimeSettings'

const source = readFileSync(new URL('./CodexRuntimeSettings.tsx', import.meta.url), 'utf-8')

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
  test('given API Key login state when deciding availability then every unsafe or busy state is blocked', () => {
    const available = {
      installed: true,
      apiKey: 'sk-test',
      runtimeBusy: false,
      oauthBusy: false,
      otherRequestBusy: false,
    }

    expect(canSubmitCodexRuntimeApiKeyLogin(available)).toBe(true)
    expect(canSubmitCodexRuntimeApiKeyLogin({ ...available, installed: false })).toBe(false)
    expect(canSubmitCodexRuntimeApiKeyLogin({ ...available, apiKey: '' })).toBe(false)
    expect(canSubmitCodexRuntimeApiKeyLogin({ ...available, apiKey: '   ' })).toBe(false)
    expect(canSubmitCodexRuntimeApiKeyLogin({ ...available, runtimeBusy: true })).toBe(false)
    expect(canSubmitCodexRuntimeApiKeyLogin({ ...available, oauthBusy: true })).toBe(false)
    expect(canSubmitCodexRuntimeApiKeyLogin({ ...available, otherRequestBusy: true })).toBe(false)
  })

  test('given an API Key login failure when presenting it then provider details and secrets stay hidden', () => {
    const secret = 'sk-super-secret'
    const providerError = `provider rejected ${secret} at /Users/example/auth.ts:99`
    const message = getCodexRuntimeApiKeyLoginErrorMessage()

    expect(message).toBe('API Key 登录失败，请检查后重试')
    expect(message).not.toContain(secret)
    expect(message).not.toContain(providerError)
    expect(message).not.toContain('/Users/')
  })

  test('applies the returned Codex binding to the renderer session immediately', () => {
    const sessions = [{ id: 'session-1', title: 'Session' }] as AgentSessionMeta[]
    const binding: AgentRuntimeBinding = {
      schemaVersion: 1,
      kind: 'codex-app-server',
      profileId: 'profile-1',
      adapterVersion: '1',
      capabilitySetVersion: 'codex-workspace-write-v1',
      boundAt: 1,
      binaryVersion: '0.139.0',
      protocolVersion: '0.139.0-stable',
    }

    const next = applyCodexRuntimeBindingToSessions(sessions, 'session-1', binding)

    expect(next).not.toBe(sessions)
    expect(next[0]).not.toBe(sessions[0])
    expect(next[0]?.runtimeBinding).toEqual(binding)
    expect(next[0]?.runtimeBinding).not.toBe(binding)
    expect(() => applyCodexRuntimeBindingToSessions(sessions, 'session-1', {
      ...binding,
      kind: 'claude-sdk',
    })).toThrow('binding kind is invalid')
  })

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

  test('given an IPC-wrapped login wait timeout when mapping it then internal details stay hidden', () => {
    const error = new Error(
      "Error invoking remote method 'codex-runtime:login-wait': CodexAuthCoordinatorError: Timed out waiting for Codex login completion at /Users/example/auth-coordinator.ts:305",
    )

    expect(getCodexRuntimeLoginWaitErrorMessage(error)).toBe('ChatGPT 登录超时，请重试')
  })

  test('given a non-timeout login wait failure when mapping it then a generic failure is shown', () => {
    expect(getCodexRuntimeLoginWaitErrorMessage(
      new Error('CodexAuthCoordinatorError: Codex login wait limit reached'),
    )).toBe('ChatGPT 登录失败，请重试')
    expect(getCodexRuntimeLoginWaitErrorMessage('request failed')).toBe(
      'ChatGPT 登录失败，请重试',
    )
  })

  test('given an unknown login wait error when mapping it then a safe fallback is shown', () => {
    expect(getCodexRuntimeLoginWaitErrorMessage({ code: 'UNKNOWN' })).toBe(
      '无法确认 ChatGPT 登录结果，请重试',
    )
    expect(getCodexRuntimeLoginWaitErrorMessage(null)).toBe(
      '无法确认 ChatGPT 登录结果，请重试',
    )
  })

  test('given existing install or account errors when presenting them then their messages stay unchanged', () => {
    expect(getCodexRuntimeErrorMessage(
      new Error('下载失败：磁盘空间不足'),
      'Codex Runtime 安装失败',
    )).toBe('下载失败：磁盘空间不足')
    expect(getCodexRuntimeErrorMessage(
      '  账户刷新失败  ',
      '刷新 ChatGPT 账户失败',
    )).toBe('账户刷新失败')
    expect(getCodexRuntimeErrorMessage(
      { code: 'UNKNOWN' },
      '退出 ChatGPT 账户失败',
    )).toBe('退出 ChatGPT 账户失败')
  })
})

describe('Codex Runtime API Key source boundary', () => {
  test('keeps the secret in local component state and renders a password input without persistence', () => {
    expect(source).toContain("const [apiKey, setApiKey] = React.useState('')")
    expect(source).toMatch(/<Input\s+[\s\S]*?type="password"[\s\S]*?value=\{apiKey\}/)
    expect(source).not.toMatch(/\b(?:localStorage|sessionStorage|atomWithStorage)\b/)
    expect(source).not.toContain('console.')
  })

  test('captures and clears the secret before awaiting the trusted preload call', () => {
    const handler = sourceSlice('const handleApiKeyLogin', '\n  const handleBindSession')
    const captureIndex = handler.indexOf('const submittedApiKey = apiKey')
    const clearIndex = handler.indexOf("setApiKey('')")
    const awaitIndex = handler.indexOf(
      'await window.electronAPI.loginCodexWithApiKey(submittedApiKey)',
    )

    expect(captureIndex).toBeGreaterThanOrEqual(0)
    expect(clearIndex).toBeGreaterThan(captureIndex)
    expect(awaitIndex).toBeGreaterThan(clearIndex)
    expect(handler).toContain('catch {')
    expect(handler).not.toMatch(/catch\s*\([^)]/)
  })

  test('uses the shared availability rule for submit disabling and refreshes the local snapshot', () => {
    expect(source).toContain('disabled={!canSubmitApiKeyLogin}')
    expect(source).toContain('if (mountedRef.current) setSnapshot(authenticatedSnapshot)')
  })
})

function sourceSlice(startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker)
  const end = source.indexOf(endMarker, start)
  if (start < 0 || end < 0) throw new Error(`Source markers not found: ${startMarker}`)
  return source.slice(start, end)
}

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
