import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, realpath } from 'node:fs/promises'
import type {
  HostAppActionResult,
  HostAppErrorInfo,
  HostAppId,
  HostAppAdapterManifest,
  HostAppInstallProgressPayload,
  HostAppManifest,
  HostAppModuleCatalog,
  HostAppResourceDependencyInfo,
  HostAppRuntimeDependencyInfo,
  HostAppRuntimeInfo,
  HostAppState,
} from '@proma/shared'
import { listHostApps, resolveSimulatorRoot, type HostAppRegistryOptions } from './registry'
import { checkHttpHealth } from './health'
import { startHostAppProcess, type HostAppProcessHandle, type HostAppProcessSpec } from './process'
import {
  assertLoopbackUrl,
  buildHostAppEnv,
  resolveHostAppLogPath,
  resolveOpenDesignNamespace,
  validateLoopbackUrl,
} from './security'
import { getHostAppAdapter, type HostAppAdapter, type HostAppAdapterContext } from './adapters'
import { checkHostAppRequirements } from './requirements'
import {
  hasHostAppRollbackBackup,
  installHostAppPackage,
  readHostAppInstalledPackageRecord,
  rollbackHostAppPackage,
} from './installer'
import { resolveInstalledPackageLaunchManifest } from './package-metadata'
import { isHostAppCatalogVersionNewer } from './version-policy'
import { installResourcePackDependency, readResourcePackInstalledRecord } from './resource-pack-installer'
import { resolveResourcePackDependencies } from './resource-packs'
import {
  installRuntimePack,
  readRuntimePackInstalledRecord,
  repairRuntimePackFromLastKnownGood,
} from './runtime-pack-installer'
import {
  findRuntimePackDefinitionForDependency,
  resolveRuntimePackDependencies,
  selectRuntimePackCatalogArtifact,
} from './runtime-packs'

interface ManagedHostApp {
  state: HostAppState
  process?: HostAppProcessHandle
  hostAgentLifecycleId?: string
}

type HostAppHealthMonitorTimer = ReturnType<typeof setInterval>

export interface HostAppRuntimeManagerOptions extends HostAppRegistryOptions {
  hostStateDir?: string
  promaOrigin?: string
  runtimePathPrefixes?: Partial<Record<HostAppId, string[]>>
  runtimeDependencyErrors?: Partial<Record<HostAppId, HostAppErrorInfo>>
  resourceDependencyErrors?: Partial<Record<HostAppId, HostAppErrorInfo>>
  resourcePackResourcesDirs?: string[]
  adapterProfileOverrides?: Partial<Record<HostAppId, string>>
  healthMonitorIntervalMs?: number
  hostAgentAccess?: HostAppAgentAccess | null
}

export interface HostAppAgentAccess {
  issueForLaunch(input: {
    readonly lifecycleId: string
    readonly workspaceRoots: readonly string[]
  }): Promise<{
    readonly grantId: string
    readonly env: Readonly<{
      PROMA_HOST_AGENT_BASE_URL: string
      PROMA_HOST_AGENT_TOKEN_FILE: string
    }>
  }>
  revokeLifecycle(lifecycleId: string): Promise<void>
}

export interface HostAppInstallOptions {
  onProgress?: (payload: HostAppInstallProgressPayload) => void
  force?: boolean
}

export class HostAppRuntimeManager {
  private readonly apps = new Map<HostAppId, ManagedHostApp>()
  private readonly installControllers = new Map<HostAppId, AbortController>()
  private readonly simulatorRoot: string
  private readonly hostStateDir: string
  private readonly openDesignNamespace: string
  private readonly promaOrigin: string
  private runtimePathPrefixes: Partial<Record<HostAppId, string[]>>
  private runtimeDependencyErrors: Partial<Record<HostAppId, HostAppErrorInfo>>
  private resourceDependencyErrors: Partial<Record<HostAppId, HostAppErrorInfo>>
  private readonly resourcePackResourcesDirs: string[]
  private readonly adapterProfileOverrides: Partial<Record<HostAppId, string>>
  private readonly healthMonitorIntervalMs: number
  private readonly hostAgentAccess: HostAppAgentAccess | null
  private readonly healthMonitorTimers = new Map<HostAppId, HostAppHealthMonitorTimer>()
  private readonly adapterReadinessChecks = new Set<HostAppId>()
  private readonly registryOptions: HostAppRegistryOptions

  constructor(options: HostAppRuntimeManagerOptions = {}) {
    this.simulatorRoot = options.simulatorRoot ?? resolveSimulatorRoot(options.startDir)
    this.hostStateDir =
      options.hostStateDir ?? path.join(os.homedir(), '.proma', 'simulator-host')
    this.openDesignNamespace = resolveOpenDesignNamespace(this.hostStateDir)
    this.promaOrigin = options.promaOrigin ?? 'http://127.0.0.1'
    this.runtimePathPrefixes = options.runtimePathPrefixes ?? {}
    this.runtimeDependencyErrors = options.runtimeDependencyErrors ?? {}
    this.resourceDependencyErrors = options.resourceDependencyErrors ?? {}
    this.resourcePackResourcesDirs = normalizeResourcePackResourcesDirs(
      options.resourcePackResourcesDirs,
      this.hostStateDir,
    )
    this.adapterProfileOverrides = options.adapterProfileOverrides ?? {}
    this.healthMonitorIntervalMs = options.healthMonitorIntervalMs ?? 5000
    this.hostAgentAccess = options.hostAgentAccess ?? null
    this.registryOptions = {
      simulatorRoot: this.simulatorRoot,
      manifests: options.manifests,
      moduleCatalog: options.moduleCatalog,
      allowedWorkspaceRoots: options.allowedWorkspaceRoots,
    }
  }

  list(): HostAppState[] {
    return this.syncDiscoveredApps()
  }

  get(id: HostAppId): HostAppState | null {
    return this.syncDiscoveredApps().find((app) => app.id === id) ?? null
  }

  setModuleCatalog(moduleCatalog: HostAppModuleCatalog | null): void {
    this.registryOptions.moduleCatalog = moduleCatalog
    this.syncDiscoveredApps()
  }

