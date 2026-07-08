import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import path from 'node:path'
import { DEFAULT_HOST_APP_MANIFESTS } from './manifests'
import { buildHostAppEnv } from './security'

const openDesignManifest = DEFAULT_HOST_APP_MANIFESTS.find((manifest) => manifest.id === 'open-design')
if (!openDesignManifest) throw new Error('OpenDesign manifest is missing')
const openScienceManifest = DEFAULT_HOST_APP_MANIFESTS.find((manifest) => manifest.id === 'openscience')
if (!openScienceManifest) throw new Error('OpenScience manifest is missing')

const originalPath = process.env.PATH

beforeEach(() => {
  process.env.PATH = path.join('/usr', 'bin')
})

afterEach(() => {
  if (originalPath === undefined) delete process.env.PATH
  else process.env.PATH = originalPath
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
})
