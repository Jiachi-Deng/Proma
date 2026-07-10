import {
  refreshCodexRuntimeReleaseCatalog,
  type CodexRuntimeReleaseCatalogResult,
  type RefreshCodexRuntimeReleaseCatalogOptions,
} from './release-catalog'
import {
  installCodexRuntimeArtifact,
  readCodexRuntimeInstallState,
  resolveCodexRuntimeRoot,
  resolveVerifiedActiveCodexRuntime,
  rollbackCodexRuntimeArtifact,
  type CodexRuntimeInstallationRecord,
  type CodexRuntimeInstallProgress,
  type CodexRuntimeInstallState,
  type InstallCodexRuntimeArtifactOptions,
  type InstallCodexRuntimeArtifactResult,
  type RollbackCodexRuntimeArtifactOptions,
  type RollbackCodexRuntimeArtifactResult,
} from './installer'
import { selectCompatibleCodexRuntimeArtifact } from './catalog'
import { CODEX_RUNTIME_TRUSTED_PUBLIC_KEYS } from './release-trust'

export interface CodexRuntimeDistributionManagerOptions {
  catalogUrl: string
  cachePath: string
  runtimeRoot?: string
  allowInsecureLocalhost?: boolean
  allowFile?: boolean
  catalogPolicy?: Partial<Pick<
    RefreshCodexRuntimeReleaseCatalogOptions,
    'refreshIntervalMs' | 'requestTimeoutMs' | 'maxJsonBytes' | 'maxRedirects'
  >>
  dependencies?: Partial<CodexRuntimeDistributionDependencies>
}

export interface CodexRuntimeInstallRequest {
  forceCatalogRefresh?: boolean
  signal?: AbortSignal
  onProgress?: (progress: CodexRuntimeInstallProgress) => void
}

export interface CodexRuntimeDistributionInstallResult {
  status: 'installed' | 'already-current'
  catalog: Pick<CodexRuntimeReleaseCatalogResult, 'source' | 'stale'>
  active: CodexRuntimeInstallationRecord
  lastKnownGood: CodexRuntimeInstallationRecord | null
}

export interface CodexRuntimeDistributionStatus extends CodexRuntimeInstallState {
  runtimeRoot: string
  rollbackAvailable: boolean
}

interface CodexRuntimeDistributionDependencies {
  refreshCatalog(
    options: RefreshCodexRuntimeReleaseCatalogOptions,
  ): Promise<CodexRuntimeReleaseCatalogResult>
  installArtifact(
    options: InstallCodexRuntimeArtifactOptions,
  ): Promise<InstallCodexRuntimeArtifactResult>
  rollbackArtifact(
    options: RollbackCodexRuntimeArtifactOptions,
  ): Promise<RollbackCodexRuntimeArtifactResult>
  readState(rootDir: string): CodexRuntimeInstallState
  resolveVerifiedActive(
    rootDir: string,
    signal?: AbortSignal,
  ): Promise<CodexRuntimeInstallationRecord>
}

const DEFAULT_DEPENDENCIES: CodexRuntimeDistributionDependencies = {
  refreshCatalog: refreshCodexRuntimeReleaseCatalog,
  installArtifact: installCodexRuntimeArtifact,
  rollbackArtifact: rollbackCodexRuntimeArtifact,
  readState: readCodexRuntimeInstallState,
  resolveVerifiedActive: resolveVerifiedActiveCodexRuntime,
}

/** Coordinates the trusted release catalog with the managed runtime installer. */
export class CodexRuntimeDistributionManager {
  readonly runtimeRoot: string

  private readonly catalogOptions: Omit<
    RefreshCodexRuntimeReleaseCatalogOptions,
    'force'
  >
  private readonly dependencies: CodexRuntimeDistributionDependencies