  setRuntimeDependencyResolution(options: Pick<
    HostAppRuntimeManagerOptions,
    'runtimePathPrefixes' | 'runtimeDependencyErrors' | 'resourceDependencyErrors'
  >): void {
    this.runtimePathPrefixes = options.runtimePathPrefixes ?? {}
    this.runtimeDependencyErrors = options.runtimeDependencyErrors ?? {}
    this.resourceDependencyErrors = options.resourceDependencyErrors ?? {}
  }

  async start(id: HostAppId, projectDir?: string): Promise<HostAppActionResult> {
    const current = this.get(id)
    if (!current) return this.errorResult(id, 'HOST_APP_UNKNOWN', `未知模块: ${id}`)
    if (current.installation?.state === 'not-installed') {
      return {
        ok: false,
        app: current,
        error: current.lastError ?? {
          code: 'HOST_APP_NOT_INSTALLED',
          message: `模块尚未安装: ${current.manifest?.name ?? id}`,
          details: current.installation?.message,
        },
      }
    }
    if (current.status === 'missing') return { ok: false, app: current, error: current.lastError }
    if (current.status === 'running' || current.status === 'active') return { ok: true, app: current }
    if (current.manifest?.kind === 'host') return { ok: true, app: current }
    const dependencyError = this.dependencyErrorFor(id)
    if (dependencyError) {
      const failedState = this.updateState(id, {
        ...current,
        status: 'error',
        lastError: dependencyError,
        runtime: {
          ...current.runtime,
          updatedAt: new Date().toISOString(),
        },
      })
      return { ok: false, app: failedState, error: dependencyError }
    }

    const discoveredManifest = current.manifest
    if (!discoveredManifest) return this.errorResult(id, 'HOST_APP_MANIFEST_MISSING', `模块缺少 manifest: ${id}`)
    let manifest: HostAppManifest
    try {
      manifest = this.resolveLaunchManifest(discoveredManifest)
    } catch (error) {
      return this.errorResult(
        id,
        'HOST_APP_PROFILE_INVALID',
        error instanceof Error ? error.message : `模块启动 profile 无效: ${id}`,
      )
    }

    const packageLaunch = resolveInstalledPackageLaunchManifest(manifest, {
      workspaceRoot: this.resolveWorkspaceRoot(manifest),
    })
    if (!packageLaunch.ok) {
      const failedState = this.updateState(id, {
        ...current,
        manifest,
        status: 'error',
        lastError: packageLaunch.error,
        runtime: {
          ...current.runtime,
          updatedAt: new Date().toISOString(),
        },
      })
      return { ok: false, app: failedState, error: packageLaunch.error }
    }

    manifest = packageLaunch.value.manifest
    const launchState = { ...current, manifest }
    if (!manifest.adapter.command) {
      return this.errorResult(id, 'HOST_APP_COMMAND_MISSING', `模块缺少启动命令: ${id}`)
    }

    const requirementError = await checkHostAppRequirements(manifest, {
      cwd: this.resolveCwd(manifest),
      env: this.buildEnv(manifest),
      workspaceRoot: this.resolveWorkspaceRoot(manifest),
    })
    if (requirementError) {
      const failedState = this.updateState(id, {
        ...launchState,
        status: 'error',
        lastError: requirementError,
        runtime: {
          ...launchState.runtime,
          updatedAt: new Date().toISOString(),
        },
      })
      return { ok: false, app: failedState, error: requirementError }
    }

    const startingState = this.updateState(id, {
      ...launchState,
      status: 'starting',
      lastError: undefined,
      runtime: {
        ...launchState.runtime,
        updatedAt: new Date().toISOString(),
      },
    })

    let hostAgentLaunch: {
      readonly lifecycleId: string
      readonly env: NodeJS.ProcessEnv
    } | undefined
    try {
      const adapter = getHostAppAdapter(manifest.adapter.type)
      const adapterContext = this.createAdapterContext(manifest, projectDir)
      hostAgentLaunch = await this.prepareHostAgentLaunch(manifest)
      const processHandle = await startHostAppProcess(
        this.createLaunchSpec(
          manifest,
          projectDir,
          adapter,
          adapterContext,
          hostAgentLaunch?.env,
        ),
      )

      const spawnedState = this.updateState(id, {
        ...startingState,
        status: adapter ? 'starting' : 'running',
        runtime: {
          ...startingState.runtime,
          pid: processHandle.child.pid,
          logPath: processHandle.logPath,
          startedAt: processHandle.startedAt,
          updatedAt: new Date().toISOString(),
        },
      })

      this.apps.set(id, {
        state: spawnedState,
        process: processHandle,
        ...(hostAgentLaunch
          ? { hostAgentLifecycleId: hostAgentLaunch.lifecycleId }
          : {}),
      })
      processHandle.child.once('exit', (code) => {
        this.clearHealthMonitor(id)
        this.adapterReadinessChecks.delete(id)
        const existing = this.apps.get(id)
        if (!existing) return
        const hostAgentLifecycleId = existing.hostAgentLifecycleId
        const expectedStop = existing.state.status === 'stopping' || existing.state.status === 'stopped'
        const existingError = existing.state.status === 'error' ? existing.state.lastError : undefined
        this.apps.set(id, {
          state: {
            ...existing.state,
            status: expectedStop ? 'stopped' : 'error',
            runtime: {
              ...existing.state.runtime,
              exitedAt: new Date().toISOString(),
              exitCode: code ?? undefined,
              updatedAt: new Date().toISOString(),
            },
            lastError:
              expectedStop
                ? undefined
                : existingError ?? {
                    code: 'HOST_APP_PROCESS_EXITED',
                    message: `模块进程已退出: ${id}`,
                  },
          },
        })
        if (hostAgentLifecycleId) {
          void this.revokeHostAgentLifecycle(hostAgentLifecycleId)
        }
      })

      if (!adapter) await this.applyHealthCheck(id)
      return { ok: true, app: this.get(id) ?? spawnedState }
    } catch (error) {
      if (hostAgentLaunch) {
        await this.revokeHostAgentLifecycle(hostAgentLaunch.lifecycleId)
      }
      const errorInfo = toHostAppError('HOST_APP_START_FAILED', `模块启动失败: ${id}`, error)
      const failedState = this.updateState(id, {
        ...startingState,
        status: 'error',
        lastError: errorInfo,
        runtime: {
          ...startingState.runtime,
          updatedAt: new Date().toISOString(),
        },
      })
      return { ok: false, app: failedState, error: errorInfo }
    }
  }

