import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { CodexAppServerProfileLease } from './app-server-supervisor'
import type { CodexLoginCompletion, CodexUiAuthState } from './auth-coordinator'
import { CodexProfileStore } from './profile-store'
import { CodexRuntimeSetupService } from './runtime-setup-service'

let root = ''

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = ''
})

describe('CodexRuntimeSetupService', () => {
  test('reports an uninstalled runtime without exposing process details', async () => {
    const fixture = createFixture()
    const snapshot = await fixture.service.snapshot()
    expect(snapshot).toMatchObject({
      installed: false,
      rollbackAvailable: false,
      loginStatus: 'unknown',
      installAvailable: false,
    })
    expect(snapshot).not.toHaveProperty('entrypointPath')
  })

  test('holds one profile lease from login start through successful completion', async () => {
    const fixture = createFixture({ installed: true })
    const started = await fixture.service.startChatgptLogin()
    expect(started).toEqual({
      loginId: 'login-1',
      authUrl: 'https://auth.openai.com/oauth/authorize',
      profileId: fixture.profileId,
    })
    expect(fixture.releases).toBe(0)
    await expect(fixture.service.startChatgptLogin()).rejects.toThrow('already pending')

    fixture.complete({ loginId: 'login-1', status: 'succeeded' })
    expect(await fixture.service.waitForLogin('login-1')).toEqual({
      loginId: 'login-1',
      status: 'succeeded',
    })
    expect(fixture.releases).toBe(1)
    expect((await fixture.profileStore.getOrCreateDefault()).loginStatus).toBe('signed-in')
  })

  test('cancels a pending login, stores signed-out, and releases exactly once', async () => {
    const fixture = createFixture({ installed: true })
    await fixture.service.startChatgptLogin()
    await fixture.service.cancelLogin('login-1')
    expect(fixture.cancelCalls).toEqual(['login-1'])
    expect(fixture.releases).toBe(1)
    expect((await fixture.profileStore.getOrCreateDefault()).loginStatus).toBe('signed-out')
    await expect(fixture.service.cancelLogin('login-1')).rejects.toThrow('not pending')
  })

  test('reads and logs out through short-lived leases without exposing account identity', async () => {
    const fixture = createFixture({ installed: true })
    expect(await fixture.service.readAccount()).toEqual({
      status: 'signed-in',
      authMethod: 'chatgpt',
      planType: 'plus',
    })
    expect(await fixture.service.logout()).toEqual({
      status: 'signed-out',
      requiresOpenaiAuth: true,
    })
    expect(fixture.releases).toBe(2)
    expect((await fixture.profileStore.getOrCreateDefault()).loginStatus).toBe('signed-out')
  })

  test('binds API Key login to the default profile and persists signed-in only after confirmation', async () => {
    const fixture = createFixture({ installed: true })
    expect(await fixture.service.loginWithApiKey('sk-setup-secret')).toEqual({
      status: 'signed-in',
      authMethod: 'api-key',
      planType: null,
    })
    expect(fixture.apiKeyProfiles).toEqual(['profile-test'])
    expect(fixture.releases).toBe(1)
    expect((await fixture.profileStore.getOrCreateDefault()).loginStatus).toBe('signed-in')
    expect(JSON.stringify({
      profiles: fixture.apiKeyProfiles,
      snapshot: await fixture.service.snapshot(),
    })).not.toContain('setup-secret')
  })

  test('preserves the prior profile state when API Key confirmation fails', async () => {
    const fixture = createFixture({
      installed: true,
      apiKeyError: new Error('provider failed'),
    })
    const profile = await fixture.profileStore.getOrCreateDefault()
    await fixture.profileStore.setLoginStatus(profile.id, 'signed-in')

    await expect(fixture.service.loginWithApiKey('sk-failed-secret'))
      .rejects.toThrow('provider failed')
    expect(fixture.releases).toBe(1)
    expect((await fixture.profileStore.getOrCreateDefault()).loginStatus).toBe('signed-in')
  })

  test('does not overlap API Key login with a pending ChatGPT OAuth flow', async () => {
    const fixture = createFixture({ installed: true })
    await fixture.service.startChatgptLogin()

    await expect(fixture.service.loginWithApiKey('sk-overlap-secret'))
      .rejects.toThrow('already pending')
    expect(fixture.apiKeyProfiles).toEqual([])
    await fixture.service.cancelLogin('login-1')
  })

  test('dispose cancels pending login and makes later operations fail closed', async () => {
    const fixture = createFixture({ installed: true })
    await fixture.service.startChatgptLogin()
    await fixture.service.dispose()
    await fixture.service.dispose()
    expect(fixture.cancelCalls).toEqual(['login-1'])
    expect(fixture.releases).toBe(1)
    await expect(fixture.service.snapshot()).rejects.toThrow('disposed')
  })

  test('a failed wait cancels the server login before releasing its lease', async () => {
    const fixture = createFixture({ installed: true, waitError: new Error('wait timed out') })
    await fixture.service.startChatgptLogin()
    await expect(fixture.service.waitForLogin('login-1')).rejects.toThrow('wait timed out')
    expect(fixture.cancelCalls).toEqual(['login-1'])
    expect(fixture.releases).toBe(1)
    expect((await fixture.profileStore.getOrCreateDefault()).loginStatus).toBe('signed-out')
  })
})

