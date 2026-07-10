/**
 * Proma-as-Host Phase 1 的外部 workspace 契约。
 *
 * 这些类型只描述 Host 发现、启动、停止和展示外部 workspace 所需的
 * 最小稳定边界，不代表最终插件市场或强沙箱协议。
 */

export type HostAppId = 'proma' | 'open-design' | 'openscience'

export const HOST_APP_IPC_CHANNELS = {
  LIST: 'host-app:list',
  GET: 'host-app:get',
  INSTALL: 'host-app:install',
  UPDATE: 'host-app:update',
  ROLLBACK: 'host-app:rollback',
  INSTALL_CANCEL: 'host-app:install-cancel',
  INSTALL_PROGRESS: 'host-app:install-progress',
  CATALOG_UPDATED: 'host-app:catalog-updated',
  START: 'host-app:start',
  STOP: 'host-app:stop',
  STOP_ALL: 'host-app:stop-all',
} as const

export type HostAppIpcChannel =
  (typeof HOST_APP_IPC_CHANNELS)[keyof typeof HOST_APP_IPC_CHANNELS]

export type HostAppKind = 'host' | 'external-workspace'

export type HostAppAdapterType = 'native-host' | 'open-design-sidecars' | 'openscience-cli'

export type HostAppPackageManager = 'bun' | 'pnpm' | 'node'

export type HostAppUiMode = 'native-host' | 'embedded-localhost'

export type HostAppStatus =
  | 'missing'
  | 'discovered'
  | 'registered'
  | 'stopped'
  | 'starting'
  | 'running'
  | 'active'
  | 'stopping'
  | 'error'

export type HostAppRestartPolicy = 'app-managed' | 'manual' | 'on-failure' | 'never'

export type HostAppShutdownPolicy = 'app-managed' | 'host-managed' | 'manual'

export type HostAppExternalNetworkPolicy = 'deny' | 'ask' | 'allow'

export type HostAppSecretPolicy = 'host-only' | 'none' | 'ask'

export type HostAppProcessPolicy = 'host-only' | 'deny'

export type HostAppHealthCheckType = 'none' | 'http' | 'reported-url'

export type HostAppInstallSource = 'bundled-source' | 'downloadable' | 'external'

export type HostAppReleaseChannel = 'stable' | 'beta' | 'canary'

export type HostAppInstallationState = 'available' | 'not-installed' | 'invalid'

export type HostAppInstallationAction = 'download' | 'repair'

export interface HostAppAdapterLaunchProfile {
  packageManager?: HostAppPackageManager
  profile?: string
  cwd?: string
  command?: string
  args?: string[]
  requiredArtifacts?: string[]
}

export interface HostAppAdapterManifest extends HostAppAdapterLaunchProfile {
  type: HostAppAdapterType
  launchProfiles?: Record<string, HostAppAdapterLaunchProfile>
}

export interface HostAppUiManifest {
  mode: HostAppUiMode
  route: string
  title: string
  urlTemplate?: string
}

export interface HostAppFilesystemPermission {
  read: string[]
  write: string[]
}

export interface HostAppNetworkPermission {
  loopback: boolean
  external: HostAppExternalNetworkPolicy
}

export interface HostAppProcessPermission {
  spawn: HostAppProcessPolicy
}

export interface HostAppApiPermission {
  allowedMethods: string[]
}

export interface HostAppPermissionManifest {
  filesystem: HostAppFilesystemPermission
  network: HostAppNetworkPermission
  secrets: HostAppSecretPolicy
  process: HostAppProcessPermission
  hostApi: HostAppApiPermission
}

export interface HostAppLifecycleManifest {
  autostart: boolean
  restartPolicy: HostAppRestartPolicy
  shutdown: HostAppShutdownPolicy
}

export interface HostAppHealthManifest {
  type: HostAppHealthCheckType
  timeoutMs: number
  urlTemplate?: string
}

export interface HostAppRuntimeRequirement {
  name: string
  command: string
  versionArgs?: string[]
  minVersion?: string
  maxVersionExclusive?: string
  installHint?: string
}

export interface HostAppRequirementsManifest {
  runtimes?: HostAppRuntimeRequirement[]
}

export type HostAppPackageDependencyDelivery = 'bundled' | 'resource-pack'

export type HostAppResourceMountKind = 'symlink-directory'

export interface HostAppInstallationManifest {
  source: HostAppInstallSource
  version?: string
  channel?: HostAppReleaseChannel
  installHint?: string
  downloadUrl?: string
  fallbackUrl?: string
  archiveType?: 'zip'
  sha256?: string
  sizeBytes?: number
  expectedRootMarkers?: string[]
  packageManifestPath?: string
  runtimeManifestPath?: string
  dependencyMaterializationReportPath?: string
  runtimeDependencies?: HostAppPackageDependency[]
  resourceDependencies?: HostAppResourceDependency[]
}

