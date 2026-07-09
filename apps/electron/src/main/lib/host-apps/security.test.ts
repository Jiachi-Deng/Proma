import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import path from 'node:path'
import { DEFAULT_HOST_APP_MANIFESTS } from './manifests'
import { buildHostAppEnv, resolveOpenDesignNamespace } from './security'

const promaManifest = DEFAULT_HOST_APP_MANIFESTS.find((manifest) => manifest.id === 'proma')
if (!promaManifest) throw new Error('Proma manifest is missing')
const openDesignManifest = DEFAULT_HOST_APP_MANIFESTS.find((manifest) => manifest.id === 'open-design')
if (!openDesignManifest) throw new Error('OpenDesign manifest is missing')
const openScienceManifest = DEFAULT_HOST_APP_MANIFESTS.find((manifest) => manifest.id === 'openscience')
if (!openScienceManifest) throw new Error('OpenScience manifest is missing')

const originalPath = process.env.PATH
const originalHome = process.env.HOME

beforeEach(() => {
  process.env.PATH = path.join('/usr', 'bin')
  process.env.HOME = path.join('/Users', 'jachi')
})

afterEach(() => {
  if (originalPath === undefined) delete process.env.PATH
  else process.env.PATH = originalPath
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
})

describe('resolveOpenDesignNamespace', () => {
  test('Given the same absolute host state root When resolving repeatedly Then returns a stable namespace', () => {
    const absoluteRoot = path.resolve('fixtures', 'host-state')
    const equivalentRoot = path.join(absoluteRoot, 'nested', '..')

    expect(resolveOpenDesignNamespace(absoluteRoot)).toBe(resolveOpenDesignNamespace(absoluteRoot))
    expect(resolveOpenDesignNamespace(equivalentRoot)).toBe(resolveOpenDesignNamespace(absoluteRoot))
  })

  test('Given different host state roots When resolving Then returns isolated namespaces', () => {
    const firstRoot = path.resolve('fixtures', 'host-state-a')
    const secondRoot = path.resolve('fixtures', 'host-state-b')

    expect(resolveOpenDesignNamespace(firstRoot)).not.toBe(resolveOpenDesignNamespace(secondRoot))
  })

  test('Given a host state root with unsafe path characters When resolving Then returns a socket-safe namespace', () => {
    const namespace = resolveOpenDesignNamespace(path.resolve('fixtures', 'Host State @ smoke'))

    expect(namespace).toMatch(/^simulator-open-design-[a-f0-9]{12}$/)
  })
})

describe('OpenDesign manifest namespace', () => {
  test('Given source launch profiles When reading arguments Then defers namespace selection to runtime expansion', () => {
    expect(openDesignManifest.adapter.args).toContain('${openDesignNamespace}')
    expect(openDesignManifest.adapter.launchProfiles?.['source-dev']?.args).toContain('${openDesignNamespace}')
  })
})

