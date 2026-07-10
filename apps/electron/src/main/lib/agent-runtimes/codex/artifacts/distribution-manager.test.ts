import { describe, expect, test } from 'bun:test'
import path from 'node:path'
import { tmpdir } from 'node:os'
import type {
  CodexRuntimeInstallationRecord,
  CodexRuntimeInstallState,
  InstallCodexRuntimeArtifactOptions,
} from './installer'
import type { CodexRuntimeReleaseCatalogResult } from './release-catalog'
import type { RuntimeArtifactCatalog } from './catalog'
import {
  CODEX_RUNTIME_ARTIFACT_COMPATIBILITY,
} from './catalog'
import {
  CODEX_RUNTIME_TRUSTED_PUBLIC_KEYS,
  CODEX_RUNTIME_RELEASE_KEY_ID,
} from './release-trust'
import { CodexRuntimeDistributionManager } from './distribution-manager'

describe('CodexRuntimeDistributionManager', () => {
  test('installs a changed trusted catalog artifact and forwards progress', async () => {
    const fixture = createFixture()
    const stages: string[] = []
    fixture.state.active = createRecord({ archiveSha256: 'b'.repeat(64) })

    const result = await fixture.manager.install({
      forceCatalogRefresh: true,
      onProgress: (progress) => stages.push(progress.stage),
    })

    expect(result.status).toBe('installed')
    expect(result.catalog).toEqual({ source: 'remote', stale: false })
    expect(fixture.refreshCalls).toEqual([true])
    expect(fixture.installCalls).toHaveLength(1)
    expect(fixture.installCalls[0]?.trustedPublicKeys).toBe(CODEX_RUNTIME_TRUSTED_PUBLIC_KEYS)
    fixture.installCalls[0]?.onProgress?.({ runtimeId: 'codex', stage: 'complete' })
    expect(stages).toEqual(['complete'])
  })

  test('skips reinstall only after the current entrypoint is re-verified', async () => {
    const fixture = createFixture()
    fixture.state.active = createRecord()

    const result = await fixture.manager.install()

    expect(result.status).toBe('already-current')
    expect(fixture.verifyCalls).toBe(1)
    expect(fixture.installCalls).toHaveLength(0)
  })

  test('propagates stale catalog provenance without weakening installer trust', async () => {
    const fixture = createFixture({ catalogSource: 'cache', catalogStale: true })

    const result = await fixture.manager.install()

    expect(result.status).toBe('installed')
    expect(result.catalog).toEqual({ source: 'cache', stale: true })
    expect(fixture.installCalls[0]?.trustedPublicKeys).toBe(CODEX_RUNTIME_TRUSTED_PUBLIC_KEYS)
  })

  test('reports rollback state and delegates rollback to the managed root', async () => {
    const fixture = createFixture()
    fixture.state.active = createRecord()
    fixture.state.lastKnownGood = createRecord({ installPath: '/rollback' })

    expect(fixture.manager.status()).toMatchObject({
      active: fixture.state.active,
      lastKnownGood: fixture.state.lastKnownGood,
      rollbackAvailable: true,
    })
    await fixture.manager.rollback()
    expect(fixture.rollbackRoots).toEqual([fixture.manager.runtimeRoot])
  })
})

function createFixture(options: {
  catalogSource?: CodexRuntimeReleaseCatalogResult['source']
  catalogStale?: boolean
} = {}) {
  const state: CodexRuntimeInstallState = {
    schemaVersion: 'codex-runtime-install-state-v1',
    active: null,
    lastKnownGood: null,
  }
  const installCalls: InstallCodexRuntimeArtifactOptions[] = []
  const refreshCalls: boolean[] = []
  const rollbackRoots: string[] = []
  let verifyCalls = 0
  const catalog = createCatalog()
  const manager = new CodexRuntimeDistributionManager({
    catalogUrl: 'https://example.test/catalog.json',
    cachePath: path.join(tmpdir(), 'proma-codex-manager-test-catalog.json'),
    runtimeRoot: path.join(tmpdir(), 'proma-codex-manager-test-runtime'),
    dependencies: {
      async refreshCatalog(input) {
        refreshCalls.push(input.force ?? false)
        return {
          catalog,
          source: options.catalogSource ?? 'remote',
          stale: options.catalogStale ?? false,
        }
      },
      async installArtifact(input) {
        installCalls.push(input)
        const active = createRecord()
        return { active, lastKnownGood: state.active }
      },
      async rollbackArtifact(input) {
        rollbackRoots.push(input.rootDir!)
        return {
          active: state.lastKnownGood!,
          lastKnownGood: state.active!,
        }
      },
      readState() {
        return { ...state }
      },
      async resolveVerifiedActive() {
        verifyCalls += 1
        return state.active!
      },
    },
  })

  return {
    manager,
    state,
    installCalls,
    refreshCalls,
    rollbackRoots,
    get verifyCalls() { return verifyCalls },
  }
}

function createCatalog(): RuntimeArtifactCatalog {
  return {
    schemaVersion: 'runtime-artifact-catalog-v1',
    artifacts: [{
      runtimeId: 'codex',
      runtimeVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeVersion,
      protocolVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.protocolVersion,
      adapterVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.adapterVersion,
      platform: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.platform,
      archiveUrl: 'https://example.test/codex.zip',
      archiveType: 'zip',
      sha256: 'a'.repeat(64),
      sizeBytes: 1024,
      entrypoint: 'bin/codex',
      detachedSignature: {
        algorithm: 'ed25519',
        keyId: CODEX_RUNTIME_RELEASE_KEY_ID,
        url: 'https://example.test/codex.zip.sig',
      },
      provenance: {
        path: 'PROVENANCE.json',
        sourceRepository: 'https://github.com/openai/codex',
        sourceRevision: 'rust-v0.139.0',
      },
      license: { path: 'LICENSE', spdxId: 'Apache-2.0' },
    }],
  }
}

function createRecord(
  overrides: Partial<CodexRuntimeInstallationRecord> = {},
): CodexRuntimeInstallationRecord {
  return {
    runtimeId: 'codex',
    runtimeVersion: '0.139.0',
    protocolVersion: '0.139.0-stable',
    adapterVersion: '1',
    platform: 'darwin-arm64',
    archiveSha256: 'a'.repeat(64),
    archiveSizeBytes: 1024,
    sourceUrl: 'https://example.test/codex.zip',
    entrypointSha256: 'c'.repeat(64),
    installPath: '/active',
    entrypointPath: '/active/bin/codex',
    activatedAt: '2026-07-09T00:00:00.000Z',
    detachedSignature: {
      algorithm: 'ed25519',
      keyId: CODEX_RUNTIME_RELEASE_KEY_ID,
      url: 'https://example.test/codex.zip.sig',
    },
    provenance: {
      sourceRepository: 'https://github.com/openai/codex',
      sourceRevision: 'rust-v0.139.0',
    },
    license: { spdxId: 'Apache-2.0' },
    ...overrides,
  }
}
