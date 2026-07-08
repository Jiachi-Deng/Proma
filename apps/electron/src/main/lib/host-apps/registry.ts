import fs from 'node:fs'
import path from 'node:path'
import type {
  HostAppErrorInfo,
  HostAppId,
  HostAppInstallationInfo,
  HostAppManifest,
  HostAppModuleCatalog,
  HostAppState,
} from '@proma/shared'
import { applyHostAppModuleCatalog } from './catalog'
import { DEFAULT_HOST_APP_MANIFESTS } from './manifests'

export interface HostAppRegistryOptions {
  simulatorRoot?: string
  startDir?: string
  manifests?: readonly HostAppManifest[]
  moduleCatalog?: HostAppModuleCatalog | null
  allowedWorkspaceRoots?: readonly string[]
}

interface WorkspaceResolution {
  status: 'ok' | 'missing' | 'outside-allowed-roots'
  absolutePath?: string
  error?: HostAppErrorInfo
}

export function listHostApps(options: HostAppRegistryOptions = {}): HostAppState[] {
  const simulatorRoot = options.simulatorRoot ?? resolveSimulatorRoot(options.startDir)
  const manifests = applyHostAppModuleCatalog(
    options.manifests ?? DEFAULT_HOST_APP_MANIFESTS,
    options.moduleCatalog,
  )
  const allowedWorkspaceRoots = resolveAllowedWorkspaceRoots(simulatorRoot, options.allowedWorkspaceRoots)

  return manifests.map((manifest) => manifestToState(manifest, simulatorRoot, allowedWorkspaceRoots))
}

export function getHostApp(id: HostAppId, options: HostAppRegistryOptions = {}): HostAppState | null {
  return listHostApps(options).find((app) => app.id === id) ?? null
}

export function resolveSimulatorRoot(startDir = process.cwd()): string {
  let current = path.resolve(startDir)

  while (true) {
    const parent = path.dirname(current)
    const parentName = path.basename(parent)
    const currentName = path.basename(current)

    if (currentName === 'Proma' && parentName === 'vendor') {
      return path.dirname(parent)
    }

    if (current === parent) {
      return path.resolve(startDir, '..', '..')
    }

    current = parent
  }
}

function manifestToState(
  manifest: HostAppManifest,
  simulatorRoot: string,
  allowedWorkspaceRoots: readonly string[],
): HostAppState {
  const workspace = resolveWorkspacePath(simulatorRoot, manifest.workspacePath, allowedWorkspaceRoots)
  const installation = manifestToInstallationInfo(manifest, workspace)

  if (workspace.status === 'ok') {
    return {
      id: manifest.id,
      status: manifest.kind === 'host' ? 'active' : 'stopped',
      manifest,
      installation,
      runtime: {
        updatedAt: new Date().toISOString(),
      },
    }
  }

  return {
    id: manifest.id,
    status: 'missing',
    manifest,
    installation,
    lastError: installation.state === 'not-installed'
      ? {
          code: 'HOST_APP_NOT_INSTALLED',
          message: `模块尚未安装: ${manifest.name}`,
          details: installation.message,
        }
      : workspace.error,
  }
}

function manifestToInstallationInfo(
  manifest: HostAppManifest,
  workspace: WorkspaceResolution,
): HostAppInstallationInfo {
  const source = manifest.installation?.source ?? 'bundled-source'

  if (workspace.status === 'ok') {
    return {
      state: 'available',
      source,
      path: workspace.absolutePath,
      catalogVersion: manifest.installation?.version,
      catalogChannel: manifest.installation?.channel,
    }
  }

  if (workspace.status === 'missing' && source === 'downloadable') {
    return {
      state: 'not-installed',
      source,
      message: manifest.installation?.installHint ?? `模块尚未安装: ${manifest.name}`,
      action: 'download',
      catalogVersion: manifest.installation?.version,
      catalogChannel: manifest.installation?.channel,
    }
  }

  return {
    state: 'invalid',
    source,
    message: workspace.error?.message ?? `模块不可用: ${manifest.name}`,
    action: 'repair',
    catalogVersion: manifest.installation?.version,
    catalogChannel: manifest.installation?.channel,
  }
}

function resolveWorkspacePath(
  simulatorRoot: string,
  workspacePath: string,
  allowedWorkspaceRoots: readonly string[],
): WorkspaceResolution {
  const absolutePath = path.resolve(simulatorRoot, workspacePath)

  if (!allowedWorkspaceRoots.some((root) => isPathInside(absolutePath, root))) {
    return {
      status: 'outside-allowed-roots',
      error: {
        code: 'HOST_APP_OUTSIDE_WORKSPACE_ROOTS',
        message: `模块路径必须位于允许的 workspace 根目录内: ${workspacePath}`,
      },
    }
  }

  if (!fs.existsSync(absolutePath)) {
    return {
      status: 'missing',
      error: {
        code: 'HOST_APP_WORKSPACE_MISSING',
        message: `模块目录不存在: ${workspacePath}`,
        details: '如果这是按需下载模块，应将 manifest installation.source 设置为 downloadable。',
      },
    }
  }

  return {
    status: 'ok',
    absolutePath,
  }
}

function resolveAllowedWorkspaceRoots(
  simulatorRoot: string,
  allowedWorkspaceRoots?: readonly string[],
): string[] {
  const roots = allowedWorkspaceRoots?.length
    ? allowedWorkspaceRoots
    : [path.resolve(simulatorRoot, 'vendor')]

  return roots.map((root) => path.resolve(simulatorRoot, root))
}

function isPathInside(childPath: string, parentPath: string): boolean {
  const relativePath = path.relative(parentPath, childPath)
  return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath))
}
