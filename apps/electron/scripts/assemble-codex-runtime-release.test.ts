import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import AdmZip from 'adm-zip'
import { parseRuntimeArtifactCatalogJson } from '../src/main/lib/agent-runtimes/codex/artifacts'
import { assembleCodexRuntimeRelease } from './assemble-codex-runtime-release'

const tempDirs: string[] = []

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) rmSync(tempDir, { recursive: true, force: true })
})

describe('Codex runtime release assembler', () => {
  test('copies the verified pack and writes a strict public release catalog', () => {
    const fixture = createFixture()
    const result = assembleCodexRuntimeRelease(fixture.options)

    expect(result).toMatchObject({
      schemaVersion: 'codex-runtime-release-assembly-v1',
      archiveSha256: fixture.archiveSha256,
      archiveSizeBytes: fixture.archiveBytes.length,
    })
    expect(readFileSync(result.archivePath)).toEqual(fixture.archiveBytes)
    const catalog = parseRuntimeArtifactCatalogJson(readFileSync(result.catalogPath, 'utf-8'))
    expect(catalog.artifacts[0]).toEqual({
      runtimeId: 'codex',
      runtimeVersion: '0.139.0',
      protocolVersion: '0.139.0-stable',
      adapterVersion: '1',
      platform: 'darwin-arm64',
      archiveUrl: 'https://github.com/example/proma/releases/download/codex-runtime-v0.139.0-rc.1/codex-0.139.0-darwin-arm64.zip',
      archiveType: 'zip',
      sha256: fixture.archiveSha256,
      sizeBytes: fixture.archiveBytes.length,
      entrypoint: 'bin/codex',
      detachedSignature: {
        algorithm: 'ed25519',
        keyId: 'proma-codex-runtime-release-2026-07',
        url: 'https://github.com/example/proma/releases/download/codex-runtime-v0.139.0-rc.1/codex-0.139.0-darwin-arm64.zip.sig',
      },
      provenance: {
        path: 'PROVENANCE.json',
        sourceRepository: 'https://github.com/example/proma',
        sourceRevision: 'a'.repeat(40),
      },
      license: { path: 'LICENSE', spdxId: 'Apache-2.0' },
    })
    expect(result.signaturePath).toBe(path.join(fixture.releaseDir, 'codex-0.139.0-darwin-arm64.zip.sig'))
  })

  test('rejects pack metadata that does not match the archive bytes', () => {
    const fixture = createFixture()
    const packResult = JSON.parse(readFileSync(fixture.packResultPath, 'utf-8')) as Record<string, unknown>
    packResult.archiveSha256 = '0'.repeat(64)
    writeJson(fixture.packResultPath, packResult)

    expect(() => assembleCodexRuntimeRelease(fixture.options)).toThrow('SHA-256')
  })

  test('refuses non-empty output directories and non-HTTPS release URLs', () => {
    const occupied = createFixture()
    mkdirSync(occupied.releaseDir, { recursive: true })
    writeFileSync(path.join(occupied.releaseDir, 'existing'), 'do not replace')
    expect(() => assembleCodexRuntimeRelease(occupied.options)).toThrow('must be empty')

    const insecure = createFixture()
    expect(() => assembleCodexRuntimeRelease({
      ...insecure.options,
      baseUrl: 'http://github.example/releases/',
    })).toThrow('HTTPS')
  })
})

function createFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'proma-codex-release-'))
  tempDirs.push(root)
  const archivePath = path.join(root, 'pack', 'runtime.zip')
  mkdirSync(path.dirname(archivePath), { recursive: true })
  const zip = new AdmZip()
  zip.addFile('LICENSE', Buffer.from('Apache License 2.0 fixture\n'))
  zip.addFile('RUNTIME_MANIFEST.json', Buffer.from(JSON.stringify({
    schemaVersion: 'simulator-codex-runtime-pack-v1',
    runtime: {
      kind: 'codex-app-server',
      version: '0.139.0',
      protocolVersion: '0.139.0-stable',
      adapterVersion: '1',
      platform: 'darwin',
      arch: 'arm64',
      target: 'aarch64-apple-darwin',
    },
    entrypoint: 'bin/codex',
  })))
  zip.addFile('PROVENANCE.json', Buffer.from(JSON.stringify({
    schemaVersion: 'simulator-runtime-provenance-v1',
    upstream: { package: '@openai/codex', version: '0.139.0' },
  })))
  zip.addFile('bin/codex', Buffer.from('runtime fixture'))
  zip.writeZip(archivePath)
  const archiveBytes = readFileSync(archivePath)
  const archiveSha256 = createHash('sha256').update(archiveBytes).digest('hex')
  const packResultPath = path.join(root, 'pack-result.json')
  writeJson(packResultPath, {
    schemaVersion: 'simulator-codex-runtime-pack-result-v1',
    version: '0.139.0',
    protocolVersion: '0.139.0-stable',
    adapterVersion: '1',
    platform: 'darwin',
    arch: 'arm64',
    archivePath,
    archiveSha256,
    sizeBytes: archiveBytes.length,
    entrypoint: 'bin/codex',
  })
  const releaseDir = path.join(root, 'release')
  const options = {
    packResultPath,
    outDir: releaseDir,
    baseUrl: 'https://github.com/example/proma/releases/download/codex-runtime-v0.139.0-rc.1/',
    sourceRepository: 'https://github.com/example/proma',
    sourceRevision: 'a'.repeat(40),
  }
  return { archiveBytes, archiveSha256, packResultPath, releaseDir, options }
}

function writeJson(filePath: string, value: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8')
}
