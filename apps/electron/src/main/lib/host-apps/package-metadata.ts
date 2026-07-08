import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type {
  HostAppAdapterManifest,
  HostAppAdapterType,
  HostAppErrorInfo,
  HostAppHealthCheckType,
  HostAppHealthManifest,
  HostAppManifest,
  HostAppRequirementsManifest,
  HostAppUiManifest,
} from '@proma/shared'

export interface HostAppInstalledPackageLaunchResult {
  manifest: HostAppManifest
  runtimeManifest?: HostAppPackageRuntimeManifest
}

export type HostAppInstalledPackageLaunchResolution =
  | { ok: true; value: HostAppInstalledPackageLaunchResult }
  | { ok: false; error: HostAppErrorInfo }

export interface HostAppPackageRuntimeManifest {
  schemaVersion?: string
  id?: string
  mode?: string
  standalone: boolean
  dependencyMode?: string
  runtime?: {
    command?: string[]
  }
  adapter?: {
    type?: HostAppAdapterType
    profile?: string
    cwd?: string
  }
  ui?: Partial<HostAppUiManifest>
  health?: Partial<HostAppHealthManifest> & {
    usesReportedUrl?: boolean
  }
  requirements?: HostAppRequirementsManifest
  requiredArtifacts?: string[]
  unresolvedDependencies?: {
    reason?: string
  }
}

const ADAPTER_TYPES = new Set<HostAppAdapterType>(['native-host', 'open-design-sidecars', 'openscience-cli'])
const HEALTH_TYPES = new Set<HostAppHealthCheckType>(['none', 'http', 'reported-url'])

export function resolveInstalledPackageLaunchManifest(
  manifest: HostAppManifest,
  options: {
    workspaceRoot: string
  },
): HostAppInstalledPackageLaunchResolution {
  const installation = manifest.installation
  if (installation?.source !== 'downloadable' || !installation.runtimeManifestPath) {
    return { ok: true, value: { manifest } }
  }

  const runtimeManifestPath = resolvePackageMetadataPath(
    options.workspaceRoot,
    installation.runtimeManifestPath,
    'runtime manifest',
  )
  if (!runtimeManifestPath.ok) return runtimeManifestPath

  if (installation.packageManifestPath) {
    const packageManifestPath = resolvePackageMetadataPath(
      options.workspaceRoot,
      installation.packageManifestPath,
      'package manifest',
    )
    if (!packageManifestPath.ok) return packageManifestPath
  }

  const runtimeManifest = readRuntimeManifest(runtimeManifestPath.value, manifest.name)
  if (!runtimeManifest.ok) return runtimeManifest

  const packageRuntime = runtimeManifest.value
  if (!packageRuntime.standalone) {
    return {
      ok: false,
      error: {
        code: 'HOST_APP_PACKAGE_NOT_STANDALONE',
        message: `${manifest.name} 下载包还不能独立启动`,
        details: [
          packageRuntime.dependencyMode ? `dependencyMode: ${packageRuntime.dependencyMode}` : null,
          packageRuntime.unresolvedDependencies?.reason,
          '当前下载包只允许安装校验，不能回退到源码 profile 启动。',
        ].filter(Boolean).join('\n'),
      },
    }
  }

  const command = packageRuntime.runtime?.command
  if (!Array.isArray(command) || command.length === 0 || command.some((part) => typeof part !== 'string' || part.length === 0)) {
    return {
      ok: false,
      error: {
        code: 'HOST_APP_PACKAGE_COMMAND_MISSING',
        message: `${manifest.name} 下载包缺少可用启动命令`,
        details: `runtimeManifestPath: ${installation.runtimeManifestPath}`,
      },
    }
  }

  const adapter = createPackageAdapterManifest(manifest, packageRuntime, command, options)
  if (!adapter.ok) return adapter

  return {
    ok: true,
    value: {
      manifest: {
        ...manifest,
        adapter: adapter.value,
        requirements: packageRuntime.requirements,
        ui: createPackageUiManifest(manifest.ui, packageRuntime),
        health: createPackageHealthManifest(manifest.health, packageRuntime),
      },
      runtimeManifest: packageRuntime,
    },
  }
}

function createPackageAdapterManifest(
  manifest: HostAppManifest,
  runtimeManifest: HostAppPackageRuntimeManifest,
  command: string[],
  options: {
    workspaceRoot: string
  },
): { ok: true; value: HostAppAdapterManifest } | { ok: false; error: HostAppErrorInfo } {
  const adapterType = runtimeManifest.adapter?.type ?? manifest.adapter.type
  if (!ADAPTER_TYPES.has(adapterType)) {
    return {
      ok: false,
      error: {
        code: 'HOST_APP_PACKAGE_ADAPTER_INVALID',
        message: `${manifest.name} 下载包 adapter.type 无效`,
        details: `adapter.type: ${String(runtimeManifest.adapter?.type)}`,
      },
    }
  }

  const cwd = resolvePackageCwd(manifest, runtimeManifest.adapter?.cwd, options)
  if (!cwd.ok) return cwd

  const [runtimeCommand, ...runtimeArgs] = command
  return {
    ok: true,
    value: {
      ...manifest.adapter,
      type: adapterType,
      profile: runtimeManifest.adapter?.profile ?? `${runtimeManifest.mode ?? 'package'}-runtime`,
      cwd: cwd.value,
      command: runtimeCommand,
      args: runtimeArgs,
      requiredArtifacts: runtimeManifest.requiredArtifacts ?? manifest.adapter.requiredArtifacts,
    },
  }
}

