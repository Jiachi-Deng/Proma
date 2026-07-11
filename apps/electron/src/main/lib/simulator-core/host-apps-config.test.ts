import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  createSimulatorHostAppCatalogRefreshOptions,
  createSimulatorHostAppRuntimeOptions,
  DEFAULT_HOST_APP_CATALOG_URL,
  resolveBundledOpenDesignNode24PathPrefixes,
  resolveSimulatorHostAppResourcePackResourcesDirs,
  resolveHostAppResourceDependencyErrors,
  resolveHostAppRuntimeDependencyErrors,
  resolveHostAppRuntimePathPrefixes,
} from './host-apps-config'
import { HOST_APP_RELEASE_PUBLIC_KEY_PEM } from '../host-apps/release-trust'
import { DEFAULT_HOST_APP_MANIFESTS } from '../host-apps/manifests'

const hostAppConfigEnvKeys = [
  'PROMA_HOST_APP_CATALOG_URL',
  'PROMA_HOST_STATE_DIR',
  'PROMA_HOST_APP_CATALOG_CACHE_PATH',
  'PROMA_HOST_APP_CATALOG_SIGNATURE_URL',
  'PROMA_HOST_APP_CATALOG_SIGNATURE_CACHE_PATH',
  'PROMA_HOST_APP_CATALOG_PUBLIC_KEY_PATH',
  'PROMA_HOST_APP_CATALOG_SHA256',
  'PROMA_HOST_APP_CATALOG_TIMEOUT_MS',
  'PROMA_OPEN_DESIGN_PROFILE',
  'PROMA_OPEN_DESIGN_NODE24_PATH',
  'PROMA_OPEN_DESIGN_RUNTIME_PATH_PREFIXES',
  'PROMA_SIMULATOR_ROOT',
  'PROMA_HOST_APP_PROMA_ORIGIN',
] as const

type HostAppConfigEnvKey = typeof hostAppConfigEnvKeys[number]

const originalEnv = hostAppConfigEnvKeys.reduce<Record<HostAppConfigEnvKey, string | undefined>>((values, key) => {
  values[key] = process.env[key]
  return values
}, {} as Record<HostAppConfigEnvKey, string | undefined>)

beforeEach(() => {
  for (const key of hostAppConfigEnvKeys) delete process.env[key]
})

