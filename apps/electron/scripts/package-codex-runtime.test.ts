import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import AdmZip from 'adm-zip'

const scriptPath = path.join(import.meta.dir, 'package-codex-runtime.ts')
const tempDirs: string[] = []

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) rmSync(tempDir, { recursive: true, force: true })
})

describe('Codex runtime packager', () => {
  test('packages the complete official vendor layout with deterministic metadata and archive bytes', async () => {
    const fixture = createFixture()
    const first = await runPack(fixture, path.join(fixture.root, 'out-one'))
    const second = await runPack(fixture, path.join(fixture.root, 'out-two'))

    expect(first.exitCode).toBe(0)
    expect(second.exitCode).toBe(0)
    const firstResult = JSON.parse(first.stdout) as PackResult
    const secondResult = JSON.parse(second.stdout) as PackResult
    expect(firstResult).toMatchObject({
      schemaVersion: 'simulator-codex-runtime-pack-result-v1',
      version: '0.139.0',
      protocolVersion: '0.139.0-stable',
      adapterVersion: '1',
      platform: 'darwin',
      arch: 'arm64',
      entrypoint: 'bin/codex',
      payloadFileCount: 5,
    })
    expect(firstResult.archiveSha256).toBe(secondResult.archiveSha256)
    expect(firstResult.entrypointSha256).toBe(secondResult.entrypointSha256)

    const zip = new AdmZip(firstResult.archivePath)
    expect(zip.getEntries().map((entry) => entry.entryName)).toEqual([
      'LICENSE',
      'PROVENANCE.json',
      'RUNTIME_MANIFEST.json',
      'bin/codex',
      'codex-package.json',
      'codex-path/rg',
      'codex-resources/zsh/bin/zsh',
    ])
    const manifest = JSON.parse(zip.readAsText('RUNTIME_MANIFEST.json')) as {
      schemaVersion: string
      runtime: Record<string, string>
      license: Record<string, string>
      payloadFiles: Array<Record<string, unknown>>
    }
    expect(manifest).toMatchObject({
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
      license: { spdx: 'Apache-2.0', path: 'LICENSE' },
    })
    expect(manifest.payloadFiles).toHaveLength(5)
    const provenance = JSON.parse(zip.readAsText('PROVENANCE.json')) as {
      upstream: Record<string, string>
    }
    expect(provenance.upstream).toMatchObject({
      owner: 'openai',
      project: 'codex',
      package: '@openai/codex',
      version: '0.139.0',
      sourceArtifactSha256: fixture.sourceArtifactSha256,
    })

    const extracted = path.join(fixture.root, 'extracted')
    zip.extractAllTo(extracted, true, true)
    expect(statSync(path.join(extracted, 'bin/codex')).mode & 0o111).not.toBe(0)
  })

  test('rejects a source artifact whose digest does not match provenance', async () => {
    const fixture = createFixture()
    const result = await runPack(fixture, path.join(fixture.root, 'out'), '0'.repeat(64))

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('source artifact sha256 mismatch')
  })

  test('rejects a Codex binary from a different release', async () => {
    const fixture = createFixture('codex-cli 0.140.0')
    const result = await runPack(fixture, path.join(fixture.root, 'out'))

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('unsupported Codex binary version')
  })

  test('rejects symlinks in the upstream runtime payload', async () => {
    const fixture = createFixture()
    symlinkSync(path.join(fixture.vendorRoot, 'bin/codex'), path.join(fixture.vendorRoot, 'codex-link'))
    const result = await runPack(fixture, path.join(fixture.root, 'out'))

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('must not contain symlinks')
  })
})

interface Fixture {
  root: string
  vendorRoot: string
  licensePath: string
  sourceArtifact: string
  sourceArtifactSha256: string
}

interface PackResult {
  schemaVersion: string
  version: string
  protocolVersion: string
  adapterVersion: string
  platform: string
  arch: string
  archivePath: string
  archiveSha256: string
  entrypoint: string
  entrypointSha256: string
  payloadFileCount: number
}

function createFixture(versionOutput = 'codex-cli 0.139.0'): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), 'proma-codex-pack-'))
  tempDirs.push(root)
  const vendorRoot = path.join(root, 'vendor', 'aarch64-apple-darwin')
  writeExecutable(path.join(vendorRoot, 'bin/codex'), `#!/bin/sh\necho '${versionOutput}'\n`)
  writeExecutable(path.join(vendorRoot, 'codex-path/rg'), '#!/bin/sh\nexit 0\n')
  writeExecutable(path.join(vendorRoot, 'codex-resources/zsh/bin/zsh'), '#!/bin/sh\nexit 0\n')
  writeText(path.join(vendorRoot, 'codex-package.json'), JSON.stringify({
    layoutVersion: 1,
    version: '0.139.0',
    target: 'aarch64-apple-darwin',
    variant: 'codex',
    entrypoint: 'bin/codex',
    resourcesDir: 'codex-resources',
    pathDir: 'codex-path',
  }))
  const licensePath = path.join(root, 'LICENSE')
  writeText(licensePath, 'Apache License 2.0 fixture\n')
  const sourceArtifact = path.join(root, 'codex-0.139.0-darwin-arm64.tgz')
  writeText(sourceArtifact, 'official package fixture\n')
  return {
    root,
    vendorRoot,
    licensePath,
    sourceArtifact,
    sourceArtifactSha256: sha256File(sourceArtifact),
  }
}

async function runPack(fixture: Fixture, outDir: string, expectedSha = fixture.sourceArtifactSha256) {
  const proc = Bun.spawn([
    process.execPath,
    scriptPath,
    '--vendor-root', fixture.vendorRoot,
    '--license', fixture.licensePath,
    '--source-artifact', fixture.sourceArtifact,
    '--source-artifact-sha256', expectedSha,
    '--source-url', 'https://registry.npmjs.org/@openai/codex/-/codex-0.139.0-darwin-arm64.tgz',
    '--out-dir', outDir,
  ], {
    cwd: path.resolve(import.meta.dir, '..'),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf-8')
}

function writeExecutable(filePath: string, content: string): void {
  writeText(filePath, content)
  chmodSync(filePath, 0o755)
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}