  async install(id: HostAppId, options: HostAppInstallOptions = {}): Promise<HostAppActionResult> {
    const current = this.get(id)
    if (!current) return this.errorResult(id, 'HOST_APP_UNKNOWN', `未知模块: ${id}`)
    if (current.installation?.state === 'available' && !options.force) return { ok: true, app: current }
    if (options.force && isRuntimeManagedStatus(current.status)) {
      return {
        ok: false,
        app: current,
        error: {
          code: 'HOST_APP_UPDATE_REQUIRES_STOP',
          message: `模块运行中，更新前请先停止: ${current.manifest?.name ?? id}`,
        },
      }
    }
    if (this.installControllers.has(id)) {
      return {
        ok: false,
        app: current,
        error: {
          code: 'HOST_APP_INSTALL_IN_PROGRESS',
          message: `模块正在安装中: ${current.manifest?.name ?? id}`,
        },
      }
    }

    const installation = current.installation
    if (!installation || installation.source !== 'downloadable') {
      const error: HostAppErrorInfo = {
        code: 'HOST_APP_INSTALL_UNSUPPORTED',
        message: `模块不支持由 Host 自动安装: ${current.manifest?.name ?? id}`,
        details: installation?.message,
      }
      return { ok: false, app: this.applyInstallError(id, current, error), error }
    }
    const manifest = current.manifest
    if (!manifest) return this.errorResult(id, 'HOST_APP_MANIFEST_MISSING', `模块缺少 manifest: ${id}`)

    const downloadUrl = manifest.installation?.downloadUrl
    if (!downloadUrl) {
      const error: HostAppErrorInfo = {
        code: 'HOST_APP_DOWNLOAD_URL_MISSING',
        message: `模块缺少下载地址: ${manifest.name}`,
        details: '需要在 manifest installation.downloadUrl 中提供 zip 模块包地址。',
      }
      return { ok: false, app: this.applyInstallError(id, current, error), error }
    }

    const abortController = new AbortController()
    try {
      this.installControllers.set(id, abortController)
      const runtimeDependencyError = await this.installRequiredRuntimePackDependencies(
        manifest,
        options.onProgress,
        abortController.signal,
      )
      if (runtimeDependencyError) {
        return {
          ok: false,
          app: this.applyInstallError(id, current, runtimeDependencyError),
          error: runtimeDependencyError,
        }
      }
      const resourceDependencyError = await this.installRequiredResourcePackDependencies(
        manifest,
        options.onProgress,
        abortController.signal,
      )
      if (resourceDependencyError) {
        return {
          ok: false,
          app: this.applyInstallError(id, current, resourceDependencyError),
          error: resourceDependencyError,
        }
      }

      await installHostAppPackage({
        manifest,
        simulatorRoot: this.simulatorRoot,
        hostStateDir: this.hostStateDir,
        allowedWorkspaceRoots: this.registryOptions.allowedWorkspaceRoots,
        runtimePathPrefixes: this.runtimePathPrefixes[id],
        signal: abortController.signal,
        onProgress: options.onProgress,
      })
      this.apps.delete(id)
      const installedState = this.get(id)
      if (!installedState || installedState.installation?.state !== 'available') {
        const error: HostAppErrorInfo = {
          code: 'HOST_APP_INSTALL_REFRESH_FAILED',
          message: `模块已安装但状态刷新失败: ${manifest.name}`,
        }
        return { ok: false, app: installedState ?? current, error }
      }
      return { ok: true, app: installedState }
    } catch (error) {
      if (abortController.signal.aborted) {
        this.apps.delete(id)
        const cancelledState = this.get(id) ?? current
        return {
          ok: false,
          app: cancelledState,
          error: {
            code: 'HOST_APP_INSTALL_CANCELLED',
            message: `模块安装已取消: ${manifest.name}`,
          },
        }
      }

      const errorInfo = toHostAppError('HOST_APP_INSTALL_FAILED', `模块安装失败: ${manifest.name}`, error)
      return { ok: false, app: this.applyInstallError(id, current, errorInfo), error: errorInfo }
    } finally {
      this.installControllers.delete(id)
    }
  }

  cancelInstall(id: HostAppId): boolean {
    const controller = this.installControllers.get(id)
    if (!controller) return false
    controller.abort()
    return true
  }

  async rollback(id: HostAppId): Promise<HostAppActionResult> {
    const current = this.get(id)
    if (!current) return this.errorResult(id, 'HOST_APP_UNKNOWN', `未知模块: ${id}`)
    if (isRuntimeManagedStatus(current.status)) {
      return {
        ok: false,
        app: current,
        error: {
          code: 'HOST_APP_ROLLBACK_REQUIRES_STOP',
          message: `模块运行中，回滚前请先停止: ${current.manifest?.name ?? id}`,
        },
      }
    }
    if (this.installControllers.has(id)) {
      return {
        ok: false,
        app: current,
        error: {
          code: 'HOST_APP_INSTALL_IN_PROGRESS',
          message: `模块正在安装中，暂不能回滚: ${current.manifest?.name ?? id}`,
        },
      }
    }

    const installation = current.installation
    if (!installation || installation.source !== 'downloadable') {
      const error: HostAppErrorInfo = {
        code: 'HOST_APP_ROLLBACK_UNSUPPORTED',
        message: `模块不支持由 Host 自动回滚: ${current.manifest?.name ?? id}`,
        details: installation?.message,
      }
      return { ok: false, app: this.applyInstallError(id, current, error), error }
    }

    const manifest = current.manifest
    if (!manifest) return this.errorResult(id, 'HOST_APP_MANIFEST_MISSING', `模块缺少 manifest: ${id}`)

    try {
      await rollbackHostAppPackage({
        manifest,
        simulatorRoot: this.simulatorRoot,
        hostStateDir: this.hostStateDir,
        allowedWorkspaceRoots: this.registryOptions.allowedWorkspaceRoots,
      })
      this.apps.delete(id)
      const rolledBackState = this.get(id)
      if (!rolledBackState || rolledBackState.installation?.state !== 'available') {
        const error: HostAppErrorInfo = {
          code: 'HOST_APP_ROLLBACK_REFRESH_FAILED',
          message: `模块已回滚但状态刷新失败: ${manifest.name}`,
        }
        return { ok: false, app: rolledBackState ?? current, error }
      }
      return { ok: true, app: rolledBackState }
    } catch (error) {
      const errorInfo = toHostAppError('HOST_APP_ROLLBACK_FAILED', `模块回滚失败: ${manifest.name}`, error)
      return { ok: false, app: this.applyInstallError(id, current, errorInfo), error: errorInfo }
    }
  }