describe('buildHostAppEnv', () => {
  test('Given runtime path prefixes When building env Then prepends them to PATH', () => {
    const node24Bin = path.join('/tmp', 'node24', 'bin')
    const sharedRuntimeBin = path.join('/tmp', 'host-runtimes', 'bin')

    const env = buildHostAppEnv(openDesignManifest, {
      hostStateDir: path.join('/tmp', 'host-state'),
      pathPrefixes: [node24Bin, sharedRuntimeBin, node24Bin],
    })

    expect(env.PATH).toBe([
      node24Bin,
      sharedRuntimeBin,
      path.join('/usr', 'bin'),
    ].join(path.delimiter))
  })

  test('Given no runtime path prefixes When building env Then preserves PATH', () => {
    const env = buildHostAppEnv(openScienceManifest, {
      hostStateDir: path.join('/tmp', 'host-state'),
    })

    expect(env.PATH).toBe(path.join('/usr', 'bin'))
  })

  test('Given Proma host app When building env Then preserves user HOME', () => {
    const env = buildHostAppEnv(promaManifest, {
      hostStateDir: path.join('/tmp', 'host-state'),
    })

    expect(env.HOME).toBe(path.join('/Users', 'jachi'))
    expect(env.COREPACK_HOME).toBeUndefined()
    expect(env.npm_config_cache).toBeUndefined()
  })

  test('Given OpenDesign workspace When building env Then isolates package manager state', () => {
    const hostStateDir = path.join('/tmp', 'host-state')
    const env = buildHostAppEnv(openDesignManifest, { hostStateDir })
    const appStateDir = path.join(hostStateDir, 'open-design')

    expect(env.PROMA_HOST_APP_STATE_DIR).toBe(appStateDir)
    expect(env.PROMA_HOST_APP_DATA_DIR).toBe(path.join(appStateDir, 'data'))
    expect(env.HOME).toBe(path.join(appStateDir, 'home'))
    expect(env.COREPACK_HOME).toBe(path.join(appStateDir, 'corepack'))
    expect(env.PNPM_HOME).toBe(path.join(appStateDir, 'pnpm-home'))
    expect(env.npm_config_cache).toBe(path.join(appStateDir, 'npm-cache'))
    expect(env.npm_config_store_dir).toBe(path.join(appStateDir, 'pnpm-store'))
    expect(env.OD_DATA_DIR).toBe(path.join(appStateDir, 'data'))
    expect(env.OD_PACKAGED_NAMESPACE).toBeUndefined()
    expect(env.OD_RESOURCE_ROOT).toBeUndefined()
  })

  test('Given external workspace root When building env Then mutable data dirs stay outside install root', () => {
    const hostStateDir = path.join('/tmp', 'host-state')
    const workspaceRoot = path.join('/tmp', 'simulator', 'vendor', 'openscience')
    const env = buildHostAppEnv(openScienceManifest, { hostStateDir, workspaceRoot })

    const mutableDirs = [
      env.PROMA_HOST_APP_STATE_DIR,
      env.PROMA_HOST_APP_DATA_DIR,
      env.HOME,
      env.XDG_CONFIG_HOME,
      env.XDG_DATA_HOME,
      env.XDG_CACHE_HOME,
      env.XDG_STATE_HOME,
      env.COREPACK_HOME,
      env.PNPM_HOME,
      env.npm_config_cache,
      env.npm_config_store_dir,
    ].filter((value): value is string => Boolean(value))

    expect(mutableDirs.length).toBeGreaterThan(0)
    for (const dir of mutableDirs) {
      expect(isPathInside(dir, workspaceRoot)).toBe(false)
      expect(isPathInside(dir, hostStateDir)).toBe(true)
    }
  })

  test('Given OpenDesign packaged headless profile When building env Then provides packaged runtime paths', () => {
    const hostStateDir = path.join('/tmp', 'host-state')
    const workspaceRoot = path.join('/tmp', 'simulator', 'vendor', 'open-design')
    const packagedManifest = {
      ...openDesignManifest,
      adapter: {
        ...openDesignManifest.adapter,
        profile: 'packaged-headless',
      },
    }
    const env = buildHostAppEnv(packagedManifest, { hostStateDir, workspaceRoot })
    const appStateDir = path.join(hostStateDir, 'open-design')

    expect(env.OD_DATA_DIR).toBe(path.join(appStateDir, 'data'))
    expect(env.OD_PACKAGED_NAMESPACE).toBe(resolveOpenDesignNamespace(hostStateDir))
    expect(env.OD_RESOURCE_ROOT).toBe(workspaceRoot)
    expect(isPathInside(env.OD_DATA_DIR!, workspaceRoot)).toBe(false)
    expect(isPathInside(env.OD_DATA_DIR!, hostStateDir)).toBe(true)
  })

  test('Given OpenScience workspace When building env Then isolates XDG state', () => {
    const hostStateDir = path.join('/tmp', 'host-state')
    const env = buildHostAppEnv(openScienceManifest, { hostStateDir })
    const appStateDir = path.join(hostStateDir, 'openscience')

    expect(env.HOME).toBe(path.join(appStateDir, 'home'))
    expect(env.XDG_CONFIG_HOME).toBe(path.join(appStateDir, 'config'))
    expect(env.XDG_DATA_HOME).toBe(path.join(appStateDir, 'data'))
    expect(env.XDG_CACHE_HOME).toBe(path.join(appStateDir, 'cache'))
    expect(env.XDG_STATE_HOME).toBe(path.join(appStateDir, 'state'))
  })
})

function isPathInside(childPath: string, parentPath: string): boolean {
  const relativePath = path.relative(parentPath, childPath)
  return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath))
}
