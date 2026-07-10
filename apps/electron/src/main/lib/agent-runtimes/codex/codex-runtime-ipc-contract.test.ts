import { describe, expect, test } from 'bun:test'
import {
  parseCodexRuntimeApiKeyLoginInput,
  parseCodexRuntimeBindSessionInput,
  parseCodexRuntimeMcpOAuthInput,
  parseCodexRuntimeMcpStatusInput,
  parseCodexRuntimeOpaqueId,
  toRendererInstallProgress,
} from './codex-runtime-ipc-contract'

describe('Codex runtime IPC contract', () => {
  test('strips source URL and preserves only renderer-safe progress fields', () => {
    const progress = toRendererInstallProgress({
      runtimeId: 'codex',
      stage: 'downloading',
      downloadedBytes: 10,
      totalBytes: 20,
      sourceUrl: 'https://runtime.example.test/private-path',
      attempt: 1,
      attempts: 3,
    })

    expect(progress).toEqual({
      runtimeId: 'codex',
      stage: 'downloading',
      downloadedBytes: 10,
      totalBytes: 20,
      attempt: 1,
      attempts: 3,
    })
    expect('sourceUrl' in progress).toBe(false)
  })

  test('accepts only the exact bind-session input shape', () => {
    expect(parseCodexRuntimeBindSessionInput({
      sessionId: 'session-1',
      profileId: 'profile-1',
    })).toEqual({ sessionId: 'session-1', profileId: 'profile-1' })

    expect(() => parseCodexRuntimeBindSessionInput({
      sessionId: 'session-1',
      profileId: 'profile-1',
      credentialProfile: 'secret',
    })).toThrow('字段无效')
    expect(() => parseCodexRuntimeBindSessionInput(['session-1', 'profile-1']))
      .toThrow('必须是对象')
  })

  test('rejects malformed opaque ids before calling the setup service', () => {
    for (const value of ['', ' padded', 'line\nbreak', 'x'.repeat(257), null]) {
      expect(() => parseCodexRuntimeOpaqueId(value, 'loginId')).toThrow('loginId 无效')
    }
    expect(parseCodexRuntimeOpaqueId('login:valid-1', 'loginId')).toBe('login:valid-1')
  })

  test('accepts only one bounded printable API Key field without reflecting secrets', () => {
    const apiKey = 'sk-test-secret-value'
    expect(parseCodexRuntimeApiKeyLoginInput({ apiKey })).toEqual({ apiKey })

    for (const value of [
      null,
      {},
      { apiKey, profileId: 'profile-secret' },
      { apiKey: '' },
      { apiKey: ' padded' },
      { apiKey: 'line\nbreak' },
      { apiKey: 'x'.repeat(8 * 1024 + 1) },
    ]) {
      try {
        parseCodexRuntimeApiKeyLoginInput(value)
        throw new Error('Expected API Key input to fail')
      } catch (error) {
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).not.toContain(apiKey)
        expect((error as Error).message).not.toContain('profile-secret')
      }
    }
  })

  test('accepts exact MCP status and OAuth inputs with a closed server-name grammar', () => {
    expect(parseCodexRuntimeMcpStatusInput({ sessionId: 'session-1' })).toEqual({
      sessionId: 'session-1',
    })
    expect(parseCodexRuntimeMcpOAuthInput({
      sessionId: 'session-1',
      serverName: 'github_tools-1',
    })).toEqual({
      sessionId: 'session-1',
      serverName: 'github_tools-1',
    })

    for (const value of [
      null,
      {},
      { sessionId: 'session-1', extra: true },
      { sessionId: 'session-1', serverName: '' },
      { sessionId: 'session-1', serverName: 'has space' },
      { sessionId: 'session-1', serverName: '-leading' },
      { sessionId: 'session-1', serverName: `a${'b'.repeat(64)}` },
      { sessionId: 'session-1', serverName: 'safe', token: 'must-not-parse' },
    ]) {
      expect(() => parseCodexRuntimeMcpOAuthInput(value)).toThrow()
    }
  })
})
