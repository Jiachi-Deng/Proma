import { afterEach, describe, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { loadHostAppModuleCatalog } from '../src/main/lib/host-apps/catalog'

const scriptPath = path.join(import.meta.dir, 'sign-host-app-catalog.ts')
const tempDirs: string[] = []

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

describe('Host app catalog signature CLI', () => {
  test('Given valid catalog and keypair When signing Then runtime catalog loader accepts the detached signature', async () => {
    const root = makeTempDir('proma-host-app-catalog-sign-')
    const catalogPath = writeCatalog(path.join(root, 'host-app-catalog.json'))
    const { privateKeyPath, publicKeyPath } = writeEd25519KeyPair(root)
    const signaturePath = path.join(root, 'host-app-catalog.json.sig')

    const signResult = await runCli([
      '--catalog',
      catalogPath,
      '--private-key',
      privateKeyPath,
      '--public-key',
      publicKeyPath,
      '--signature-out',
      signaturePath,
      '--json',
    ])

    expect(signResult.exitCode).toBe(0)
    const signOutput = JSON.parse(signResult.stdout) as {
      catalogPath: string
      signaturePath: string
      catalogSha256: string
      signatureBytes: number
      verified: boolean
    }
    expect(signOutput.catalogPath).toBe(catalogPath)
    expect(signOutput.signaturePath).toBe(signaturePath)
    expect(signOutput.catalogSha256).toBe(sha256File(catalogPath))
    expect(signOutput.signatureBytes).toBeGreaterThan(0)
    expect(signOutput.verified).toBe(true)
    expect(existsSync(signaturePath)).toBe(true)

    const catalog = loadHostAppModuleCatalog(catalogPath, {
      signaturePath,
      publicKeyPath,
    })
    expect(catalog?.packages[0]?.id).toBe('open-design')

    const verifyResult = await runCli([
      '--verify',
      '--catalog',
      catalogPath,
      '--signature',
      signaturePath,
      '--public-key',
      publicKeyPath,
      '--json',
    ])
    expect(verifyResult.exitCode).toBe(0)
    expect(JSON.parse(verifyResult.stdout)).toEqual(expect.objectContaining({
      mode: 'verify',
      verified: true,
    }))
  })

  test('Given catalog changes after signing When verifying Then CLI fails', async () => {
    const root = makeTempDir('proma-host-app-catalog-sign-mismatch-')
    const catalogPath = writeCatalog(path.join(root, 'host-app-catalog.json'))
    const { privateKeyPath, publicKeyPath } = writeEd25519KeyPair(root)
    const signaturePath = path.join(root, 'host-app-catalog.json.sig')

    const signResult = await runCli([
      '--catalog',
      catalogPath,
      '--private-key',
      privateKeyPath,
      '--signature-out',
      signaturePath,
    ])
    expect(signResult.exitCode).toBe(0)
    writeCatalog(path.join(root, 'host-app-catalog.json'), 'openscience')

    const verifyResult = await runCli([
      '--verify',
      '--catalog',
      catalogPath,
      '--signature',
      signaturePath,
      '--public-key',
      publicKeyPath,
    ])

    expect(verifyResult.exitCode).not.toBe(0)
    expect(verifyResult.stderr).toContain('catalog signature verification failed')
  })
})

async function runCli(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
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

function writeEd25519KeyPair(root: string): { privateKeyPath: string; publicKeyPath: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const privateKeyPath = path.join(root, 'catalog-private-key.pem')
  const publicKeyPath = path.join(root, 'catalog-public-key.pem')
  writeFileSync(privateKeyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), 'utf-8')
  writeFileSync(publicKeyPath, publicKey.export({ type: 'spki', format: 'pem' }), 'utf-8')
  return { privateKeyPath, publicKeyPath }
}

function writeCatalog(filePath: string, id: 'open-design' | 'openscience' = 'open-design'): string {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify({
    schemaVersion: 'host-app-module-catalog-v0',
    packages: [
      {
        id,
        installation: {
          source: 'downloadable',
          channel: 'stable',
          version: '1.0.0',
          downloadUrl: `https://cdn.example.test/${id}.zip`,
          archiveType: 'zip',
          sha256: '0'.repeat(64),
          sizeBytes: 1,
          expectedRootMarkers: ['SIMULATOR_RUNTIME_MANIFEST.json'],
          runtimeManifestPath: 'SIMULATOR_RUNTIME_MANIFEST.json',
        },
      },
    ],
  }, null, 2)}\n`, 'utf-8')
  return filePath
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}
