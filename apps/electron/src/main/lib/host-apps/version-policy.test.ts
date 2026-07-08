import { describe, expect, test } from 'bun:test'
import { isHostAppCatalogVersionNewer } from './version-policy'

describe('host app version policy', () => {
  test('Given a catalog semver newer than the installed version When checking update policy Then it returns true', () => {
    expect(isHostAppCatalogVersionNewer('1.2.4', '1.2.3')).toBe(true)
    expect(isHostAppCatalogVersionNewer('1.3.0', '1.2.9')).toBe(true)
    expect(isHostAppCatalogVersionNewer('2.0.0', '1.99.99')).toBe(true)
  })

  test('Given v-prefixed versions When checking update policy Then it compares numeric segments', () => {
    expect(isHostAppCatalogVersionNewer('v1.2.4', 'v1.2.3')).toBe(true)
    expect(isHostAppCatalogVersionNewer('v1.2.4', '1.2.3')).toBe(true)
    expect(isHostAppCatalogVersionNewer('1.2.4', 'v1.2.3')).toBe(true)
  })

  test('Given missing patch versions When checking update policy Then it treats patch as zero', () => {
    expect(isHostAppCatalogVersionNewer('1.3', '1.2.9')).toBe(true)
    expect(isHostAppCatalogVersionNewer('1.2.1', '1.2')).toBe(true)
    expect(isHostAppCatalogVersionNewer('1.2', '1.2.0')).toBe(false)
  })

  test('Given equal or older catalog versions When checking update policy Then it returns false', () => {
    expect(isHostAppCatalogVersionNewer('1.2.3', '1.2.3')).toBe(false)
    expect(isHostAppCatalogVersionNewer('1.2.3', '1.2.4')).toBe(false)
    expect(isHostAppCatalogVersionNewer('1.2.9', '1.3.0')).toBe(false)
    expect(isHostAppCatalogVersionNewer('1.99.99', '2.0.0')).toBe(false)
  })

  test('Given either version is missing When checking update policy Then it returns false', () => {
    expect(isHostAppCatalogVersionNewer(undefined, '1.2.3')).toBe(false)
    expect(isHostAppCatalogVersionNewer('1.2.3', undefined)).toBe(false)
    expect(isHostAppCatalogVersionNewer(undefined, undefined)).toBe(false)
    expect(isHostAppCatalogVersionNewer('', '1.2.3')).toBe(false)
    expect(isHostAppCatalogVersionNewer('1.2.3', '')).toBe(false)
  })

  test('Given either version is not parseable When checking update policy Then it returns false', () => {
    expect(isHostAppCatalogVersionNewer('1', '0.9.0')).toBe(false)
    expect(isHostAppCatalogVersionNewer('1.2.3.4', '1.2.3')).toBe(false)
    expect(isHostAppCatalogVersionNewer('1.2.x', '1.2.0')).toBe(false)
    expect(isHostAppCatalogVersionNewer('latest', '1.2.0')).toBe(false)
    expect(isHostAppCatalogVersionNewer('1.2.3', 'latest')).toBe(false)
    expect(isHostAppCatalogVersionNewer('9007199254740992.0.0', '1.0.0')).toBe(false)
  })

  test('Given a prerelease or channel version When checking update policy Then it returns false', () => {
    expect(isHostAppCatalogVersionNewer('1.2.4-beta', '1.2.3')).toBe(false)
    expect(isHostAppCatalogVersionNewer('1.2.4', '1.2.3-beta')).toBe(false)
    expect(isHostAppCatalogVersionNewer('v1.2.4-beta', 'v1.2.3')).toBe(false)
    expect(isHostAppCatalogVersionNewer('1.2.4+build.1', '1.2.3')).toBe(false)
  })

  test('Given explicit release channels When checking update policy Then it only updates within the same channel', () => {
    expect(isHostAppCatalogVersionNewer('1.2.4', '1.2.3', {
      catalogChannel: 'stable',
      installedChannel: 'stable',
    })).toBe(true)
    expect(isHostAppCatalogVersionNewer('1.2.4', '1.2.3', {
      catalogChannel: 'beta',
      installedChannel: 'stable',
    })).toBe(false)
    expect(isHostAppCatalogVersionNewer('1.2.4', '1.2.3', {
      catalogChannel: 'stable',
    })).toBe(true)
    expect(isHostAppCatalogVersionNewer('1.2.4', '1.2.3', {
      installedChannel: 'canary',
    })).toBe(true)
  })
})