afterEach(() => {
  for (const key of hostAppConfigEnvKeys) {
    const value = originalEnv[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('createSimulatorHostAppRuntimeOptions', () => {
  test('Given simulator root override When creating runtime options Then uses the override', () => {
    const simulatorRoot = path.join('/tmp', 'custom-simulator-root')
    process.env.PROMA_HOST_STATE_DIR = path.join('/tmp', 'proma-host-state-runtime')
    process.env.PROMA_SIMULATOR_ROOT = simulatorRoot

    expect(createSimulatorHostAppRuntimeOptions()).toMatchObject({
      simulatorRoot,
    })
  })

  test('Given runtime path env overrides When creating runtime options Then normalizes path prefixes', () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'proma-host-config-'))
    try {
      const node24Dir = path.join(tempRoot, 'node24')
      const node24Bin = path.join(node24Dir, 'node')
      const sharedRuntimeBin = path.join(tempRoot, 'host-runtimes', 'bin')
      mkdirSync(node24Dir, { recursive: true })
      writeFileSync(node24Bin, '#!/bin/sh\necho v24.0.0\n', 'utf-8')
      process.env.PROMA_OPEN_DESIGN_NODE24_PATH = node24Bin
      process.env.PROMA_OPEN_DESIGN_RUNTIME_PATH_PREFIXES = [
        sharedRuntimeBin,
        node24Dir,
      ].join(path.delimiter)

      expect(createSimulatorHostAppRuntimeOptions().runtimePathPrefixes).toEqual({
        'open-design': [
          node24Dir,
          sharedRuntimeBin,
        ],
      })
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  test('Given no origin override When creating runtime options Then uses the dev renderer origin', () => {
    expect(createSimulatorHostAppRuntimeOptions().promaOrigin).toBe('http://localhost:5173')
  })

  test('Given origin override When creating runtime options Then uses the override', () => {
    process.env.PROMA_HOST_APP_PROMA_ORIGIN = 'http://localhost:7777'

    expect(createSimulatorHostAppRuntimeOptions().promaOrigin).toBe('http://localhost:7777')
  })

  test('Given OpenDesign profile override When creating runtime options Then applies the adapter profile override', () => {
    process.env.PROMA_OPEN_DESIGN_PROFILE = 'packaged-headless'

    expect(createSimulatorHostAppRuntimeOptions().adapterProfileOverrides).toEqual({
      'open-design': 'packaged-headless',
    })
  })

  test('Given host state dir When creating runtime options Then user-installed resources dir is first', () => {
    const hostStateDir = path.join('/tmp', 'proma-host-state-resources')
    process.env.PROMA_HOST_STATE_DIR = hostStateDir

    const options = createSimulatorHostAppRuntimeOptions()

    expect(options.resourcePackResourcesDirs?.[0]).toBe(path.join(hostStateDir, 'resources'))
  })

  test('Given catalog runtime dependencies and bundled Bun runtime When resolving prefixes Then applies shared runtime pack to OpenScience', () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'proma-host-config-runtime-'))
    try {
      const resourcesDir = path.join(tempRoot, 'resources')
      const bunBinDir = path.join(resourcesDir, 'runtimes', 'bun', 'darwin-arm64', 'bin')
      mkdirSync(bunBinDir, { recursive: true })
      writeExecutable(path.join(bunBinDir, 'bun'), '1.3.5')

      const prefixes = resolveHostAppRuntimePathPrefixes(DEFAULT_HOST_APP_MANIFESTS, {
        schemaVersion: 'host-app-module-catalog-v0',
        packages: [
          {
            id: 'openscience',
            installation: {
              source: 'downloadable',
              runtimeDependencies: [
                {
                  id: 'bun',
                  name: 'Bun',
                  version: '>=1.3.5',
                  required: true,
                },
              ],
            },
          },
        ],
      }, {
        resourcesDirs: [resourcesDir],
        platform: 'darwin',
        arch: 'arm64',
      })

      expect(prefixes.openscience).toEqual([bunBinDir])
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  test('Given OpenDesign explicit runtime and catalog runtime dependency When resolving prefixes Then explicit runtime stays first', () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'proma-host-config-runtime-'))
    try {
      const resourcesDir = path.join(tempRoot, 'resources')
      const explicitBinDir = path.join(tempRoot, 'explicit-node24', 'bin')
      const bundledBinDir = path.join(resourcesDir, 'runtimes', 'node24', 'darwin-arm64', 'bin')
      mkdirSync(explicitBinDir, { recursive: true })
      mkdirSync(bundledBinDir, { recursive: true })
      writeExecutable(path.join(explicitBinDir, 'node'), 'v24.10.0')
      writeExecutable(path.join(bundledBinDir, 'node'), 'v24.11.1')
      process.env.PROMA_OPEN_DESIGN_NODE24_PATH = path.join(explicitBinDir, 'node')

      const prefixes = resolveHostAppRuntimePathPrefixes(DEFAULT_HOST_APP_MANIFESTS, {
        schemaVersion: 'host-app-module-catalog-v0',
        packages: [
          {
            id: 'open-design',
            installation: {
              source: 'downloadable',
              runtimeDependencies: [
                {
                  id: 'node',
                  name: 'Node.js',
                  version: '>=24.0.0 <25.0.0',
                  required: true,
                },
              ],
            },
          },
        ],
      }, {
        resourcesDirs: [resourcesDir],
        platform: 'darwin',
        arch: 'arm64',
      })

      expect(prefixes['open-design']).toEqual([
        explicitBinDir,
        bundledBinDir,
      ])
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  test('Given required catalog runtime pack is missing When resolving dependency errors Then module gets a preflight error', () => {
    const errors = resolveHostAppRuntimeDependencyErrors(DEFAULT_HOST_APP_MANIFESTS, {
      schemaVersion: 'host-app-module-catalog-v0',
      packages: [
        {
          id: 'openscience',
          installation: {
            source: 'downloadable',
            runtimeDependencies: [
              {
                id: 'bun',
                name: 'Bun',
                version: '>=2.0.0',
                required: true,
              },
            ],
          },
        },
      ],
    }, {
      resourcesDirs: [path.join('/tmp', 'proma-missing-runtime-packs')],
      platform: 'darwin',
      arch: 'arm64',
    })

    expect(errors.openscience?.code).toBe('HOST_APP_RUNTIME_PACK_MISSING')
    expect(errors.openscience?.message).toContain('OpenScience')
    expect(errors.openscience?.details).toContain('Bun >=2.0.0')
  })

  test('Given required external resource pack is missing When resolving dependency errors Then module gets a preflight error', () => {
    const errors = resolveHostAppResourceDependencyErrors(DEFAULT_HOST_APP_MANIFESTS, {
      schemaVersion: 'host-app-module-catalog-v0',
      packages: [
        {
          id: 'openscience',
          installation: {
            source: 'downloadable',
            resourceDependencies: [
              {
                id: 'openscience-skills',
                name: 'OpenScience skills',
                version: '>=1.0.0',
                required: true,
                delivery: 'resource-pack',
              },
            ],
          },
        },
      ],
    }, {
      resourcesDirs: [path.join('/tmp', 'proma-missing-resource-packs')],
    })

    expect(errors.openscience?.code).toBe('HOST_APP_RESOURCE_PACK_MISSING')
    expect(errors.openscience?.message).toContain('OpenScience')
    expect(errors.openscience?.details).toContain('OpenScience skills >=1.0.0')
  })

  test('Given bundled resource dependency When resolving dependency errors Then module has no resource error', () => {
    const errors = resolveHostAppResourceDependencyErrors(DEFAULT_HOST_APP_MANIFESTS, {
      schemaVersion: 'host-app-module-catalog-v0',
      packages: [
        {
          id: 'openscience',
          installation: {
            source: 'downloadable',
            resourceDependencies: [
              {
                id: 'openscience-skills',
                name: 'OpenScience skills',
                required: true,
                delivery: 'bundled',
              },
            ],
          },
        },
      ],
    }, {
      resourcesDirs: [],
    })

    expect(errors.openscience).toBeUndefined()
  })
})

describe('resolveBundledOpenDesignNode24PathPrefixes', () => {
  test('Given host state dir When resolving resource pack resources dirs Then user state dir is searched before bundled dirs', () => {
    const hostStateDir = path.join('/tmp', 'proma-host-resources-dir')

    expect(resolveSimulatorHostAppResourcePackResourcesDirs(hostStateDir)[0]).toBe(
      path.join(hostStateDir, 'resources'),
    )
  })

  test('Given bundled Node 24 runtimes When resolving prefixes Then returns valid runtime bin dirs', () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'proma-host-config-runtime-'))
    try {
      const resourcesDir = path.join(tempRoot, 'resources')
      const platformBinDir = path.join(resourcesDir, 'runtimes', 'node24', 'darwin-arm64', 'bin')
      const sharedBinDir = path.join(resourcesDir, 'runtimes', 'node24', 'bin')
      mkdirSync(platformBinDir, { recursive: true })
      mkdirSync(sharedBinDir, { recursive: true })
      writeExecutable(path.join(platformBinDir, 'node'), 'v24.11.1')
      writeExecutable(path.join(sharedBinDir, 'node'), 'v24.12.0')

      expect(resolveBundledOpenDesignNode24PathPrefixes({
        resourcesDirs: [resourcesDir],
        platform: 'darwin',
        arch: 'arm64',
      })).toEqual([platformBinDir, sharedBinDir])
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  test('Given bundled non-Node24 runtime When resolving prefixes Then ignores it', () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'proma-host-config-runtime-'))
    try {
      const resourcesDir = path.join(tempRoot, 'resources')
      const binDir = path.join(resourcesDir, 'runtimes', 'node24', 'bin')
      mkdirSync(binDir, { recursive: true })
      writeExecutable(path.join(binDir, 'node'), 'v22.21.1')

      expect(resolveBundledOpenDesignNode24PathPrefixes({ resourcesDirs: [resourcesDir] })).toEqual([])
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })
})

describe('createSimulatorHostAppCatalogRefreshOptions', () => {
  test('Given no catalog URL override When creating refresh options Then uses the production catalog', () => {
    const hostStateDir = path.join('/tmp', 'proma-host-state')
    process.env.PROMA_HOST_STATE_DIR = hostStateDir

    expect(createSimulatorHostAppCatalogRefreshOptions()).toEqual({
      catalogUrl: DEFAULT_HOST_APP_CATALOG_URL,
      cachePath: path.join(hostStateDir, 'catalog', 'host-app-catalog.json'),
      signatureUrl: `${DEFAULT_HOST_APP_CATALOG_URL}.sig`,
      signatureCachePath: path.join(hostStateDir, 'catalog', 'host-app-catalog.json.sig'),
      publicKeyPath: undefined,
      publicKeyPem: HOST_APP_RELEASE_PUBLIC_KEY_PEM,
      expectedSha256: undefined,
      timeoutMs: undefined,
    })
  })

  test('Given catalog URL When cache path is not configured Then uses host state catalog cache path', () => {
    const hostStateDir = path.join('/tmp', 'proma-host-state')
    const catalogUrl = 'https://example.com/host-app-catalog.json'
    process.env.PROMA_HOST_APP_CATALOG_URL = catalogUrl
    process.env.PROMA_HOST_STATE_DIR = hostStateDir

    expect(createSimulatorHostAppCatalogRefreshOptions()).toEqual({
      catalogUrl,
      cachePath: path.join(hostStateDir, 'catalog', 'host-app-catalog.json'),
      signatureUrl: `${catalogUrl}.sig`,
      signatureCachePath: path.join(hostStateDir, 'catalog', 'host-app-catalog.json.sig'),
      publicKeyPath: undefined,
      publicKeyPem: HOST_APP_RELEASE_PUBLIC_KEY_PEM,
      expectedSha256: undefined,
      timeoutMs: undefined,
    })
  })

  test('Given catalog refresh env overrides When creating refresh options Then applies them', () => {
    const catalogUrl = 'https://example.com/host-app-catalog.json'
    const signatureUrl = 'https://example.com/host-app-catalog.json.sig'
    const cachePath = path.join('/tmp', 'custom-host-app-catalog.json')
    const signatureCachePath = path.join('/tmp', 'custom-host-app-catalog.json.sig')
    const publicKeyPath = path.join('/tmp', 'catalog-public-key.pem')
    process.env.PROMA_HOST_APP_CATALOG_URL = catalogUrl
    process.env.PROMA_HOST_STATE_DIR = path.join('/tmp', 'ignored-host-state')
    process.env.PROMA_HOST_APP_CATALOG_CACHE_PATH = cachePath
    process.env.PROMA_HOST_APP_CATALOG_SIGNATURE_URL = signatureUrl
    process.env.PROMA_HOST_APP_CATALOG_SIGNATURE_CACHE_PATH = signatureCachePath
    process.env.PROMA_HOST_APP_CATALOG_PUBLIC_KEY_PATH = publicKeyPath
    process.env.PROMA_HOST_APP_CATALOG_SHA256 = 'sha256:abc123'
    process.env.PROMA_HOST_APP_CATALOG_TIMEOUT_MS = '2500'

    expect(createSimulatorHostAppCatalogRefreshOptions()).toEqual({
      catalogUrl,
      cachePath,
      signatureUrl,
      signatureCachePath,
      publicKeyPath,
      expectedSha256: 'sha256:abc123',
      timeoutMs: 2500,
    })
  })
})

function writeExecutable(filePath: string, version: string): void {
  writeFileSync(filePath, `#!/bin/sh\necho ${version}\n`, 'utf-8')
  chmodSync(filePath, 0o755)
}
