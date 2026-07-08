import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import path from 'node:path'
import { createSimulatorHostAppCatalogRefreshOptions } from './host-apps-config'

const catalogEnvKeys = [
  'PROMA_HOST_APP_CATALOG_URL',
  'PROMA_HOST_STATE_DIR',
  'PROMA_HOST_APP_CATALOG_CACHE_PATH',
  'PROMA_HOST_APP_CATALOG_SIGNATURE_URL',
  'PROMA_HOST_APP_CATALOG_SIGNATURE_CACHE_PATH',
  'PROMA_HOST_APP_CATALOG_PUBLIC_KEY_PATH',
  'PROMA_HOST_APP_CATALOG_SHA256',
  'PROMA_HOST_APP_CATALOG_TIMEOUT_MS',
] as const

type CatalogEnvKey = typeof catalogEnvKeys[number]

const originalEnv = catalogEnvKeys.reduce<Record<CatalogEnvKey, string | undefined>>((values, key) => {
  values[key] = process.env[key]
  return values
}, {} as Record<CatalogEnvKey, string | undefined>)

beforeEach(() => {
  for (const key of catalogEnvKeys) delete process.env[key]
})

afterEach(() => {
  for (const key of catalogEnvKeys) {
    const value = originalEnv[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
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
