import { describe, expect, test } from 'bun:test'
import {
  parseCodexRuntimeBindSessionInput,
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
})
