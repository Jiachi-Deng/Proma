import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'
import {
  installRuntimePack,
  readRuntimePackInstalledRecord,
  repairRuntimePackFromLastKnownGood,
} from './runtime-pack-installer'

let tempDir: string | null = null

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('runtime pack installer', () => {
  test('Given a valid runtime archive When installing Then it stages, verifies, and activates the platform runtime', async () => {
    const root = makeTempRoot()
    const archive = createArchive(root, [['bin/bun', '#!/bin/sh\necho 1.3.5\n', 0o100755]])
    const result = await installRuntimePack(createOptions(root, archive))

    expect(result.runtimeRoot).toBe(path.join(root, 'state', 'resources', 'runtimes', 'bun', 'darwin-arm64'))
    expect(readFileSync(path.join(result.runtimeRoot, 'bin', 'bun'), 'utf-8')).toContain('1.3.5')
    expect(readRuntimePackInstalledRecord(path.join(root, 'state'), 'bun', 'darwin-arm64')).toMatchObject({
      id: 'bun', version: '1.3.5', platformArch: 'darwin-arm64', runtimeRoot: result.runtimeRoot,
    })
    expect(existsSync(path.join(root, 'state', 'runtime-pack-staging'))).toBe(true)
  })

  test('Given size or SHA does not match When installing Then it never activates the runtime', async () => {
    const root = makeTempRoot()
    const archive = createArchive(root, [['bin/bun', 'bad', 0o100755]])
    const options = createOptions(root, archive)
    options.artifact.sha256 = '0'.repeat(64)

    await expect(installRuntimePack(options)).rejects.toThrow('SHA-256 mismatch')
    expect(existsSync(path.join(root, 'state', 'resources', 'runtimes', 'bun', 'darwin-arm64'))).toBe(false)
  })

  test('Given a Zip Slip entry When installing Then it rejects the archive', async () => {
    const root = makeTempRoot()
    const archive = createArchive(root, [['../outside', 'escape', 0o100644]])
    await expect(installRuntimePack(createOptions(root, archive))).rejects.toThrow(/escapes install root|absolute/)
    expect(existsSync(path.join(root, 'outside'))).toBe(false)
  })

  test('Given a symlink entry When installing Then it rejects the archive', async () => {
    const root = makeTempRoot()
    const archive = createArchive(root, [['bin/bun', '/tmp/target', 0o120777]])
    await expect(installRuntimePack(createOptions(root, archive))).rejects.toThrow('symlink is not allowed')
  })

  test('Given an existing runtime When replacing and repairing Then it preserves and restores last-known-good', async () => {
    const root = makeTempRoot()
    const oldArchive = createArchive(root, [['bin/bun', 'old', 0o100755]], 'old.zip')
    await installRuntimePack(createOptions(root, oldArchive, '1.3.5'))
    const newArchive = createArchive(root, [['bin/bun', 'new', 0o100755]], 'new.zip')
    await installRuntimePack(createOptions(root, newArchive, '1.3.6'))
    const runtimeRoot = path.join(root, 'state', 'resources', 'runtimes', 'bun', 'darwin-arm64')
    expect(readFileSync(path.join(runtimeRoot, 'bin', 'bun'), 'utf-8')).toBe('new')

    expect(repairRuntimePackFromLastKnownGood(path.join(root, 'state'), 'bun', 'darwin-arm64')).toBe(runtimeRoot)
    expect(readFileSync(path.join(runtimeRoot, 'bin', 'bun'), 'utf-8')).toBe('old')
    expect(readRuntimePackInstalledRecord(path.join(root, 'state'), 'bun', 'darwin-arm64')?.version).toBe('1.3.5')
  })
})

function makeTempRoot(): string {
  tempDir = mkdtempSync(path.join(tmpdir(), 'proma-runtime-installer-'))
  return tempDir
}

function createArchive(root: string, entries: Array<[string, string, number]>, name = 'runtime.zip'): string {
  const archivePath = path.join(root, name)
  const zip = new AdmZip()
  const manifest = JSON.stringify({
    schemaVersion: 'host-app-runtime-pack-v0',
    id: 'bun',
    version: name === 'new.zip' ? '1.3.6' : '1.3.5',
    platformArch: 'darwin-arm64',
    runtimeDirectoryName: 'bun',
  })
  const prefixedEntries: Array<[string, string, number]> = [
    ['runtimes/bun/darwin-arm64/RUNTIME_PACK_MANIFEST.json', manifest, 0o100644],
    ...entries.map(([entryName, content, mode]) => [
      entryName.startsWith('../') || entryName.startsWith('/')
        ? entryName
        : `runtimes/bun/darwin-arm64/${entryName}`,
      content,
      mode,
    ] as [string, string, number]),
  ]
  for (const [entryName, content, mode] of prefixedEntries) {
    const placeholder = `entry-${zip.getEntries().length}`
    zip.addFile(placeholder, Buffer.from(content))
    const entry = zip.getEntry(placeholder)
    if (!entry) throw new Error('failed to create test zip entry')
    entry.entryName = entryName
    entry.header.attr = mode * 65536
  }
  zip.writeZip(archivePath)
  return archivePath
}

function createOptions(root: string, archivePath: string, version = '1.3.5') {
  const bytes = readFileSync(archivePath)
  return {
    hostStateDir: path.join(root, 'state'),
    pack: {
      id: 'bun',
      version,
      resourceDirectoryName: 'bun',
      manifestFileName: 'RUNTIME_PACK_MANIFEST.json',
      artifacts: {},
    },
    artifact: {
      downloadUrl: pathToFileURL(archivePath).toString(),
      archiveType: 'zip' as const,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      sizeBytes: bytes.byteLength,
    },
    platformArch: 'darwin-arm64',
  }
}
