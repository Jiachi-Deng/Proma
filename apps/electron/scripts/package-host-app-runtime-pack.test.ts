import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import AdmZip from 'adm-zip'
import { resolveRuntimePackDependencies } from '../src/main/lib/host-apps/runtime-packs'
import { RUNTIME_VERSION_PROBE_TIMEOUT_MS } from './package-host-app-runtime-pack'

const scriptPath = path.join(import.meta.dir, 'package-host-app-runtime-pack.ts')
const tempDirs: string[] = []

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

describe('Host app runtime pack package builder', () => {
  test('Given runtime version probing When configuring the package builder Then it allows a bounded first-run window', () => {
    expect(RUNTIME_VERSION_PROBE_TIMEOUT_MS).toBe(15_000)
  })

  test('Given Node runtime source root When package CLI runs Then it writes a resolver-compatible runtime pack', async () => {
    const root = makeTempDir('proma-runtime-pack-')
    const sourceRoot = path.join(root, 'node-runtime')
    const outDir = path.join(root, 'out')
    writeExecutable(path.join(sourceRoot, 'node'), '#!/bin/sh\necho v24.11.1\n')
    writeFile(path.join(sourceRoot, 'LICENSE'), 'Node license\n')

    const result = await runPackageCli([
      '--id',
      'node24',
      '--name',
      'Node.js 24',
      '--source-root',
      sourceRoot,
      '--out-dir',
      outDir,
      '--binary',
      'node',
      '--platform-arch',
      'darwin-arm64',
    ])

    expect(result.exitCode).toBe(0)
    const output = JSON.parse(result.stdout) as {
      schemaVersion: string
      id: string
      name: string
      version: string
      platformArch: string
      runtimeRoot: string
      manifestPath: string
      archivePath: string
      sha256: string
      sizeBytes: number
      fileCount: number
      binaryRelativePath: string
      binaryPath: string
      pathPrefix: string
    }
    expect(output).toMatchObject({
      schemaVersion: 'host-app-runtime-pack-result-v0',
      id: 'node24',
      name: 'Node.js 24',
      version: 'v24.11.1',
      platformArch: 'darwin-arm64',
      runtimeRoot: path.join(outDir, 'runtimes', 'node24', 'darwin-arm64'),
      manifestPath: path.join(outDir, 'runtimes', 'node24', 'darwin-arm64', 'RUNTIME_PACK_MANIFEST.json'),
      archivePath: path.join(outDir, 'node24-darwin-arm64.zip'),
      binaryRelativePath: 'node',
      binaryPath: path.join(outDir, 'runtimes', 'node24', 'darwin-arm64', 'node'),
      pathPrefix: path.join(outDir, 'runtimes', 'node24', 'darwin-arm64'),
    })
    expect(output.sha256).toBe(sha256File(output.archivePath))
    expect(output.sizeBytes).toBeGreaterThan(0)
    expect(output.fileCount).toBe(3)
    expect(statSync(output.binaryPath).mode & 0o111).not.toBe(0)

    const manifest = JSON.parse(readFileSync(output.manifestPath, 'utf-8')) as {
      schemaVersion: string
      id: string
      version: string
      binaryRelativePath: string
    }
    expect(manifest).toMatchObject({
      schemaVersion: 'host-app-runtime-pack-v0',
      id: 'node24',
      version: 'v24.11.1',
      binaryRelativePath: 'node',
    })

    const archiveEntries = new AdmZip(output.archivePath).getEntries().map((entry) => entry.entryName).sort()
    expect(archiveEntries).toEqual([
      'runtimes/node24/darwin-arm64/LICENSE',
      'runtimes/node24/darwin-arm64/RUNTIME_PACK_MANIFEST.json',
      'runtimes/node24/darwin-arm64/node',
    ])

    const resolution = resolveRuntimePackDependencies([
      {
        id: 'node',
        name: 'Node.js',
        version: '>=24.0.0 <25.0.0',
        required: true,
      },
    ], {
      resourcesDirs: [outDir],
      platform: 'darwin',
      arch: 'arm64',
    })
    expect(resolution.missingRequired).toEqual([])
    expect(resolution.pathPrefixes).toEqual([output.pathPrefix])
    expect(resolution.dependencies[0]?.pack?.binaryPath).toBe(output.binaryPath)
    expect(resolution.dependencies[0]?.pack?.version).toBe('v24.11.1')
  })

  test('Given runtime source contains escaping symlink When package CLI runs Then it rejects the runtime pack', async () => {
    const root = makeTempDir('proma-runtime-pack-symlink-')
    const sourceRoot = path.join(root, 'node-runtime')
    const outDir = path.join(root, 'out')
    const outsideFile = path.join(root, 'secret.txt')
    writeExecutable(path.join(sourceRoot, 'node'), '#!/bin/sh\necho v24.11.1\n')
    writeFile(outsideFile, 'secret\n')
    symlinkSync(outsideFile, path.join(sourceRoot, 'secret-link.txt'))

    const result = await runPackageCli([
      '--id',
      'node24',
      '--source-root',
      sourceRoot,
      '--out-dir',
      outDir,
      '--binary',
      'node',
      '--platform-arch',
      'darwin-arm64',
    ])

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('runtime pack symlink escapes source root')
    expect(existsSync(path.join(outDir, 'node24-darwin-arm64.zip'))).toBe(false)
  })
})

async function runPackageCli(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([
    process.execPath,
    scriptPath,
    ...args,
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

function makeTempDir(prefix: string): string {
  const tempDir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(tempDir)
  return tempDir
}

function writeFile(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf-8')
}

function writeExecutable(filePath: string, content: string): void {
  writeFile(filePath, content)
  chmodSync(filePath, 0o755)
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}
