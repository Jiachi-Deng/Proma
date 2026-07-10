import { describe, expect, test } from 'bun:test'
import { pathToFileURL } from 'node:url'
import {
  CODEX_RUNTIME_ARTIFACT_COMPATIBILITY,
  parseRuntimeArtifactCatalog,
  parseRuntimeArtifactCatalogEntry,
  parseRuntimeArtifactCatalogJson,
  type RuntimeArtifactCatalog,
  type RuntimeArtifactCatalogEntry,
} from './catalog'

describe('Codex runtime artifact catalog', () => {
  test('Given the closed compatible tuple When parsed Then returns the normalized catalog entry', () => {
    const value = createCatalog()

    const parsed = parseRuntimeArtifactCatalogJson(JSON.stringify(value))

    expect(parsed).toEqual(value)
    expect(parsed.artifacts[0]).toMatchObject({
      runtimeId: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeId,
      runtimeVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeVersion,
      protocolVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.protocolVersion,
      adapterVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.adapterVersion,
      platform: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.platform,
      archiveType: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.archiveType,
      entrypoint: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.entrypoint,
    })
  })

  test('Given local fixture URLs When parsed Then accepts file archive and signature sources', () => {
    const entry = createEntry({
      archiveUrl: pathToFileURL('/tmp/codex-runtime.zip').toString(),
      fallbackUrl: pathToFileURL('/tmp/codex-runtime-fallback.zip').toString(),
      detachedSignature: {
        algorithm: 'ed25519',
        keyId: 'codex-release:test',
        url: pathToFileURL('/tmp/codex-runtime.zip.sig').toString(),
      },
    })

    expect(parseRuntimeArtifactCatalogEntry(entry)).toEqual(entry)
  })

  test('Given any incompatible tuple member When parsed Then rejects it', () => {
    const incompatibleEntries: unknown[] = [
      createEntry({ runtimeId: 'claude' as 'codex' }),
      createEntry({ runtimeVersion: '0.140.0' as '0.139.0' }),
      createEntry({ protocolVersion: '0.140.0-stable' as '0.139.0-stable' }),
      createEntry({ adapterVersion: '2' as '1' }),
      createEntry({ platform: 'darwin-x64' as 'darwin-arm64' }),
      createEntry({ archiveType: 'tar.gz' as 'zip' }),
      createEntry({ entrypoint: 'codex' as 'bin/codex' }),
    ]

    for (const entry of incompatibleEntries) {
      expect(() => parseRuntimeArtifactCatalogEntry(entry)).toThrow()
    }
  })

  test('Given unknown fields at any schema level When parsed Then rejects them', () => {
    const topLevel = { ...createCatalog(), generatedAt: new Date().toISOString() }
    const entryLevel = { ...createEntry(), channel: 'stable' }
    const signatureLevel = createEntry({
      detachedSignature: {
        ...createEntry().detachedSignature,
        required: true,
      } as RuntimeArtifactCatalogEntry['detachedSignature'],
    })

    expect(() => parseRuntimeArtifactCatalog(topLevel)).toThrow('unknown field')
    expect(() => parseRuntimeArtifactCatalogEntry(entryLevel)).toThrow('unknown field')
    expect(() => parseRuntimeArtifactCatalogEntry(signatureLevel)).toThrow('unknown field')
  })

  test('Given unsupported or unsafe URLs When parsed Then rejects them', () => {
    const invalidEntries = [
      createEntry({ archiveUrl: 'ftp://example.test/codex.zip' }),
      createEntry({ archiveUrl: 'https://user:secret@example.test/codex.zip' }),
      createEntry({ archiveUrl: 'file:///tmp/codex.zip?token=secret' }),
      createEntry({ fallbackUrl: 'data:application/zip;base64,AAAA' }),
      createEntry({
        provenance: {
          ...createEntry().provenance,
          sourceRepository: 'file:///tmp/codex',
        },
      }),
    ]

    for (const entry of invalidEntries) {
      expect(() => parseRuntimeArtifactCatalogEntry(entry)).toThrow()
    }
  })

  test('Given malformed integrity metadata When parsed Then rejects it', () => {
    expect(() => parseRuntimeArtifactCatalogEntry(createEntry({ sha256: 'ABC' }))).toThrow('SHA-256')
    expect(() => parseRuntimeArtifactCatalogEntry(createEntry({ sizeBytes: 0 }))).toThrow('positive safe integer')
    expect(() => parseRuntimeArtifactCatalogEntry(createEntry({ sizeBytes: 1.5 }))).toThrow('positive safe integer')
  })

  test('Given zero or duplicate closed artifacts When parsed Then rejects the catalog', () => {
    expect(() => parseRuntimeArtifactCatalog({
      schemaVersion: 'runtime-artifact-catalog-v1',
      artifacts: [],
    })).toThrow('exactly one')
    expect(() => parseRuntimeArtifactCatalog({
      schemaVersion: 'runtime-artifact-catalog-v1',
      artifacts: [createEntry(), createEntry()],
    })).toThrow('exactly one')
  })
})

function createCatalog(): RuntimeArtifactCatalog {
  return {
    schemaVersion: 'runtime-artifact-catalog-v1',
    artifacts: [createEntry()],
  }
}

function createEntry(
  overrides: Partial<RuntimeArtifactCatalogEntry> = {},
): RuntimeArtifactCatalogEntry {
  return {
    runtimeId: 'codex',
    runtimeVersion: '0.139.0',
    protocolVersion: '0.139.0-stable',
    adapterVersion: '1',
    platform: 'darwin-arm64',
    archiveUrl: 'https://example.test/codex-runtime.zip',
    archiveType: 'zip',
    sha256: 'a'.repeat(64),
    sizeBytes: 1024,
    entrypoint: 'bin/codex',
    detachedSignature: {
      algorithm: 'ed25519',
      keyId: 'codex-release:test',
      url: 'https://example.test/codex-runtime.zip.sig',
    },
    provenance: {
      path: 'PROVENANCE.json',
      sourceRepository: 'https://github.com/openai/codex',
      sourceRevision: '0123456789abcdef0123456789abcdef01234567',
    },
    license: {
      path: 'LICENSE',
      spdxId: 'Apache-2.0',
    },
    ...overrides,
  }
}
