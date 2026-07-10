import type { CodexRuntimeInstallProgress } from './artifacts'
import {
  readCodexRuntimeInstallState,
  resolveCodexRuntimeRoot,
} from './artifacts'
import type { CodexRuntimeDistributionManager } from './artifacts/distribution-manager'
import type {
  CodexAppServerProfileLease,
  CodexAppServerSupervisor,
} from './app-server-supervisor'
import {
  CodexAuthCoordinator,
  type CodexChatgptLoginStart,
  type CodexLoginCompletion,
  type CodexLoginWaitOptions,
  type CodexUiAuthState,
} from './auth-coordinator'
import type {
  CodexProfile,
  CodexProfileLoginStatus,
  CodexProfileStore,
} from './profile-store'

export interface CodexRuntimeSetupSnapshot {
  installed: boolean
  runtimeVersion?: string
  protocolVersion?: string
  rollbackAvailable: boolean
  profileId: string
  loginStatus: CodexProfileLoginStatus
  installAvailable: boolean
}

export interface CodexRuntimeSetupInstallOptions {
  forceCatalogRefresh?: boolean
  signal?: AbortSignal
  onProgress?: (progress: CodexRuntimeInstallProgress) => void
}

export interface CodexRuntimeSetupLoginStart extends CodexChatgptLoginStart {
  profileId: string
}

type SetupProfileStore = Pick<
  CodexProfileStore,
  'getOrCreateDefault' | 'getRuntimeProfile' | 'setLoginStatus'
>

type SetupSupervisor = Pick<CodexAppServerSupervisor, 'getProfileLease'>

type SetupAuthCoordinator = Pick<
  CodexAuthCoordinator,
  | 'startChatgptLogin'
  | 'loginWithApiKey'
  | 'waitForLogin'
  | 'cancelLogin'
  | 'readAccount'
  | 'logout'
  | 'dispose'
>

interface PendingLogin {
  profileId: string
  coordinator: SetupAuthCoordinator
  lease: CodexAppServerProfileLease
  waitStarted: boolean
  closed: boolean
}

export interface CodexRuntimeSetupServiceOptions {
  runtimeRoot?: string
  distribution?: CodexRuntimeDistributionManager | null
  profileStore: SetupProfileStore
  supervisor: SetupSupervisor
  createAuthCoordinator?: (
    lease: CodexAppServerProfileLease,
    profileId: string,
  ) => SetupAuthCoordinator
}

/** Trusted setup boundary used by the hidden Codex setup UI. */
export class CodexRuntimeSetupService {
  readonly runtimeRoot: string

  private readonly distribution: CodexRuntimeDistributionManager | null
  private readonly profileStore: SetupProfileStore
  private readonly supervisor: SetupSupervisor
  private readonly createAuthCoordinator: (
    lease: CodexAppServerProfileLease,
    profileId: string,
  ) => SetupAuthCoordinator
  private readonly pendingLogins = new Map<string, PendingLogin>()
  private pendingProfileId?: string
  private disposed = false

  constructor(options: CodexRuntimeSetupServiceOptions) {
    if (!options || typeof options !== 'object') {
      throw new TypeError('Codex runtime setup options are required')
    }
    this.runtimeRoot = resolveCodexRuntimeRoot(options.runtimeRoot)
    this.distribution = options.distribution ?? null
    this.profileStore = options.profileStore
    this.supervisor = options.supervisor
    this.createAuthCoordinator = options.createAuthCoordinator
      ?? ((lease, profileId) => new CodexAuthCoordinator(
        lease.transport,
        { profileId },
      ))
  }

  async snapshot(): Promise<CodexRuntimeSetupSnapshot> {
    this.assertActive()
    const state = readCodexRuntimeInstallState(this.runtimeRoot)
    const profile = await this.profileStore.getOrCreateDefault()
    return {
      installed: state.active !== null,
      ...(state.active
        ? {
            runtimeVersion: state.active.runtimeVersion,
            protocolVersion: state.active.protocolVersion,
          }
        : {}),
      rollbackAvailable: state.lastKnownGood !== null,
      profileId: profile.id,
      loginStatus: profile.loginStatus,
      installAvailable: this.distribution !== null,
    }
  }

  async install(options: CodexRuntimeSetupInstallOptions = {}): Promise<CodexRuntimeSetupSnapshot> {
    this.assertActive()
    if (!this.distribution) {
      throw new Error('Codex runtime release catalog is not configured')
    }
    await this.distribution.install(options)
    return this.snapshot()
  }

  async startChatgptLogin(): Promise<CodexRuntimeSetupLoginStart> {
    this.assertActive()
    this.assertRuntimeInstalled()
    if (this.pendingProfileId) {
      throw new Error('A Codex ChatGPT login is already pending')
    }

    const profile = await this.profileStore.getOrCreateDefault()
    const runtimeProfile = await this.profileStore.getRuntimeProfile(profile.id)
    const lease = await this.supervisor.getProfileLease(runtimeProfile)
    const coordinator = this.createAuthCoordinator(lease, profile.id)
    try {
      const started = await coordinator.startChatgptLogin()
      const pending: PendingLogin = {
        profileId: profile.id,
        coordinator,
        lease,
        waitStarted: false,
        closed: false,
      }
      this.pendingLogins.set(started.loginId, pending)
      this.pendingProfileId = profile.id
      return { ...started, profileId: profile.id }
    } catch (error) {
      coordinator.dispose()
      lease.release()
      throw error
    }
  }