function createFixture(options: {
  installed?: boolean
  waitError?: Error
  apiKeyError?: Error
} = {}) {
  root = mkdtempSync(path.join(tmpdir(), 'proma-codex-setup-service-'))
  const runtimeRoot = path.join(root, 'runtime')
  if (options.installed) writeInstalledState(runtimeRoot)
  const profileStore = new CodexProfileStore({
    rootDir: path.join(root, 'profiles'),
    createId: () => 'profile-test',
    now: () => new Date('2026-07-09T00:00:00.000Z'),
  })
  let releases = 0
  const cancelCalls: string[] = []
  const apiKeyProfiles: string[] = []
  let resolveCompletion: ((value: CodexLoginCompletion) => void) | undefined
  const completion = new Promise<CodexLoginCompletion>((resolve) => {
    resolveCompletion = resolve
  })
  const lease = {
    profileId: 'profile-test',
    codexHome: path.join(root, 'profiles', 'homes', 'profile-test'),
    transport: {},
    acquireTurn: async () => { throw new Error('unused') },
    withTurn: async () => { throw new Error('unused') },
    release: () => { releases += 1 },
  } as unknown as CodexAppServerProfileLease
  const authState: CodexUiAuthState = {
    status: 'signed-in',
    authMethod: 'chatgpt',
    planType: 'plus',
  }
  const service = new CodexRuntimeSetupService({
    runtimeRoot,
    profileStore,
    supervisor: { getProfileLease: async () => lease },
    createAuthCoordinator: (_lease, profileId) => ({
      startChatgptLogin: async () => ({
        loginId: 'login-1',
        authUrl: 'https://auth.openai.com/oauth/authorize',
      }),
      waitForLogin: async () => {
        if (options.waitError) throw options.waitError
        return completion
      },
      loginWithApiKey: async (requestedProfileId) => {
        apiKeyProfiles.push(requestedProfileId)
        expect(requestedProfileId).toBe(profileId)
        if (options.apiKeyError) throw options.apiKeyError
        return { status: 'signed-in', authMethod: 'api-key', planType: null }
      },
      cancelLogin: async (loginId) => {
        cancelCalls.push(loginId)
        return 'canceled'
      },
      readAccount: async () => authState,
      logout: async () => ({ status: 'signed-out', requiresOpenaiAuth: true }),
      dispose: () => undefined,
    }),
  })

  return {
    service,
    profileStore,
    profileId: 'profile-test',
    cancelCalls,
    apiKeyProfiles,
    complete(value: CodexLoginCompletion) { resolveCompletion?.(value) },
    get releases() { return releases },
  }
}

function writeInstalledState(runtimeRoot: string): void {
  mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 })
  writeFileSync(path.join(runtimeRoot, 'install-state.json'), JSON.stringify({
    schemaVersion: 'codex-runtime-install-state-v1',
    active: {
      runtimeId: 'codex',
      runtimeVersion: '0.139.0',
      protocolVersion: '0.139.0-stable',
      adapterVersion: '1',
      platform: 'darwin-arm64',
      archiveSha256: 'a'.repeat(64),
      archiveSizeBytes: 1,
      sourceUrl: 'https://example.test/codex.zip',
      entrypointSha256: 'b'.repeat(64),
      installPath: path.join(runtimeRoot, 'versions', '0.139.0', 'darwin-arm64'),
      entrypointPath: path.join(runtimeRoot, 'versions', '0.139.0', 'darwin-arm64', 'bin', 'codex'),
      activatedAt: '2026-07-09T00:00:00.000Z',
      detachedSignature: {
        algorithm: 'ed25519',
        keyId: 'proma-codex-runtime-release-2026-07',
        url: 'https://example.test/codex.sig',
      },
      provenance: {
        sourceRepository: 'https://github.com/openai/codex',
        sourceRevision: 'rust-v0.139.0',
      },
      license: { spdxId: 'Apache-2.0' },
    },
    lastKnownGood: null,
  }))
}