  async stop(id: HostAppId): Promise<HostAppActionResult> {
    const managed = this.apps.get(id)
    const state = managed?.state ?? this.get(id)
    if (!state) return this.errorResult(id, 'HOST_APP_UNKNOWN', `未知模块: ${id}`)
    this.clearHealthMonitor(id)
    this.adapterReadinessChecks.delete(id)
    if (!managed?.process) {
      const stoppedState = this.updateState(id, {
        ...state,
        status: state.manifest?.kind === 'host' ? 'active' : 'stopped',
        runtime: {
          ...state.runtime,
          updatedAt: new Date().toISOString(),
        },
      })
      if (managed?.hostAgentLifecycleId) {
        this.apps.set(id, { state: stoppedState })
        await this.revokeHostAgentLifecycle(managed.hostAgentLifecycleId)
      }
      return { ok: true, app: stoppedState }
    }

    const stoppingState = this.updateState(id, {
      ...state,
      status: 'stopping',
      runtime: {
        ...state.runtime,
        updatedAt: new Date().toISOString(),
      },
    })

    if (managed.hostAgentLifecycleId) {
      this.apps.set(id, { state: stoppingState, process: managed.process })
      await this.revokeHostAgentLifecycle(managed.hostAgentLifecycleId)
    }
    const result = await managed.process.stop()
    const stoppedState = this.updateState(id, {
      ...stoppingState,
      status: 'stopped',
      runtime: {
        ...stoppingState.runtime,
        exitCode: result.exitCode,
        exitedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      lastError: undefined,
    })
    this.apps.set(id, { state: stoppedState })
    return { ok: true, app: stoppedState }
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.apps.keys()].map((id) => this.stop(id).then(() => undefined)))
    for (const id of this.healthMonitorTimers.keys()) this.clearHealthMonitor(id)
  }

  private async applyHealthCheck(
    id: HostAppId,
    adapter?: HostAppAdapter | null,
    context?: HostAppAdapterContext,
  ): Promise<void> {
    const state = this.get(id)
    if (state && adapter && context) {
      const health = await adapter.checkHealth(state.runtime ?? {}, context)
      if (health.ok) return

      this.updateState(id, {
        ...state,
        status: 'error',
        lastError: health.error ?? {
          code: 'HOST_APP_HEALTH_FAILED',
          message: `模块健康检查失败: ${id}`,
        },
      })
      return
    }

    const health = state?.manifest?.health
    if (!state || !health || health.type !== 'http' || !health.urlTemplate) return
    if (health.urlTemplate.includes('${port}') && state.runtime?.port == null) return

    const url = this.expandUrl(health.urlTemplate, state.runtime?.port)
    assertLoopbackUrl(url, id)
    const result = await checkHttpHealth(url, health.timeoutMs)
    if (result.ok) return

    this.updateState(id, {
      ...state,
      status: 'error',
      lastError: {
        code: 'HOST_APP_HEALTH_FAILED',
        message: `模块健康检查失败: ${id}`,
        details: result.error ?? `HTTP ${result.statusCode ?? 'unknown'}`,
      },
    })
  }

  private updateState(id: HostAppId, state: HostAppState): HostAppState {
    const existing = this.apps.get(id)
    this.apps.set(id, { ...existing, state })
    return state
  }

  private resolveLaunchManifest(manifest: HostAppManifest): HostAppManifest {
    const adapter = this.resolveAdapterLaunchProfile(manifest.id, manifest.adapter)
    return adapter === manifest.adapter ? manifest : { ...manifest, adapter }
  }

  private resolveAdapterLaunchProfile(
    id: HostAppId,
    adapter: HostAppAdapterManifest,
  ): HostAppAdapterManifest {
    const profileOverride = this.adapterProfileOverrides[id]?.trim()
    const profileName = profileOverride || adapter.profile
    if (!profileName) return adapter

    const profile = adapter.launchProfiles?.[profileName]
    if (!profile) {
      if (profileOverride) {
        throw new Error(`未知 Host App 启动 profile: ${id}:${profileOverride}`)
      }
      return adapter
    }

    return {
      ...adapter,
      ...profile,
      profile: profile.profile ?? profileName,
      launchProfiles: adapter.launchProfiles,
    }
  }

  private syncDiscoveredApps(): HostAppState[] {
    const discoveredApps = listHostApps(this.registryOptions)

    for (const app of discoveredApps) {
      const existing = this.apps.get(app.id)
      const discovered = this.withInstallationMetadata(app)
      this.apps.set(app.id, {
        ...existing,
        state: existing ? mergeHostAppState(existing.state, discovered) : discovered,
      })
    }

    return discoveredApps.map((app) => this.apps.get(app.id)?.state ?? app)
  }

  private withInstallationMetadata(app: HostAppState): HostAppState {
    if (!app.installation || app.installation.source !== 'downloadable') return app
    const installedRecord = readHostAppInstalledPackageRecord(this.hostStateDir, app.id)
    const rollbackAvailable = hasHostAppRollbackBackup(this.hostStateDir, app.id)
    const resourceDependencyStatuses = this.resourceDependencyStatusesFor(app.manifest)
    const runtimeDependencyStatuses = this.runtimeDependencyStatusesFor(app.manifest)
    const catalogVersion = app.installation.catalogVersion
    const catalogChannel = app.installation.catalogChannel
    const installedVersion = installedRecord?.version
    const installedChannel = installedRecord?.channel
    return {
      ...app,
      installation: {
        ...app.installation,
        installedVersion,
        installedChannel,
        installedSha256: installedRecord?.sha256,
        installedAt: installedRecord?.installedAt,
        updateAvailable: isHostAppCatalogVersionNewer(catalogVersion, installedVersion, {
          catalogChannel,
          installedChannel,
        }),
        rollbackAvailable,
        resourceDependencyStatuses,
        runtimeDependencyStatuses,
      },
    }
  }

  private runtimeDependencyStatusesFor(
    manifest: HostAppManifest | undefined,
  ): HostAppRuntimeDependencyInfo[] | undefined {
    const dependencies = manifest?.installation?.runtimeDependencies
    if (!dependencies || dependencies.length === 0) return undefined
    const resolution = resolveRuntimePackDependencies(dependencies, {
      resourcesDirs: this.resourcePackResourcesDirs,
    })
    const platformArch = `${process.platform}-${process.arch}`
    return resolution.dependencies.map((item) => {
      const definition = findRuntimePackDefinitionForDependency(item.dependency)
      const record = definition
        ? readRuntimePackInstalledRecord(this.hostStateDir, definition.id, platformArch)
        : null
      return {
        id: item.dependency.id,
        name: item.dependency.name ?? item.pack?.name,
        required: item.required,
        requestedVersion: item.dependency.version,
        available: item.available,
        runtimePackId: definition?.id,
        installedVersion: record?.version ?? item.pack?.version,
        runtimeRoot: record?.runtimeRoot,
        reason: item.reason ?? item.pack?.reason,
      }
    })
  }

  private resourceDependencyStatusesFor(
    manifest: HostAppManifest | undefined,
  ): HostAppResourceDependencyInfo[] | undefined {
    const dependencies = manifest?.installation?.resourceDependencies
    if (!dependencies || dependencies.length === 0) return undefined

    const resolution = resolveResourcePackDependencies(dependencies, {
      resourcesDirs: this.resourcePackResourcesDirs,
    })

    return resolution.dependencies.map((item) => {
      const record = readResourcePackInstalledRecord(this.hostStateDir, item.dependency.id)
      return {
        id: item.dependency.id,
        name: item.dependency.name ?? item.pack?.name,
        required: item.required,
        delivery: item.dependency.delivery ?? 'resource-pack',
        requestedVersion: item.dependency.version,
        available: item.available,
        installedVersion: record?.version ?? item.pack?.version,
        resourceRoot: record?.resourceRoot ?? item.pack?.resourceRoot,
        reason: item.reason ?? item.pack?.reason,
      }
    })
  }

  private applyInstallError(
    id: HostAppId,
    current: HostAppState,
    error: HostAppErrorInfo,
  ): HostAppState {
    return this.updateState(id, {
      ...current,
      lastError: error,
      runtime: {
        ...current.runtime,
        updatedAt: new Date().toISOString(),
      },
    })
  }

  private dependencyErrorFor(id: HostAppId): HostAppErrorInfo | undefined {
    return this.runtimeDependencyErrors[id] ?? this.resourceDependencyErrors[id]
  }

  private async installRequiredResourcePackDependencies(
    manifest: HostAppManifest,
    onProgress?: (payload: HostAppInstallProgressPayload) => void,
    signal?: AbortSignal,
  ): Promise<HostAppErrorInfo | null> {
    const existingResourceError = this.resourceDependencyErrors[manifest.id]
    const dependencies = manifest.installation?.resourceDependencies ?? []
    if (dependencies.length === 0) return existingResourceError ?? null

    const before = resolveResourcePackDependencies(dependencies, {
      resourcesDirs: this.resourcePackResourcesDirs,
    })
    const missingRequired = before.missingRequired.filter((item) => (
      (item.dependency.delivery ?? 'resource-pack') === 'resource-pack'
    ))
    if (missingRequired.length === 0) {
      this.clearResourceDependencyError(manifest.id)
      return null
    }

    for (const item of missingRequired) {
      const dependency = dependencies.find((candidate) => candidate.id === item.dependency.id)
      if (!dependency) {
        return {
          code: 'HOST_APP_RESOURCE_PACK_MISSING',
          message: `${manifest.name} 缺少必需 resource pack`,
          details: `No resource dependency metadata found for ${item.dependency.id}`,
        }
      }
      onProgress?.({
        id: manifest.id,
        stage: 'downloading',
        message: `下载资源包 ${dependency.name ?? dependency.id}`,
      })
      try {
        await installResourcePackDependency({
          dependency,
          resourcesDir: this.resourcePackInstallDir(),
          hostStateDir: this.hostStateDir,
          signal,
          onDownloadProgress: (downloaded, total) => {
            onProgress?.({
              id: manifest.id,
              stage: 'downloading',
              downloaded,
              total,
              message: `下载资源包 ${dependency.name ?? dependency.id}`,
            })
          },
        })
        onProgress?.({
          id: manifest.id,
          stage: 'installing',
          message: `安装资源包 ${dependency.name ?? dependency.id}`,
        })
      } catch (error) {
        if (signal?.aborted) throw error
        return toHostAppError(
          'HOST_APP_RESOURCE_PACK_INSTALL_FAILED',
          `资源包安装失败: ${dependency.name ?? dependency.id}`,
          error,
        )
      }
    }

    const after = resolveResourcePackDependencies(dependencies, {
      resourcesDirs: this.resourcePackResourcesDirs,
    })
    if (after.missingRequired.length > 0) {
      const error = resourceDependencyErrorFor(manifest, after.missingRequired)
      this.resourceDependencyErrors = {
        ...this.resourceDependencyErrors,
        [manifest.id]: error,
      }
      return error
    }

    this.clearResourceDependencyError(manifest.id)
    return null
  }

  private async installRequiredRuntimePackDependencies(
    manifest: HostAppManifest,
    onProgress?: (payload: HostAppInstallProgressPayload) => void,
    signal?: AbortSignal,
  ): Promise<HostAppErrorInfo | null> {
    const dependencies = manifest.installation?.runtimeDependencies ?? []
    if (dependencies.length === 0) return this.runtimeDependencyErrors[manifest.id] ?? null
    const resolutionOptions = { resourcesDirs: this.resourcePackResourcesDirs }
    const before = resolveRuntimePackDependencies(dependencies, resolutionOptions)
    if (before.missingRequired.length === 0) {
      this.clearRuntimeDependencyError(manifest.id)
      return null
    }

    const handledPackIds = new Set<string>()
    for (const item of before.missingRequired) {
      const definition = findRuntimePackDefinitionForDependency(item.dependency)
      if (!definition) return runtimeDependencyErrorFor(manifest, before.missingRequired)
      if (handledPackIds.has(definition.id)) continue
      handledPackIds.add(definition.id)
      const platformArch = `${process.platform}-${process.arch}`
      const repairedRoot = repairRuntimePackFromLastKnownGood(
        this.hostStateDir,
        definition.id,
        platformArch,
      )
      if (repairedRoot) {
        const repaired = resolveRuntimePackDependencies([item.dependency], resolutionOptions)
        if (repaired.missingRequired.length === 0) continue
      }
      const selection = selectRuntimePackCatalogArtifact(this.registryOptions.moduleCatalog, definition.id)
      if (!selection) {
        return runtimeDependencyErrorFor(manifest, before.missingRequired)
      }
      onProgress?.({
        id: manifest.id,
        stage: 'downloading',
        message: `下载 runtime ${selection.pack.id}`,
      })
      try {
        await installRuntimePack({
          hostStateDir: this.hostStateDir,
          pack: selection.pack,
          artifact: selection.artifact,
          platformArch: selection.platformArch,
          signal,
          onDownloadProgress: (downloaded, total) => onProgress?.({
            id: manifest.id,
            stage: 'downloading',
            downloaded,
            total,
            message: `下载 runtime ${selection.pack.id}`,
          }),
        })
      } catch (error) {
        if (signal?.aborted) throw error
        return toHostAppError(
          'HOST_APP_RUNTIME_PACK_INSTALL_FAILED',
          `runtime pack 安装失败: ${selection.pack.id}`,
          error,
        )
      }
      onProgress?.({ id: manifest.id, stage: 'installing', message: `安装 runtime ${selection.pack.id}` })
    }

    const after = resolveRuntimePackDependencies(dependencies, resolutionOptions)
    if (after.missingRequired.length > 0) {
      const error = runtimeDependencyErrorFor(manifest, after.missingRequired)
      this.runtimeDependencyErrors = { ...this.runtimeDependencyErrors, [manifest.id]: error }
      return error
    }
    this.runtimePathPrefixes = {
      ...this.runtimePathPrefixes,
      [manifest.id]: uniqueStrings([
        ...(this.runtimePathPrefixes[manifest.id] ?? []),
        ...after.pathPrefixes,
      ]),
    }
    this.clearRuntimeDependencyError(manifest.id)
    return null
  }

  private resourcePackInstallDir(): string {
    return this.resourcePackResourcesDirs[0] ?? path.join(this.hostStateDir, 'resources')
  }

  private clearResourceDependencyError(id: HostAppId): void {
    if (!this.resourceDependencyErrors[id]) return
    const next = { ...this.resourceDependencyErrors }
    delete next[id]
    this.resourceDependencyErrors = next
  }

  private clearRuntimeDependencyError(id: HostAppId): void {
    if (!this.runtimeDependencyErrors[id]) return
    const next = { ...this.runtimeDependencyErrors }
    delete next[id]
    this.runtimeDependencyErrors = next
  }

  private createAdapterContext(manifest: HostAppManifest, projectDir?: string): HostAppAdapterContext {
    const launchSpec = this.createManifestLaunchSpec(manifest, projectDir)

    return {
      manifest,
      simulatorRoot: this.simulatorRoot,
      workspaceRoot: this.resolveWorkspaceRoot(manifest),
      hostStateDir: this.hostStateDir,
      promaOrigin: this.promaOrigin,
      projectDir,
      logPath: this.logPathFor(manifest),
      launchSpec,
    }
  }

  private createLaunchSpec(
    manifest: HostAppManifest,
    projectDir: string | undefined,
    adapter: HostAppAdapter | null,
    adapterContext: HostAppAdapterContext,
    hostAgentEnv?: NodeJS.ProcessEnv,
  ): HostAppProcessSpec {
    const spec = adapter
      ? adapter.buildLaunchSpec(adapterContext)
      : adapterContext.launchSpec

    return {
      ...spec,
      env: hostAgentEnv ? { ...spec.env, ...hostAgentEnv } : spec.env,
      onStdoutLine: (line) => {
        this.handleReadinessLine(manifest.id, adapter, adapterContext, 'stdout', line)
      },
      onStderrLine: (line) => {
        this.handleReadinessLine(manifest.id, adapter, adapterContext, 'stderr', line)
      },
    }
  }

  private async prepareHostAgentLaunch(
    manifest: HostAppManifest,
  ): Promise<{ readonly lifecycleId: string; readonly env: NodeJS.ProcessEnv } | undefined> {
    const access = this.hostAgentAccess
    if (!access || manifest.id !== 'open-design') return undefined

    const workspaceRoot = await this.ensureOpenDesignHostAgentWorkspaceRoot()
    const lifecycleId = `open-design-${randomUUID()}`
    const grant = await access.issueForLaunch({
      lifecycleId,
      workspaceRoots: [workspaceRoot],
    })
    return Object.freeze({
      lifecycleId,
      env: Object.freeze({ ...grant.env }),
    })
  }

  private async ensureOpenDesignHostAgentWorkspaceRoot(): Promise<string> {
    const hostStateDir = path.resolve(this.hostStateDir)
    const projectsRoot = path.join(hostStateDir, 'open-design', 'data', 'projects')
    await mkdir(projectsRoot, { recursive: true, mode: 0o700 })
    await chmod(projectsRoot, 0o700)
    const metadata = await lstat(projectsRoot)
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      throw new Error('OpenDesign Host Agent workspace root is unsafe')
    }
    const canonicalHostStateDir = await realpath(hostStateDir)
    const canonicalProjectsRoot = await realpath(projectsRoot)
    const relativePath = path.relative(canonicalHostStateDir, canonicalProjectsRoot)
    if (
      !relativePath
      || relativePath === '..'
      || relativePath.startsWith(`..${path.sep}`)
      || path.isAbsolute(relativePath)
    ) {
      throw new Error('OpenDesign Host Agent workspace escaped Host state')
    }
    return canonicalProjectsRoot
  }

  private async revokeHostAgentLifecycle(lifecycleId: string): Promise<void> {
    try {
      await this.hostAgentAccess?.revokeLifecycle(lifecycleId)
    } catch {
      // The module process is still stopped below; never surface grant internals.
    }
  }

  private handleReadinessLine(
    id: HostAppId,
    adapter: HostAppAdapter | null,
    context: HostAppAdapterContext,
    stream: 'stdout' | 'stderr',
    line: string,
  ): void {
    if (!adapter) return
    const update = adapter.parseReadiness({ stream, line }, context)
    if (!update) return

    const existing = this.get(id)
    if (!existing) return

    const runtime = {
      ...existing.runtime,
      ...update,
      updatedAt: new Date().toISOString(),
    }
    const validationError = validateRuntimeLoopbackUrls(runtime)
    if (validationError) {
      this.updateState(id, {
        ...existing,
        status: 'error',
        runtime,
        lastError: validationError,
      })
      return
    }

    const uiUrl = adapter.getUiUrl(runtime)
    if (uiUrl) assertLoopbackUrl(uiUrl, id)

    const nextStatus = existing.status === 'running' ? 'running' : 'starting'
    this.updateState(id, {
      ...existing,
      status: nextStatus,
      runtime,
      lastError: undefined,
    })

    if (nextStatus === 'running') {
      void this.applyAdapterHealthCheck(id, adapter, context, runtime)
      return
    }

    void this.waitForAdapterReadiness(id, adapter, context)
  }

  private async waitForAdapterReadiness(
    id: HostAppId,
    adapter: HostAppAdapter,
    context: HostAppAdapterContext,
  ): Promise<void> {
    if (this.adapterReadinessChecks.has(id)) return
    this.adapterReadinessChecks.add(id)

    const timeoutMs = Math.max(context.manifest.health?.timeoutMs ?? 0, 30_000)
    const deadline = Date.now() + timeoutMs
    let lastError: HostAppErrorInfo | undefined

    try {
      while (Date.now() < deadline) {
        const existing = this.apps.get(id)
        if (!existing || existing.state.status === 'stopping' || existing.state.status === 'stopped') return
        if (existing.state.status === 'error') return

        const health = await adapter.checkHealth(existing.state.runtime ?? {}, context)
        if (health.ok) {
          const latest = this.apps.get(id)
          if (!latest || latest.state.status === 'stopping' || latest.state.status === 'stopped' || latest.state.status === 'error') return
          this.updateState(id, {
            ...latest.state,
            status: 'running',
            runtime: {
              ...latest.state.runtime,
              updatedAt: new Date().toISOString(),
            },
            lastError: undefined,
          })
          this.scheduleAdapterHealthMonitor(id, adapter, context)
          return
        }

        lastError = health.error ?? {
          code: 'HOST_APP_HEALTH_FAILED',
          message: `模块健康检查失败: ${id}`,
        }
        await sleep(500)
      }

      this.failAdapterHealthCheck(id, lastError ?? {
        code: 'HOST_APP_HEALTH_FAILED',
        message: `模块健康检查超时: ${id}`,
      })
    } finally {
      this.adapterReadinessChecks.delete(id)
    }
  }

  private async applyAdapterHealthCheck(
    id: HostAppId,
    adapter: HostAppAdapter,
    context: HostAppAdapterContext,
    runtime: HostAppRuntimeInfo,
  ): Promise<void> {
    const health = await adapter.checkHealth(runtime, context)
    if (health.ok) {
      this.scheduleAdapterHealthMonitor(id, adapter, context)
      return
    }

    this.failAdapterHealthCheck(id, health.error ?? {
      code: 'HOST_APP_HEALTH_FAILED',
      message: `模块健康检查失败: ${id}`,
    })
  }

  private scheduleAdapterHealthMonitor(
    id: HostAppId,
    adapter: HostAppAdapter,
    context: HostAppAdapterContext,
  ): void {
    if (this.healthMonitorIntervalMs <= 0) return
    if (this.healthMonitorTimers.has(id)) return

    const timer = setInterval(() => {
      void this.runAdapterHealthMonitor(id, adapter, context)
    }, this.healthMonitorIntervalMs)
    this.healthMonitorTimers.set(id, timer)
  }

  private clearHealthMonitor(id: HostAppId): void {
    const timer = this.healthMonitorTimers.get(id)
    if (!timer) return
    clearInterval(timer)
    this.healthMonitorTimers.delete(id)
  }

  private async runAdapterHealthMonitor(
    id: HostAppId,
    adapter: HostAppAdapter,
    context: HostAppAdapterContext,
  ): Promise<void> {
    const existing = this.apps.get(id)
    if (!existing || existing.state.status !== 'running') return

    const health = await adapter.checkHealth(existing.state.runtime ?? {}, context)
    if (health.ok) return

    const latest = this.apps.get(id)
    if (!latest || latest.state.status !== 'running') return
    this.failAdapterHealthCheck(id, health.error ?? {
      code: 'HOST_APP_HEALTH_FAILED',
      message: `模块健康检查失败: ${id}`,
    })
  }

  private failAdapterHealthCheck(id: HostAppId, error: HostAppErrorInfo): void {
    this.clearHealthMonitor(id)
    const existing = this.apps.get(id)
    const state = existing?.state ?? this.get(id)
    if (!state || state.status === 'stopping' || state.status === 'stopped') return

    this.updateState(id, {
      ...state,
      status: 'error',
      runtime: {
        ...state.runtime,
        updatedAt: new Date().toISOString(),
      },
      lastError: error,
    })

    const processHandle = existing?.process
    if (!processHandle) return
    void processHandle.stop().then((result) => {
      const latest = this.apps.get(id)
      if (!latest || latest.state.status !== 'error') return
      this.apps.set(id, {
        state: {
          ...latest.state,
          runtime: {
            ...latest.state.runtime,
            exitCode: result.exitCode,
            exitedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        },
      })
    })
  }

  private expandArgs(args: string[], projectDir?: string): string[] {
    return args.map((arg) =>
      arg
        .replaceAll('${hostStateDir}', this.hostStateDir)
        .replaceAll('${openDesignNamespace}', this.openDesignNamespace)
        .replaceAll('${promaOrigin}', this.promaOrigin)
        .replaceAll('${projectDir}', projectDir ?? this.simulatorRoot),
    )
  }

  private createManifestLaunchSpec(manifest: HostAppManifest, projectDir?: string): HostAppProcessSpec {
    return {
      command: manifest.adapter.command ?? '',
      args: this.expandArgs(manifest.adapter.args ?? [], projectDir),
      cwd: this.resolveCwd(manifest),
      env: this.buildEnv(manifest),
      logPath: this.logPathFor(manifest),
    }
  }

  private expandUrl(url: string, port?: number): string {
    return url
      .replaceAll('${port}', String(port ?? 0))
      .replaceAll('${hostStateDir}', this.hostStateDir)
      .replaceAll('${promaOrigin}', this.promaOrigin)
  }

  private resolveCwd(manifest: HostAppManifest): string {
    if (!manifest.adapter.cwd) return this.resolveWorkspaceRoot(manifest)
    return path.resolve(this.simulatorRoot, manifest.adapter.cwd)
  }

  private resolveWorkspaceRoot(manifest: HostAppManifest): string {
    return path.resolve(this.simulatorRoot, manifest.workspacePath)
  }

  private logPathFor(manifest: HostAppManifest): string {
    return resolveHostAppLogPath(manifest.id, this.hostStateDir)
  }

  private buildEnv(manifest: HostAppManifest): NodeJS.ProcessEnv {
    return buildHostAppEnv(manifest, {
      hostStateDir: this.hostStateDir,
      pathPrefixes: this.runtimePathPrefixes[manifest.id],
      workspaceRoot: this.resolveWorkspaceRoot(manifest),
    })
  }

  private errorResult(id: HostAppId, code: string, message: string): HostAppActionResult {
    const error: HostAppErrorInfo = { code, message }
    return { ok: false, app: this.get(id) ?? undefined, error }
  }
}

