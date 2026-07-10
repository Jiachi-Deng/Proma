import { afterEach, describe, expect, test } from 'bun:test'
import {
  createHash,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto'
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  createCodexRuntimeSignatureMessage,
  parseRuntimeArtifactCatalogJson,
  type RuntimeArtifactCatalog,
} from '../src/main/lib/agent-runtimes/codex/artifacts'
import { signCodexRuntimeArtifact } from './sign-codex-runtime'

const tempDirs: string[] = []

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) rmSync(tempDir, { recursive: true, force: true })
})

describe('Codex runtime release signer', () => {
  test('signs the shared canonical message after verifying the exact archive', async () => {
    const fixture = createFixture()

    const result = await signCodexRuntimeArtifact(fixture)

    expect(result).toMatchObject({
      schemaVersion: 'codex-runtime-signing-result-v1',
      keyId: 'proma-runtime:test',
      archiveSha256: fixture.archiveSha256,
      archiveSizeBytes: fixture.archive.length,
    })
    const envelope = JSON.parse(readFileSync(fixture.outputPath, 'utf-8')) as {
      schemaVersion: string
      algorithm: string
      keyId: string
      signature: string
    }
    expect(envelope).toEqual({
      schemaVersion: 'codex-runtime-artifact-signature-v1',
      algorithm: 'ed25519',
      keyId: 'proma-runtime:test',
      signature: envelope.signature,
    })
    const artifact = parseRuntimeArtifactCatalogJson(
      readFileSync(fixture.catalogPath, 'utf-8'),
    ).artifacts[0]!
    const message = createCodexRuntimeSignatureMessage(artifact)
    expect(verify(
      null,
      message,
      fixture.publicKey,
      Buffer.from(envelope.signature, 'base64'),
    )).toBe(true)
    expect(result.messageSha256).toBe(createHash('sha256').update(message).digest('hex'))
    expect(statSync(fixture.outputPath).mode & 0o777).toBe(0o600)
  })

  test('rejects archive bytes or size that differ from the signed catalog', async () => {
    const fixture = createFixture()
    writeFileSync(fixture.archivePath, Buffer.from('tampered runtime'))

    await expect(signCodexRuntimeArtifact(fixture)).rejects.toThrow(/size|SHA-256/)
  })

  test('rejects a non-Ed25519 key and an exposed private-key file', async () => {
    const exposed = createFixture()
    chmodSync(exposed.privateKeyPath, 0o644)
    await expect(signCodexRuntimeArtifact(exposed)).rejects.toThrow('permissions')

    const wrongKey = createFixture()
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    })
    writeFileSync(wrongKey.privateKeyPath, rsa, { mode: 0o600 })
    await expect(signCodexRuntimeArtifact(wrongKey)).rejects.toThrow('Ed25519')
  })

  test('uses deterministic canonical bytes even though Ed25519 signatures are produced separately', () => {
    const fixture = createFixture()
    const catalog = parseRuntimeArtifactCatalogJson(readFileSync(fixture.catalogPath, 'utf-8'))
    const message = createCodexRuntimeSignatureMessage(catalog.artifacts[0]!)
    const first = sign(null, message, fixture.privateKey)
    const second = sign(null, message, fixture.privateKey)

    expect(first).toEqual(second)
  })
})

function createFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'proma-codex-sign-'))
  tempDirs.push(root)
  const archive = Buffer.from('codex runtime archive fixture')
  const archivePath = path.join(root, 'codex.zip')
  writeFileSync(archivePath, archive)
  const archiveSha256 = createHash('sha256').update(archive).digest('hex')
  const outputPath = path.join(root, 'codex.zip.sig')
  const catalogPath = path.join(root, 'catalog.json')
  const catalog: RuntimeArtifactCatalog = {
    schemaVersion: 'runtime-artifact-catalog-v1',
    artifacts: [{
      runtimeId: 'codex',
      runtimeVersion: '0.139.0',
      protocolVersion: '0.139.0-stable',
      adapterVersion: '1',
      platform: 'darwin-arm64',
      archiveUrl: pathToFileURL(archivePath).toString(),
      archiveType: 'zip',
      sha256: archiveSha256,
      sizeBytes: archive.byteLength,
      entrypoint: 'bin/codex',
      detachedSignature: {
        algorithm: 'ed25519',
        keyId: 'proma-runtime:test',
        url: pathToFileURL(outputPath).toString(),
      },
      provenance: {
        path: 'PROVENANCE.json',
        sourceRepository: 'https://github.com/openai/codex',
        sourceRevision: 'rust-v0.139.0',
      },
      license: { path: 'LICENSE', spdxId: 'Apache-2.0' },
    }],
  }
  writeFileSync(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`)

  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const privateKeyPath = path.join(root, 'release-key.pem')
  writeFileSync(privateKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), {
    mode: 0o600,
  })
  chmodSync(privateKeyPath, 0o600)
  return {
    catalogPath,
    archivePath,
    privateKeyPath,
    outputPath,
    archive,
    archiveSha256,
    privateKey,
    publicKey,
  }
}