  async waitForLogin(
    loginId: string,
    options: CodexLoginWaitOptions = {},
  ): Promise<CodexLoginCompletion> {
    this.assertActive()
    const pending = this.requirePending(loginId)
    if (pending.waitStarted) throw new Error('Codex login wait is already active')
    pending.waitStarted = true
    try {
      const completion = await pending.coordinator.waitForLogin(loginId, options)
      await this.profileStore.setLoginStatus(
        pending.profileId,
        completion.status === 'succeeded' ? 'signed-in' : 'signed-out',
      )
      return completion
    } catch (error) {
      await pending.coordinator.cancelLogin(loginId).catch(() => undefined)
      await this.profileStore.setLoginStatus(pending.profileId, 'signed-out').catch(() => undefined)
      throw error
    } finally {
      this.closePending(loginId, pending)
    }
  }

  async cancelLogin(loginId: string): Promise<void> {
    this.assertActive()
    const pending = this.requirePending(loginId)
    try {
      await pending.coordinator.cancelLogin(loginId)
      await this.profileStore.setLoginStatus(pending.profileId, 'signed-out')
    } finally {
      this.closePending(loginId, pending)
    }
  }

  async readAccount(): Promise<CodexUiAuthState> {
    this.assertActive()
    this.assertRuntimeInstalled()
    return this.withDefaultCoordinator(async (profile, coordinator) => {
      const state = await coordinator.readAccount()
      await this.profileStore.setLoginStatus(profile.id, loginStatusForAuthState(state))
      return state
    })
  }

  async loginWithApiKey(apiKey: string): Promise<CodexUiAuthState> {
    this.assertActive()
    this.assertRuntimeInstalled()
    if (this.pendingProfileId) {
      throw new Error('A Codex ChatGPT login is already pending')
    }
    return this.withDefaultCoordinator(async (profile, coordinator) => {
      const state = await coordinator.loginWithApiKey(profile.id, apiKey)
      this.assertActive()
      if (state.status !== 'signed-in' || state.authMethod !== 'api-key') {
        throw new Error('Codex API Key login did not produce a signed-in account')
      }
      await this.profileStore.setLoginStatus(profile.id, 'signed-in')
      return state
    })
  }

  async logout(): Promise<CodexUiAuthState> {
    this.assertActive()
    this.assertRuntimeInstalled()
    return this.withDefaultCoordinator(async (profile, coordinator) => {
      const state = await coordinator.logout()
      await this.profileStore.setLoginStatus(profile.id, 'signed-out')
      return state
    })
  }

  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const pending = [...this.pendingLogins.entries()]
    this.pendingLogins.clear()
    this.pendingProfileId = undefined
    await Promise.allSettled(pending.map(async ([loginId, login]) => {
      try {
        await login.coordinator.cancelLogin(loginId)
      } finally {
        this.closePending(loginId, login)
      }
    }))
  }

  private async withDefaultCoordinator<T>(
    operation: (profile: CodexProfile, coordinator: SetupAuthCoordinator) => Promise<T>,
  ): Promise<T> {
    const profile = await this.profileStore.getOrCreateDefault()
    const runtimeProfile = await this.profileStore.getRuntimeProfile(profile.id)
    const lease = await this.supervisor.getProfileLease(runtimeProfile)
    const coordinator = this.createAuthCoordinator(lease, profile.id)
    try {
      return await operation(profile, coordinator)
    } finally {
      coordinator.dispose()
      lease.release()
    }
  }

  private closePending(loginId: string, pending: PendingLogin): void {
    if (pending.closed) return
    pending.closed = true
    if (this.pendingLogins.get(loginId) === pending) this.pendingLogins.delete(loginId)
    if (this.pendingProfileId === pending.profileId) this.pendingProfileId = undefined
    pending.coordinator.dispose()
    pending.lease.release()
  }

  private requirePending(loginId: string): PendingLogin {
    if (typeof loginId !== 'string' || loginId.trim().length === 0) {
      throw new Error('Codex loginId is required')
    }
    const pending = this.pendingLogins.get(loginId)
    if (!pending || pending.closed) throw new Error('Codex login is not pending')
    return pending
  }

  private assertRuntimeInstalled(): void {
    if (readCodexRuntimeInstallState(this.runtimeRoot).active) return
    throw new Error('Codex runtime is not installed')
  }

  private assertActive(): void {
    if (!this.disposed) return
    throw new Error('Codex runtime setup service is disposed')
  }
}

function loginStatusForAuthState(state: CodexUiAuthState): CodexProfileLoginStatus {
  if (state.status === 'signed-in') return 'signed-in'
  if (state.status === 'signed-out') return 'signed-out'
  return 'unknown'
}