type MissingResourceDependencies = ReturnType<typeof resolveResourcePackDependencies>['missingRequired']
type MissingRuntimeDependencies = ReturnType<typeof resolveRuntimePackDependencies>['missingRequired']

function normalizeResourcePackResourcesDirs(resourcesDirs: string[] | undefined, hostStateDir: string): string[] {
  const candidates = resourcesDirs?.length ? resourcesDirs : [path.join(hostStateDir, 'resources')]
  return Array.from(new Set(candidates
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => path.resolve(item))))
}

function resourceDependencyErrorFor(
  manifest: HostAppManifest,
  missingRequired: MissingResourceDependencies,
): HostAppErrorInfo {
  return {
    code: 'HOST_APP_RESOURCE_PACK_MISSING',
    message: `${manifest.name} 缺少必需 resource pack`,
    details: missingRequired.map(formatMissingResourceDependency).join('\n'),
  }
}

function runtimeDependencyErrorFor(
  manifest: HostAppManifest,
  missingRequired: MissingRuntimeDependencies,
): HostAppErrorInfo {
  return {
    code: 'HOST_APP_RUNTIME_PACK_MISSING',
    message: `${manifest.name} 缺少必需 runtime pack`,
    details: missingRequired.map((item) => {
      const name = item.dependency.name ?? item.dependency.id
      const version = item.dependency.version ? ` ${item.dependency.version}` : ''
      return `${name}${version}: ${item.reason ?? item.pack?.reason ?? 'runtime pack unavailable'}`
    }).join('\n'),
  }
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)]
}

