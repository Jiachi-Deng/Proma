import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
} from 'node:fs/promises'
import path from 'node:path'

export const CODEX_PROFILE_STATE_SCHEMA_VERSION = 'codex-profile-registry-v1' as const

export type CodexProfileLoginStatus = 'unknown' | 'signed-out' | 'signed-in'

export interface CodexProfile {
  id: string
  codexHome: string
  loginStatus: CodexProfileLoginStatus
  isDefault: boolean
  createdAt: string
  updatedAt: string
}

interface StoredCodexProfile {
  id: string
  loginStatus: CodexProfileLoginStatus
  isDefault: boolean
  createdAt: string
  updatedAt: string
}

interface CodexProfileState {
  schemaVersion: typeof CODEX_PROFILE_STATE_SCHEMA_VERSION
  profiles: StoredCodexProfile[]
}

export interface CodexProfileStoreOptions {
  rootDir: string
  now?: () => Date
  createId?: () => string
}

const PROFILE_ID_PATTERN = /^profile-[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/
const STATE_FILE_NAME = 'profiles.json'
const PROFILE_DIRECTORY = 'homes'
const operationTails = new Map<string, Promise<void>>()

export class CodexProfileStore {
  readonly rootDir: string
  readonly statePath: string
  readonly profilesRoot: string

  private readonly now: () => Date
  private readonly createId: () => string

  constructor(options: CodexProfileStoreOptions) {
    if (!options.rootDir?.trim()) throw new TypeError('Codex profile rootDir is required')
    this.rootDir = path.resolve(options.rootDir)
    this.statePath = path.join(this.rootDir, STATE_FILE_NAME)
    this.profilesRoot = path.join(this.rootDir, PROFILE_DIRECTORY)
    this.now = options.now ?? (() => new Date())
    this.createId = options.createId ?? (() => `profile-${randomUUID()}`)
  }

  list(): Promise<CodexProfile[]> {
    return this.withLock(async () => {
      const state = await this.readState()
      return state.profiles.map((profile) => this.publicProfile(profile))
    })
  }

  getOrCreateDefault(): Promise<CodexProfile> {
    return this.withLock(async () => {
      const state = await this.readState()
      const existing = state.profiles.find((profile) => profile.isDefault)
      if (existing) {
        await this.ensureProfileHome(existing.id)
        return this.publicProfile(existing)
      }

      const id = this.requireProfileId(this.createId())
      if (state.profiles.some((profile) => profile.id === id)) {
        throw new Error(`Codex profile id already exists: ${id}`)
      }
      const timestamp = this.timestamp()
      const created: StoredCodexProfile = {
        id,
        loginStatus: 'unknown',
        isDefault: true,
        createdAt: timestamp,
        updatedAt: timestamp,
      }
      state.profiles.push(created)
      await this.ensureProfileHome(id)
      await this.writeState(state)
      return this.publicProfile(created)
    })
  }

  createProfile(): Promise<CodexProfile> {
    return this.withLock(async () => {
      const state = await this.readState()
      const id = this.requireProfileId(this.createId())
      if (state.profiles.some((profile) => profile.id === id)) {
        throw new Error(`Codex profile id already exists: ${id}`)
      }
      const timestamp = this.timestamp()
      const created: StoredCodexProfile = {
        id,
        loginStatus: 'unknown',
        isDefault: state.profiles.length === 0,
        createdAt: timestamp,
        updatedAt: timestamp,
      }
      state.profiles.push(created)
      await this.ensureProfileHome(id)
      await this.writeState(state)
      return this.publicProfile(created)
    })
  }

  setLoginStatus(id: string, loginStatus: CodexProfileLoginStatus): Promise<CodexProfile> {
    return this.withLock(async () => {
      this.requireLoginStatus(loginStatus)
      const profileId = this.requireProfileId(id)
      const state = await this.readState()
      const profile = state.profiles.find((candidate) => candidate.id === profileId)
      if (!profile) throw new Error(`Codex profile does not exist: ${profileId}`)
      profile.loginStatus = loginStatus
      profile.updatedAt = this.timestamp()
      await this.ensureProfileHome(profileId)
      await this.writeState(state)
      return this.publicProfile(profile)
    })
  }

  getRuntimeProfile(id: string): Promise<{ id: string; codexHome: string }> {
    return this.withLock(async () => {
      const profileId = this.requireProfileId(id)
      const state = await this.readState()
      if (!state.profiles.some((profile) => profile.id === profileId)) {
        throw new Error(`Codex profile does not exist: ${profileId}`)
      }
      const codexHome = await this.ensureProfileHome(profileId)
      return { id: profileId, codexHome }
    })
  }

  private publicProfile(profile: StoredCodexProfile): CodexProfile {
    return {
      ...profile,
      codexHome: path.join(this.profilesRoot, profile.id),
    }
  }

  private async readState(): Promise<CodexProfileState> {
    let content: string
    try {
      const metadata = await lstat(this.statePath)
      if (!metadata.isFile() || metadata.isSymbolicLink()) {
        throw new Error('Codex profile state must be a regular file')
      }
      content = await readFile(this.statePath, 'utf-8')
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        return { schemaVersion: CODEX_PROFILE_STATE_SCHEMA_VERSION, profiles: [] }
      }
      throw error
    }

    let value: unknown
    try {
      value = JSON.parse(content)
    } catch (error) {
      throw new Error('Codex profile state is malformed', { cause: error })
    }
    return this.parseState(value)
  }

  private parseState(value: unknown): CodexProfileState {
    const state = requireRecord(value, 'Codex profile state')
    assertExactKeys(state, ['schemaVersion', 'profiles'], 'Codex profile state')
    if (state.schemaVersion !== CODEX_PROFILE_STATE_SCHEMA_VERSION) {
      throw new Error('Unsupported Codex profile state schema')
    }
    if (!Array.isArray(state.profiles) || state.profiles.length > 32) {
      throw new Error('Codex profile state profiles must be a bounded array')
    }

    const ids = new Set<string>()
    let defaultCount = 0
    const profiles = state.profiles.map((entry, index): StoredCodexProfile => {
      const profile = requireRecord(entry, `Codex profile ${index}`)
      assertExactKeys(
        profile,
        ['id', 'loginStatus', 'isDefault', 'createdAt', 'updatedAt'],
        `Codex profile ${index}`,
      )
      const id = this.requireProfileId(profile.id)
      if (ids.has(id)) throw new Error(`Duplicate Codex profile id: ${id}`)
      ids.add(id)
      this.requireLoginStatus(profile.loginStatus)
      if (typeof profile.isDefault !== 'boolean') throw new Error('Codex profile isDefault must be boolean')
      if (profile.isDefault) defaultCount += 1
      return {
        id,
        loginStatus: profile.loginStatus,
        isDefault: profile.isDefault,
        createdAt: requireIsoTimestamp(profile.createdAt, 'Codex profile createdAt'),
        updatedAt: requireIsoTimestamp(profile.updatedAt, 'Codex profile updatedAt'),
      }
    })
    if (defaultCount > 1 || (profiles.length > 0 && defaultCount !== 1)) {
      throw new Error('Codex profile state must contain exactly one default profile')
    }
    return { schemaVersion: CODEX_PROFILE_STATE_SCHEMA_VERSION, profiles }
  }

  private async writeState(state: CodexProfileState): Promise<void> {
    await this.ensurePrivateDirectory(this.rootDir, 'Codex profile root')
    const temporaryPath = `${this.statePath}.tmp-${process.pid}-${randomUUID()}`
    const handle = await open(
      temporaryPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    )
    try {
      await handle.writeFile(`${JSON.stringify(state, null, 2)}\n`, 'utf-8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    try {
      await rename(temporaryPath, this.statePath)
      await chmod(this.statePath, 0o600)
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => undefined)
    }
  }

  private async ensureProfileHome(id: string): Promise<string> {
    await this.ensurePrivateDirectory(this.rootDir, 'Codex profile root')
    await this.ensurePrivateDirectory(this.profilesRoot, 'Codex profile homes root')
    const codexHome = path.join(this.profilesRoot, this.requireProfileId(id))
    await this.ensurePrivateDirectory(codexHome, 'CODEX_HOME')
    return codexHome
  }

  private async ensurePrivateDirectory(directory: string, label: string): Promise<void> {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const metadata = await lstat(directory)
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new Error(`${label} must be a real directory`)
    }
    await chmod(directory, 0o700)
  }

  private requireProfileId(value: unknown): string {
    if (typeof value !== 'string' || !PROFILE_ID_PATTERN.test(value)) {
      throw new Error('Codex profile id is invalid')
    }
    return value
  }

  private requireLoginStatus(value: unknown): asserts value is CodexProfileLoginStatus {
    if (value !== 'unknown' && value !== 'signed-out' && value !== 'signed-in') {
      throw new Error('Codex profile loginStatus is invalid')
    }
  }

  private timestamp(): string {
    const timestamp = this.now().toISOString()
    return requireIsoTimestamp(timestamp, 'Codex profile timestamp')
  }

  private withLock<T>(operation: () => Promise<T>): Promise<T> {
    const previous = operationTails.get(this.rootDir) ?? Promise.resolve()
    const result = previous.then(operation)
    const tail = result.then(
      () => undefined,
      () => undefined,
    )
    operationTails.set(this.rootDir, tail)
    void tail.then(() => {
      if (operationTails.get(this.rootDir) === tail) operationTails.delete(this.rootDir)
    })
    return result
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function assertExactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const allowed = new Set(keys)
  const unknown = Object.keys(value).filter((key) => !allowed.has(key))
  if (unknown.length > 0) throw new Error(`${label} contains unknown fields: ${unknown.sort().join(', ')}`)
}

function requireIsoTimestamp(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} must be an ISO timestamp`)
  const date = new Date(value)
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== value) {
    throw new Error(`${label} must be an ISO timestamp`)
  }
  return value
}
