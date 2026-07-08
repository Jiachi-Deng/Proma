import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import path from 'node:path'
import { DEFAULT_HOST_APP_MANIFESTS } from './manifests'
import { buildHostAppEnv } from './security'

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

    expect(env.HOME).toBe(path.join(appStateDir, 'home'))
    expect(env.COREPACK_HOME).toBe(path.join(appStateDir, 'corepack'))
    expect(env.PNPM_HOME).toBe(path.join(appStateDir, 'pnpm-home'))
    expect(env.npm_config_cache).toBe(path.join(appStateDir, 'npm-cache'))
    expect(env.npm_config_store_dir).toBe(path.join(appStateDir, 'pnpm-store'))
    expect(env.OD_DATA_DIR).toBe(path.join(appStateDir, 'data'))
    expect(env.OD_PACKAGED_NAMESPACE).toBeUndefined()
    expect(env.OD_RESOURCE_ROOT).toBeUndefined()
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
    expect(env.OD_PACKAGED_NAMESPACE).toBe('simulator-open-design')
    expect(env.OD_RESOURCE_ROOT).toBe(workspaceRoot)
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
