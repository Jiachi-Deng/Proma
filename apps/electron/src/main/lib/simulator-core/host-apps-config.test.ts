import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  createSimulatorHostAppCatalogRefreshOptions,
  createSimulatorHostAppRuntimeOptions,
} from './host-apps-config'

const hostAppConfigEnvKeys = [
  'PROMA_HOST_APP_CATALOG_URL',
  'PROMA_HOST_STATE_DIR',
  'PROMA_HOST_APP_CATALOG_CACHE_PATH',
  'PROMA_HOST_APP_CATALOG_SIGNATURE_URL',
  'PROMA_HOST_APP_CATALOG_SIGNATURE_CACHE_PATH',
  'PROMA_HOST_APP_CATALOG_PUBLIC_KEY_PATH',
  'PROMA_HOST_APP_CATALOG_SHA256',
  'PROMA_HOST_APP_CATALOG_TIMEOUT_MS',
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
})

describe('createSimulatorHostAppCatalogRefreshOptions', () => {
  test('Given no catalog URL When creating refresh options Then returns null', () => {
    process.env.PROMA_HOST_STATE_DIR = path.join('/tmp', 'proma-host-state')

    expect(createSimulatorHostAppCatalogRefreshOptions()).toBeNull()
  })

  test('Given catalog URL When cache path is not configured Then uses host state catalog cache path', () => {
    const hostStateDir = path.join('/tmp', 'proma-host-state')
    const catalogUrl = 'https://example.com/host-app-catalog.json'
    process.env.PROMA_HOST_APP_CATALOG_URL = catalogUrl
    process.env.PROMA_HOST_STATE_DIR = hostStateDir

    expect(createSimulatorHostAppCatalogRefreshOptions()).toEqual({
      catalogUrl,
      cachePath: path.join(hostStateDir, 'catalog', 'host-app-catalog.json'),
      signatureUrl: undefined,
      signatureCachePath: path.join(hostStateDir, 'catalog', 'host-app-catalog.json.sig'),
      publicKeyPath: undefined,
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