export interface HostAppPackageDependency {
  id: string
  name?: string
  version?: string
  required?: boolean
  delivery?: HostAppPackageDependencyDelivery
}

export interface HostAppResourceDependency extends HostAppPackageDependency {
  downloadUrl?: string
  fallbackUrl?: string
  archiveType?: 'zip'
  sha256?: string
  sizeBytes?: number
  resourceDirectoryName?: string
  manifestFileName?: string
  mounts?: HostAppResourceMount[]
}

export interface HostAppResourceMount {
  source: string
  target: string
  kind?: HostAppResourceMountKind
}

export interface HostAppModuleCatalogEntry {
  id: HostAppId
  installation: Partial<HostAppInstallationManifest> & {
    source: HostAppInstallSource
  }
}

export interface HostAppModuleCatalog {
  schemaVersion: 'host-app-module-catalog-v0'
  packages: HostAppModuleCatalogEntry[]
  runtimePacks?: HostAppRuntimePackCatalogEntry[]
}

export interface HostAppRuntimePackArtifact {
  downloadUrl: string
  fallbackUrl?: string
  archiveType: 'zip'
  sha256: string
  sizeBytes: number
}

export interface HostAppRuntimePackCatalogEntry {
  id: string
  version: string
  resourceDirectoryName: string
  manifestFileName: string
  artifacts: Record<string, HostAppRuntimePackArtifact>
}

export interface HostAppManifestMetadata {
  notes?: string
}

export interface HostAppManifest {
  schemaVersion: 'module-manifest-v0'
  id: HostAppId
  name: string
  kind: HostAppKind
  workspacePath: string
  adapter: HostAppAdapterManifest
  ui: HostAppUiManifest
  permissions: HostAppPermissionManifest
  lifecycle: HostAppLifecycleManifest
  installation?: HostAppInstallationManifest
  requirements?: HostAppRequirementsManifest
  health?: HostAppHealthManifest
  metadata?: HostAppManifestMetadata
}

export interface HostAppInstallationInfo {
  state: HostAppInstallationState
  source: HostAppInstallSource
  path?: string
  message?: string
  action?: HostAppInstallationAction
  catalogVersion?: string
  catalogChannel?: HostAppReleaseChannel
  installedVersion?: string
  installedChannel?: HostAppReleaseChannel
  installedSha256?: string
  installedAt?: string
  updateAvailable?: boolean
  rollbackAvailable?: boolean
  resourceDependencyStatuses?: HostAppResourceDependencyInfo[]
  runtimeDependencyStatuses?: HostAppRuntimeDependencyInfo[]
}

export interface HostAppRuntimeDependencyInfo {
  id: string
  name?: string
  required: boolean
  requestedVersion?: string
  available: boolean
  runtimePackId?: string
  installedVersion?: string
  runtimeRoot?: string
  reason?: string
}

export interface HostAppResourceDependencyInfo {
  id: string
  name?: string
  required: boolean
  delivery?: HostAppPackageDependencyDelivery
  requestedVersion?: string
  available: boolean
  installedVersion?: string
  resourceRoot?: string
  reason?: string
}

export interface HostAppRuntimeInfo {
  pid?: number
  url?: string
  daemonUrl?: string
  webUrl?: string
  port?: number
  logPath?: string
  startedAt?: string
  updatedAt?: string
  exitedAt?: string
  exitCode?: number
}

export interface HostAppErrorInfo {
  code: string
  message: string
  details?: string
}

export interface HostAppState {
  id: HostAppId
  status: HostAppStatus
  manifest?: HostAppManifest
  installation?: HostAppInstallationInfo
  runtime?: HostAppRuntimeInfo
  lastError?: HostAppErrorInfo
}

export interface HostAppActionResult {
  ok: boolean
  app?: HostAppState
  error?: HostAppErrorInfo
}

export interface HostAppListResult {
  apps: HostAppState[]
}

export interface HostAppCatalogUpdatedPayload {
  refreshedAt: string
  apps?: HostAppState[]
}

export type HostAppInstallStage =
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'installing'
  | 'complete'

export interface HostAppInstallProgressPayload {
  id: HostAppId
  stage: HostAppInstallStage
  downloaded?: number
  total?: number
  message?: string
}

export interface HostAppStartInput {
  id: HostAppId
  projectDir?: string
}

export interface HostAppInstallInput {
  id: HostAppId
}

export interface HostAppUpdateInput {
  id: HostAppId
}

export interface HostAppRollbackInput {
  id: HostAppId
}

export interface HostAppStopInput {
  id: HostAppId
}

export interface HostAppOpenInput {
  id: HostAppId
}
