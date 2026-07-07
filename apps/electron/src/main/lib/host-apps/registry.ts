import fs from 'node:fs'
import path from 'node:path'
import type { HostAppErrorInfo, HostAppId, HostAppManifest, HostAppState } from '@proma/shared'
import { DEFAULT_HOST_APP_MANIFESTS } from './manifests'

export interface HostAppRegistryOptions {
  simulatorRoot?: string
  startDir?: string
}

interface WorkspaceResolution {
  status: 'ok' | 'missing' | 'outside-vendor'
  absolutePath?: string
  error?: HostAppErrorInfo
}

export function listHostApps(options: HostAppRegistryOptions = {}): HostAppState[] {
  const simulatorRoot = options.simulatorRoot ?? resolveSimulatorRoot(options.startDir)

  return DEFAULT_HOST_APP_MANIFESTS.map((manifest) => manifestToState(manifest, simulatorRoot))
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

function manifestToState(manifest: HostAppManifest, simulatorRoot: string): HostAppState {
  const workspace = resolveWorkspacePath(simulatorRoot, manifest.workspacePath)

  if (workspace.status === 'ok') {
    return {
      id: manifest.id,
      status: manifest.kind === 'host' ? 'active' : 'stopped',
      manifest,
      runtime: {
        updatedAt: new Date().toISOString(),
      },
    }
  }

  return {
    id: manifest.id,
    status: 'missing',
    manifest,
    lastError: workspace.error,
  }
}

function resolveWorkspacePath(simulatorRoot: string, workspacePath: string): WorkspaceResolution {
  const vendorRoot = path.resolve(simulatorRoot, 'vendor')
  const absolutePath = path.resolve(simulatorRoot, workspacePath)

  if (!isPathInside(absolutePath, vendorRoot)) {
    return {
      status: 'outside-vendor',
      error: {
        code: 'HOST_APP_OUTSIDE_VENDOR',
        message: `模块路径必须位于 vendor 目录内: ${workspacePath}`,
      },
    }
  }

  if (!fs.existsSync(absolutePath)) {
    return {
      status: 'missing',
      error: {
        code: 'HOST_APP_WORKSPACE_MISSING',
        message: `模块目录不存在: ${workspacePath}`,
      },
    }
  }

  return {
    status: 'ok',
    absolutePath,
  }
}

function isPathInside(childPath: string, parentPath: string): boolean {
  const relativePath = path.relative(parentPath, childPath)
  return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath))
}
