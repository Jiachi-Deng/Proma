import { afterEach, describe, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  CODEX_PROFILE_STATE_SCHEMA_VERSION,
  CodexProfileStore,
} from './profile-store'

const tempDirs: string[] = []

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) rmSync(tempDir, { recursive: true, force: true })
})

describe('CodexProfileStore', () => {
  test('creates one anonymous default profile with private state and CODEX_HOME permissions', async () => {
    const root = createRoot('profiles')
    const store = createStore(root, ['profile-default'])

    const profile = await store.getOrCreateDefault()

    expect(profile).toEqual({
      id: 'profile-default',
      codexHome: path.join(root, 'homes', 'profile-default'),
      loginStatus: 'unknown',
      isDefault: true,
      createdAt: '2026-01-02T03:04:05.000Z',
      updatedAt: '2026-01-02T03:04:05.000Z',
    })
    expect(statSync(root).mode & 0o777).toBe(0o700)
    expect(statSync(profile.codexHome).mode & 0o777).toBe(0o700)
    expect(statSync(store.statePath).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(store.statePath, 'utf-8'))).toEqual({
      schemaVersion: CODEX_PROFILE_STATE_SCHEMA_VERSION,
      profiles: [{
        id: 'profile-default',
        loginStatus: 'unknown',
        isDefault: true,
        createdAt: '2026-01-02T03:04:05.000Z',
        updatedAt: '2026-01-02T03:04:05.000Z',
      }],
    })
  })

  test('reopens the existing default without creating another profile', async () => {
    const root = createRoot('profiles')
    await createStore(root, ['profile-default']).getOrCreateDefault()

    const reopened = createStore(root, ['profile-should-not-be-used'])
    expect((await reopened.getOrCreateDefault()).id).toBe('profile-default')
    expect(await reopened.list()).toHaveLength(1)
  })

  test('stores only the minimal login status and never provider account details', async () => {
    const root = createRoot('profiles')
    const store = createStore(root, ['profile-default'])
    const profile = await store.getOrCreateDefault()

    const updated = await store.setLoginStatus(profile.id, 'signed-in')

    expect(updated.loginStatus).toBe('signed-in')
    const persisted = readFileSync(store.statePath, 'utf-8')
    expect(persisted).not.toContain('email')
    expect(persisted).not.toContain('token')
    expect(persisted).not.toContain('key')
    expect(persisted).not.toContain('secret')
  })

  test('supports multiple isolated homes while retaining exactly one default', async () => {
    const root = createRoot('profiles')
    const store = createStore(root, ['profile-first', 'profile-second'])

    const first = await store.createProfile()
    const second = await store.createProfile()

    expect(first.isDefault).toBe(true)
    expect(second.isDefault).toBe(false)
    expect(first.codexHome).not.toBe(second.codexHome)
    expect(await store.getRuntimeProfile(second.id)).toEqual({
      id: 'profile-second',
      codexHome: second.codexHome,
    })
  })

  test('rejects unknown credential-like fields instead of preserving them', async () => {
    const root = createRoot('profiles')
    mkdirSync(root, { recursive: true })
    writeFileSync(path.join(root, 'profiles.json'), JSON.stringify({
      schemaVersion: CODEX_PROFILE_STATE_SCHEMA_VERSION,
      profiles: [{
        id: 'profile-default',
        loginStatus: 'signed-in',
        isDefault: true,
        createdAt: '2026-01-02T03:04:05.000Z',
        updatedAt: '2026-01-02T03:04:05.000Z',
        accessToken: 'must-not-load',
      }],
    }))

    await expect(createStore(root, []).list()).rejects.toThrow('unknown fields')
  })

  test('rejects symlinked profile homes instead of following them', async () => {
    const root = createRoot('profiles')
    const outside = createRoot('outside')
    mkdirSync(path.join(root, 'homes'), { recursive: true })
    symlinkSync(outside, path.join(root, 'homes', 'profile-default'))
    const store = createStore(root, ['profile-default'])

    await expect(store.getOrCreateDefault()).rejects.toThrow('must be a real directory')
    expect(existsSync(path.join(outside, 'config.toml'))).toBe(false)
  })
})

function createRoot(name: string): string {
  const root = mkdtempSync(path.join(tmpdir(), `proma-codex-${name}-`))
  tempDirs.push(root)
  return root
}

function createStore(rootDir: string, ids: string[]): CodexProfileStore {
  let index = 0
  return new CodexProfileStore({
    rootDir,
    now: () => new Date('2026-01-02T03:04:05.000Z'),
    createId: () => ids[index++] ?? 'profile-exhausted',
  })
}