function createPackageUiManifest(
  ui: HostAppUiManifest,
  runtimeManifest: HostAppPackageRuntimeManifest,
): HostAppUiManifest {
  return {
    ...ui,
    ...(typeof runtimeManifest.ui?.urlTemplate === 'string' ? { urlTemplate: runtimeManifest.ui.urlTemplate } : {}),
  }
}

function createPackageHealthManifest(
  health: HostAppManifest['health'],
  runtimeManifest: HostAppPackageRuntimeManifest,
): HostAppManifest['health'] {
  const runtimeHealth = runtimeManifest.health
  if (!runtimeHealth) return health
  const type = runtimeHealth.type
  if (type && !HEALTH_TYPES.has(type)) return health

  return {
    type: type ?? health?.type ?? 'none',
    timeoutMs: typeof runtimeHealth.timeoutMs === 'number' ? runtimeHealth.timeoutMs : health?.timeoutMs ?? 30000,
    urlTemplate: typeof runtimeHealth.urlTemplate === 'string' ? runtimeHealth.urlTemplate : health?.urlTemplate,
  }
}

function resolvePackageCwd(
  manifest: HostAppManifest,
  packageCwd: string | undefined,
  options: {
    workspaceRoot: string
  },
): { ok: true; value: string } | { ok: false; error: HostAppErrorInfo } {
  if (!packageCwd || packageCwd === '.') return { ok: true, value: manifest.workspacePath }
  if (path.isAbsolute(packageCwd)) {
    return {
      ok: false,
      error: {
        code: 'HOST_APP_PACKAGE_CWD_DENIED',
        message: `${manifest.name} 下载包 cwd 不能使用绝对路径`,
        details: packageCwd,
      },
    }
  }

  const workspaceRoot = path.resolve(options.workspaceRoot)
  const resolvedCwd = path.resolve(workspaceRoot, packageCwd)
  if (!isPathInside(resolvedCwd, workspaceRoot)) {
    return {
      ok: false,
      error: {
        code: 'HOST_APP_PACKAGE_CWD_DENIED',
        message: `${manifest.name} 下载包 cwd 越界`,
        details: packageCwd,
      },
    }
  }

  return {
    ok: true,
    value: normalizePath(path.join(manifest.workspacePath, path.relative(workspaceRoot, resolvedCwd))),
  }
}

function resolvePackageMetadataPath(
  workspaceRoot: string,
  metadataPath: string,
  label: string,
): { ok: true; value: string } | { ok: false; error: HostAppErrorInfo } {
  const resolvedWorkspaceRoot = path.resolve(workspaceRoot)
  const resolvedPath = path.resolve(resolvedWorkspaceRoot, metadataPath)
  if (!isPathInside(resolvedPath, resolvedWorkspaceRoot)) {
    return {
      ok: false,
      error: {
        code: 'HOST_APP_PACKAGE_METADATA_PATH_DENIED',
        message: `下载包 ${label} 路径越界`,
        details: metadataPath,
      },
    }
  }
  if (!existsSync(resolvedPath)) {
    return {
      ok: false,
      error: {
        code: 'HOST_APP_PACKAGE_METADATA_MISSING',
        message: `下载包缺少 ${label}`,
        details: metadataPath,
      },
    }
  }

  return { ok: true, value: resolvedPath }
}

function readRuntimeManifest(
  filePath: string,
  appName: string,
): { ok: true; value: HostAppPackageRuntimeManifest } | { ok: false; error: HostAppErrorInfo } {
  try {
    const value = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown
    if (!value || typeof value !== 'object') {
      return {
        ok: false,
        error: {
          code: 'HOST_APP_PACKAGE_RUNTIME_MANIFEST_INVALID',
          message: `${appName} runtime manifest 必须是对象`,
        },
      }
    }
    const manifest = value as Partial<HostAppPackageRuntimeManifest>
    if (typeof manifest.standalone !== 'boolean') {
      return {
        ok: false,
        error: {
          code: 'HOST_APP_PACKAGE_RUNTIME_MANIFEST_INVALID',
          message: `${appName} runtime manifest 缺少 standalone 布尔值`,
        },
      }
    }

    return { ok: true, value: manifest as HostAppPackageRuntimeManifest }
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'HOST_APP_PACKAGE_RUNTIME_MANIFEST_INVALID',
        message: `${appName} runtime manifest 解析失败`,
        details: error instanceof Error ? error.message : String(error),
      },
    }
  }
}

function normalizePath(value: string): string {
  return value.split(path.sep).join('/')
}

function isPathInside(childPath: string, parentPath: string): boolean {
  const relativePath = path.relative(parentPath, childPath)
  return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath))
}