function formatMissingResourceDependency(item: MissingResourceDependencies[number]): string {
  const dependencyName = item.dependency.name ?? item.dependency.id
  const version = item.dependency.version ? ` ${item.dependency.version}` : ''
  const reason = item.reason ?? item.pack?.reason ?? 'resource pack unavailable'
  return `${dependencyName}${version}: ${reason}`
}

function toHostAppError(code: string, message: string, error: unknown): HostAppErrorInfo {
  return {
    code,
    message,
    details: error instanceof Error ? error.message : String(error),
  }
}

function validateRuntimeLoopbackUrls(runtime: HostAppRuntimeInfo): HostAppErrorInfo | null {
  const urls = [runtime.url, runtime.webUrl, runtime.daemonUrl].filter((url): url is string => Boolean(url))

  for (const url of urls) {
    const result = validateLoopbackUrl(url)
    if (!result.ok) return result.error ?? { code: 'HOST_APP_URL_DENIED', message: `模块 URL 不允许访问: ${url}` }
  }

  return null
}

function mergeHostAppState(existing: HostAppState, discovered: HostAppState): HostAppState {
  if (isRuntimeManagedStatus(existing.status)) {
    return {
      ...discovered,
      manifest: existing.manifest ?? discovered.manifest,
      status: existing.status,
      runtime: existing.runtime ?? discovered.runtime,
      lastError: existing.lastError,
    }
  }

  if (existing.status === 'error' && existing.lastError?.code !== 'HOST_APP_NOT_INSTALLED') {
    return {
      ...discovered,
      manifest: existing.manifest ?? discovered.manifest,
      status: 'error',
      runtime: existing.runtime ?? discovered.runtime,
      lastError: existing.lastError,
    }
  }

  return discovered
}

function isRuntimeManagedStatus(status: HostAppState['status']): boolean {
  return status === 'starting' || status === 'running' || status === 'stopping'
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