  constructor(options: CodexRuntimeDistributionManagerOptions) {
    if (!options || typeof options !== 'object') {
      throw new TypeError('Codex runtime distribution options are required')
    }
    if (typeof options.catalogUrl !== 'string' || options.catalogUrl.trim().length === 0) {
      throw new TypeError('Codex runtime distribution catalogUrl is required')
    }
    if (typeof options.cachePath !== 'string' || options.cachePath.trim().length === 0) {
      throw new TypeError('Codex runtime distribution cachePath is required')
    }

    this.runtimeRoot = resolveCodexRuntimeRoot(options.runtimeRoot)
    this.catalogOptions = {
      catalogUrl: options.catalogUrl,
      cachePath: options.cachePath,
      ...(options.allowInsecureLocalhost === undefined
        ? {}
        : { allowInsecureLocalhost: options.allowInsecureLocalhost }),
      ...(options.allowFile === undefined ? {} : { allowFile: options.allowFile }),
      ...options.catalogPolicy,
    }
    this.dependencies = {
      refreshCatalog: options.dependencies?.refreshCatalog ?? DEFAULT_DEPENDENCIES.refreshCatalog,
      installArtifact: options.dependencies?.installArtifact ?? DEFAULT_DEPENDENCIES.installArtifact,
      rollbackArtifact: options.dependencies?.rollbackArtifact ?? DEFAULT_DEPENDENCIES.rollbackArtifact,
      readState: options.dependencies?.readState ?? DEFAULT_DEPENDENCIES.readState,
      resolveVerifiedActive: options.dependencies?.resolveVerifiedActive
        ?? DEFAULT_DEPENDENCIES.resolveVerifiedActive,
    }
  }

  status(): CodexRuntimeDistributionStatus {
    const state = this.dependencies.readState(this.runtimeRoot)
    return {
      ...state,
      runtimeRoot: this.runtimeRoot,
      rollbackAvailable: state.lastKnownGood !== null,
    }
  }

  refreshCatalog(force = false): Promise<CodexRuntimeReleaseCatalogResult> {
    return this.dependencies.refreshCatalog({
      ...this.catalogOptions,
      force,
    })
  }

  async install(
    request: CodexRuntimeInstallRequest = {},
  ): Promise<CodexRuntimeDistributionInstallResult> {
    const catalogResult = await this.refreshCatalog(request.forceCatalogRefresh ?? false)
    const artifact = selectCompatibleCodexRuntimeArtifact(catalogResult.catalog)
    const state = this.dependencies.readState(this.runtimeRoot)

    if (
      state.active?.runtimeVersion === artifact.runtimeVersion
      && state.active.platform === artifact.platform
      && state.active.archiveSha256 === artifact.sha256
      && state.active.detachedSignature.keyId === artifact.detachedSignature.keyId
    ) {
      const active = await this.dependencies.resolveVerifiedActive(this.runtimeRoot, request.signal)
      if (
        active.runtimeVersion === artifact.runtimeVersion
        && active.platform === artifact.platform
        && active.archiveSha256 === artifact.sha256
        && active.detachedSignature.keyId === artifact.detachedSignature.keyId
      ) {
        return {
          status: 'already-current',
          catalog: { source: catalogResult.source, stale: catalogResult.stale },
          active,
          lastKnownGood: state.lastKnownGood,
        }
      }
    }

    const installed = await this.dependencies.installArtifact({
      artifact,
      trustedPublicKeys: CODEX_RUNTIME_TRUSTED_PUBLIC_KEYS,
      rootDir: this.runtimeRoot,
      signal: request.signal,
      onProgress: request.onProgress,
    })
    return {
      status: 'installed',
      catalog: { source: catalogResult.source, stale: catalogResult.stale },
      active: installed.active,
      lastKnownGood: installed.lastKnownGood,
    }
  }

  rollback(
    options: Omit<RollbackCodexRuntimeArtifactOptions, 'rootDir'> = {},
  ): Promise<RollbackCodexRuntimeArtifactResult> {
    return this.dependencies.rollbackArtifact({
      ...options,
      rootDir: this.runtimeRoot,
    })
  }
}
