import { describe, expect, test } from 'bun:test'
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'
import JSZip from 'jszip'
import type { RuntimeArtifactCatalogEntry } from './catalog'
import { CodexRuntimeArtifactError } from './errors'
import {
  hasCodexRuntimeRollback,
  installCodexRuntimeArtifact as installCodexRuntimeArtifactWithTrust,
  readCodexRuntimeInstallState,
  resolveCodexRuntimeVersionPath,
  resolveVerifiedActiveCodexRuntime,
  rollbackCodexRuntimeArtifact,
  type InstallCodexRuntimeArtifactOptions,
  type InstallCodexRuntimeArtifactResult,
} from './installer'
import {
  CODEX_RUNTIME_SIGNATURE_SCHEMA_VERSION,
  createCodexRuntimeSignatureMessage,
  type CodexRuntimeTrustedPublicKeys,
} from './signature'

const TEST_SIGNATURE_KEY_ID = 'codex-release:test'
const TEST_SIGNATURE_KEY_PAIR = generateKeyPairSync('ed25519')
const TEST_TRUSTED_PUBLIC_KEYS: CodexRuntimeTrustedPublicKeys = new Map([
  [TEST_SIGNATURE_KEY_ID, TEST_SIGNATURE_KEY_PAIR.publicKey],
])

type FixtureInstallOptions = Omit<InstallCodexRuntimeArtifactOptions, 'trustedPublicKeys'> & {
  trustedPublicKeys?: CodexRuntimeTrustedPublicKeys
}

function installCodexRuntimeArtifact(
  options: FixtureInstallOptions,
): Promise<InstallCodexRuntimeArtifactResult> {
  const { trustedPublicKeys = TEST_TRUSTED_PUBLIC_KEYS, ...installOptions } = options
  return installCodexRuntimeArtifactWithTrust({
    ...installOptions,
    trustedPublicKeys,
  })
}

describe('Codex managed runtime installer', () => {
  test('Given a local runtime pack When installed Then validates and activates the managed layout', async () => {
    const root = makeTempRoot()
    try {
      const archivePath = createRuntimeArchive(root, 'release-one')
      const runtimeRoot = path.join(root, 'managed-codex')
      const stages: string[] = []

      const result = await installCodexRuntimeArtifact({
        artifact: createArtifact(archivePath),
        rootDir: runtimeRoot,
        onProgress: (progress) => {
          if (stages.at(-1) !== progress.stage) stages.push(progress.stage)
        },
      })

      const expectedInstallPath = path.join(
        runtimeRoot,
        'versions',
        '0.139.0',
        'darwin-arm64',
      )
      expect(result.active.installPath).toBe(expectedInstallPath)
      expect(result.active.entrypointPath).toBe(path.join(expectedInstallPath, 'bin', 'codex'))
      expect(readFileSync(result.active.entrypointPath, 'utf-8')).toContain('release-one')
      expect(readFileSync(path.join(expectedInstallPath, 'LICENSE'), 'utf-8')).toContain('Apache')
      expect(result.lastKnownGood).toBeNull()
      expect(readCodexRuntimeInstallState(runtimeRoot).active).toEqual(result.active)
      expect(stages).toEqual([
        'downloading',
        'verifying',
        'extracting',
        'validating',
        'activating',
        'complete',
      ])
      expect(listStagingEntries(runtimeRoot)).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given another version directory exists When installing Then preserves side-by-side storage', async () => {
    const root = makeTempRoot()
    try {
      const runtimeRoot = path.join(root, 'managed-codex')
      const olderPath = path.join(runtimeRoot, 'versions', '0.138.0', 'darwin-arm64')
      mkdirSync(olderPath, { recursive: true })
      writeFileSync(path.join(olderPath, 'keep.txt'), 'older side-by-side runtime', 'utf-8')
      const archivePath = createRuntimeArchive(root, 'current-release')

      await installCodexRuntimeArtifact({ artifact: createArtifact(archivePath), rootDir: runtimeRoot })

      expect(readFileSync(path.join(olderPath, 'keep.txt'), 'utf-8')).toBe('older side-by-side runtime')
      expect(existsSync(resolveCodexRuntimeVersionPath(runtimeRoot))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given an installed entrypoint is modified When resolved for execution Then refuses to spawn it', async () => {
    const root = makeTempRoot()
    try {
      const runtimeRoot = path.join(root, 'managed-codex')
      const archivePath = createRuntimeArchive(root, 'trusted-release')
      const result = await installCodexRuntimeArtifact({
        artifact: createArtifact(archivePath),
        trustedPublicKeys: TEST_TRUSTED_PUBLIC_KEYS,
        rootDir: runtimeRoot,
      })
      writeFileSync(result.active.entrypointPath, '#!/bin/sh\necho tampered\n')

      await expect(resolveVerifiedActiveCodexRuntime(runtimeRoot)).rejects.toMatchObject({
        code: 'STATE_INVALID',
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given a transient HTTP failure When installed Then retries with bounded progress and succeeds', async () => {
    const root = makeTempRoot()
    const archivePath = createRuntimeArchive(root, 'http-release')
    const body = readFileSync(archivePath)
    const server = await startHttpFixture((requestCount, response) => {
      if (requestCount === 1) {
        response.writeHead(503)
        response.end('retry')
        return
      }
      response.writeHead(200, { 'Content-Length': body.byteLength })
      response.end(body)
    })
    try {
      const result = await installCodexRuntimeArtifact({
        artifact: createArtifact(archivePath, { archiveUrl: server.url }),
        rootDir: path.join(root, 'managed-codex'),
        downloadLimits: { retryDelayMs: 1 },
      })

      expect(server.requestCount()).toBe(2)
      expect(existsSync(result.active.entrypointPath)).toBe(true)
    } finally {
      await server.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given the primary source is unavailable When a fallback exists Then installs from the fallback', async () => {
    const root = makeTempRoot()
    try {
      const archivePath = createRuntimeArchive(root, 'fallback-release')
      const runtimeRoot = path.join(root, 'managed-codex')
      const missingPrimary = pathToFileURL(path.join(root, 'missing.zip')).toString()

      const result = await installCodexRuntimeArtifact({
        artifact: createArtifact(archivePath, {
          archiveUrl: missingPrimary,
          fallbackUrl: pathToFileURL(archivePath).toString(),
        }),
        rootDir: runtimeRoot,
      })

      expect(result.active.sourceUrl).toBe(pathToFileURL(archivePath).toString())
      expect(readFileSync(result.active.entrypointPath, 'utf-8')).toContain('fallback-release')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given an archive hash mismatch When installed Then rejects before extraction or activation', async () => {
    const root = makeTempRoot()
    try {
      const archivePath = createRuntimeArchive(root, 'hash-mismatch')
      const runtimeRoot = path.join(root, 'managed-codex')

      const error = await captureInstallError(installCodexRuntimeArtifact({
        artifact: createArtifact(archivePath, { sha256: '0'.repeat(64) }),
        rootDir: runtimeRoot,
      }))

      expect(error.code).toBe('HASH_MISMATCH')
      expect(readCodexRuntimeInstallState(runtimeRoot).active).toBeNull()
      expect(existsSync(resolveCodexRuntimeVersionPath(runtimeRoot))).toBe(false)
      expect(listStagingEntries(runtimeRoot)).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given archive bytes change after signing When installed Then rejects before extraction', async () => {
    const root = makeTempRoot()
    try {
      const archivePath = createRuntimeArchive(root, 'signature-tamper')
      const artifact = createArtifact(archivePath)
      const tamperedArchive = Buffer.concat([
        readFileSync(archivePath),
        Buffer.from('tampered-after-signing', 'utf-8'),
      ])
      writeFileSync(archivePath, tamperedArchive)
      artifact.sha256 = sha256(tamperedArchive)
      artifact.sizeBytes = tamperedArchive.byteLength
      const runtimeRoot = path.join(root, 'managed-codex')
      const stages: string[] = []

      const error = await captureInstallError(installCodexRuntimeArtifact({
        artifact,
        rootDir: runtimeRoot,
        onProgress: (progress) => stages.push(progress.stage),
      }))

      expect(error.code).toBe('PACKAGE_INVALID')
      expect(stages).not.toContain('extracting')
      expect(readCodexRuntimeInstallState(runtimeRoot).active).toBeNull()
      expect(existsSync(resolveCodexRuntimeVersionPath(runtimeRoot))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given an unknown signature keyId When installed Then rejects before extraction', async () => {
    const root = makeTempRoot()
    try {
      const archivePath = createRuntimeArchive(root, 'unknown-signature-key')
      const artifact = createArtifact(archivePath, {
        detachedSignature: {
          algorithm: 'ed25519',
          keyId: 'codex-release:unknown',
          url: pathToFileURL(`${archivePath}.sig`).toString(),
        },
      })
      const stages: string[] = []

      const error = await captureInstallError(installCodexRuntimeArtifact({
        artifact,
        rootDir: path.join(root, 'managed-codex'),
        onProgress: (progress) => stages.push(progress.stage),
      }))

      expect(error.code).toBe('PACKAGE_INVALID')
      expect(error.message).toContain('No trusted Codex runtime public key')
      expect(stages).not.toContain('extracting')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given a malformed trusted public key When installed Then rejects before extraction', async () => {
    const root = makeTempRoot()
    try {
      const archivePath = createRuntimeArchive(root, 'malformed-public-key')
      const stages: string[] = []

      const error = await captureInstallError(installCodexRuntimeArtifact({
        artifact: createArtifact(archivePath),
        rootDir: path.join(root, 'managed-codex'),
        trustedPublicKeys: { [TEST_SIGNATURE_KEY_ID]: 'not-a-public-key' },
        onProgress: (progress) => stages.push(progress.stage),
      }))

      expect(error.code).toBe('PACKAGE_INVALID')
      expect(error.message).toContain('public key is malformed')
      expect(stages).not.toContain('extracting')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given a malformed signature envelope When installed Then rejects before extraction', async () => {
    const root = makeTempRoot()
    try {
      const archivePath = createRuntimeArchive(root, 'malformed-signature')
      const artifact = createArtifact(archivePath)
      writeFileSync(`${archivePath}.sig`, `${JSON.stringify({
        schemaVersion: CODEX_RUNTIME_SIGNATURE_SCHEMA_VERSION,
        algorithm: 'ed25519',
        keyId: TEST_SIGNATURE_KEY_ID,
        signature: 'not-base64',
      })}\n`)
      const stages: string[] = []

      const error = await captureInstallError(installCodexRuntimeArtifact({
        artifact,
        rootDir: path.join(root, 'managed-codex'),
        onProgress: (progress) => stages.push(progress.stage),
      }))

      expect(error.code).toBe('PACKAGE_INVALID')
      expect(stages).not.toContain('extracting')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given the detached signature download fails When installed Then rejects before extraction', async () => {
    const root = makeTempRoot()
    try {
      const archivePath = createRuntimeArchive(root, 'missing-signature')
      const artifact = createArtifact(archivePath, {
        detachedSignature: {
          algorithm: 'ed25519',
          keyId: TEST_SIGNATURE_KEY_ID,
          url: pathToFileURL(path.join(root, 'missing.sig')).toString(),
        },
      })
      const stages: string[] = []

      const error = await captureInstallError(installCodexRuntimeArtifact({
        artifact,
        rootDir: path.join(root, 'managed-codex'),
        onProgress: (progress) => stages.push(progress.stage),
      }))

      expect(error.code).toBe('DOWNLOAD_FAILED')
      expect(stages).not.toContain('extracting')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given a traversal zip entry When installed Then rejects without writing outside staging', async () => {
    const root = makeTempRoot()
    try {
      const archivePath = await createTraversalArchive(root)
      const runtimeRoot = path.join(root, 'managed-codex')

      const error = await captureInstallError(installCodexRuntimeArtifact({
        artifact: createArtifact(archivePath),
        rootDir: runtimeRoot,
      }))

      expect(error.code).toBe('UNSAFE_ARCHIVE')
      expect(existsSync(path.join(root, 'evil.txt'))).toBe(false)
      expect(readCodexRuntimeInstallState(runtimeRoot).active).toBeNull()
      expect(listStagingEntries(runtimeRoot)).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given an in-flight HTTP download When cancelled Then removes staging and leaves no active state', async () => {
    const root = makeTempRoot()
    const archivePath = createRuntimeArchive(root, 'cancelled-release')
    const body = readFileSync(archivePath)
    const server = await startHttpFixture((_requestCount, response) => {
      response.writeHead(200, { 'Content-Length': body.byteLength })
      const midpoint = Math.max(1, Math.floor(body.byteLength / 2))
      response.write(body.subarray(0, midpoint))
      setTimeout(() => response.end(body.subarray(midpoint)), 500)
    })
    const controller = new AbortController()
    const runtimeRoot = path.join(root, 'managed-codex')
    try {
      const error = await captureInstallError(installCodexRuntimeArtifact({
        artifact: createArtifact(archivePath, { archiveUrl: server.url }),
        rootDir: runtimeRoot,
        signal: controller.signal,
        onProgress: (progress) => {
          if ((progress.downloadedBytes ?? 0) > 0) controller.abort()
        },
      }))

      expect(error.code).toBe('CANCELLED')
      expect(readCodexRuntimeInstallState(runtimeRoot).active).toBeNull()
      expect(existsSync(resolveCodexRuntimeVersionPath(runtimeRoot))).toBe(false)
      expect(listStagingEntries(runtimeRoot)).toEqual([])
    } finally {
      await server.close()
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given an active runtime When a validated update activates Then records the previous runtime as last-known-good', async () => {
    const root = makeTempRoot()
    try {
      const runtimeRoot = path.join(root, 'managed-codex')
      const firstArchive = createRuntimeArchive(root, 'release-one', 'first.zip')
      const secondArchive = createRuntimeArchive(root, 'release-two', 'second.zip')
      await installCodexRuntimeArtifact({ artifact: createArtifact(firstArchive), rootDir: runtimeRoot })

      const result = await installCodexRuntimeArtifact({
        artifact: createArtifact(secondArchive),
        rootDir: runtimeRoot,
      })

      expect(readFileSync(result.active.entrypointPath, 'utf-8')).toContain('release-two')
      expect(result.lastKnownGood?.installPath).toContain(path.join(runtimeRoot, 'last-known-good'))
      expect(readFileSync(result.lastKnownGood!.entrypointPath, 'utf-8')).toContain('release-one')
      expect(hasCodexRuntimeRollback(runtimeRoot)).toBe(true)
      expect(listRollbackEntries(runtimeRoot)).toHaveLength(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given an active runtime When an update fails version validation Then keeps the old path and state unchanged', async () => {
    const root = makeTempRoot()
    try {
      const runtimeRoot = path.join(root, 'managed-codex')
      const stableArchive = createRuntimeArchive(root, 'stable-release', 'stable.zip')
      await installCodexRuntimeArtifact({ artifact: createArtifact(stableArchive), rootDir: runtimeRoot })
      const stateBefore = readCodexRuntimeInstallState(runtimeRoot)
      const brokenArchive = createRuntimeArchive(root, 'broken-release', 'broken.zip', '0.140.0')

      const error = await captureInstallError(installCodexRuntimeArtifact({
        artifact: createArtifact(brokenArchive),
        rootDir: runtimeRoot,
      }))

      expect(error.code).toBe('VERSION_MISMATCH')
      expect(readCodexRuntimeInstallState(runtimeRoot)).toEqual(stateBefore)
      expect(readFileSync(stateBefore.active!.entrypointPath, 'utf-8')).toContain('stable-release')
      expect(listRollbackEntries(runtimeRoot)).toEqual([])
      expect(listStagingEntries(runtimeRoot)).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given the version probe mutates package metadata When installed Then rejects before activation', async () => {
    const root = makeTempRoot()
    try {
      const runtimeRoot = path.join(root, 'managed-codex')
      const archivePath = createRuntimeArchive(
        root,
        'self-mutating-release',
        'self-mutating.zip',
        '0.139.0',
        true,
      )

      const error = await captureInstallError(installCodexRuntimeArtifact({
        artifact: createArtifact(archivePath),
        rootDir: runtimeRoot,
      }))

      expect(error.code).toBe('PACKAGE_INVALID')
      expect(readCodexRuntimeInstallState(runtimeRoot).active).toBeNull()
      expect(existsSync(resolveCodexRuntimeVersionPath(runtimeRoot))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given a last-known-good runtime When rolled back Then swaps it into the canonical active path', async () => {
    const root = makeTempRoot()
    try {
      const runtimeRoot = path.join(root, 'managed-codex')
      const firstArchive = createRuntimeArchive(root, 'release-one', 'first.zip')
      const secondArchive = createRuntimeArchive(root, 'release-two', 'second.zip')
      await installCodexRuntimeArtifact({ artifact: createArtifact(firstArchive), rootDir: runtimeRoot })
      await installCodexRuntimeArtifact({ artifact: createArtifact(secondArchive), rootDir: runtimeRoot })

      const result = await rollbackCodexRuntimeArtifact({ rootDir: runtimeRoot })

      expect(result.active.installPath).toBe(resolveCodexRuntimeVersionPath(runtimeRoot))
      expect(readFileSync(result.active.entrypointPath, 'utf-8')).toContain('release-one')
      expect(readFileSync(result.lastKnownGood.entrypointPath, 'utf-8')).toContain('release-two')
      expect(readCodexRuntimeInstallState(runtimeRoot)).toEqual({
        schemaVersion: 'codex-runtime-install-state-v1',
        active: result.active,
        lastKnownGood: result.lastKnownGood,
      })
      expect(listRollbackEntries(runtimeRoot)).toHaveLength(1)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given redirects exceed the configured bound When installed Then rejects without activation', async () => {
    const root = makeTempRoot()
    const archivePath = createRuntimeArchive(root, 'redirect-release')
    const server = await startHttpFixture((_requestCount, response) => {
      response.writeHead(302, { Location: '/runtime.zip' })
      response.end()
    })
    const runtimeRoot = path.join(root, 'managed-codex')
    try {
      const error = await captureInstallError(installCodexRuntimeArtifact({
        artifact: createArtifact(archivePath, { archiveUrl: server.url }),
        rootDir: runtimeRoot,
        downloadLimits: { maxRedirects: 1 },
      }))

      expect(error.code).toBe('REDIRECT_LIMIT')
      expect(readCodexRuntimeInstallState(runtimeRoot).active).toBeNull()
    } finally {
      await server.close()
      rmSync(root, { recursive: true, force: true })
    }
  })
})

function makeTempRoot(): string {
  return mkdtempSync(path.join(tmpdir(), 'proma-codex-runtime-installer-'))
}

function createRuntimeArchive(
  root: string,
  marker: string,
  fileName = 'codex-runtime.zip',
  reportedVersion = '0.139.0',
  versionProbeMutatesMetadata = false,
): string {
  const entrypoint = [
    '#!/bin/sh',
    `# ${marker}`,
    'if [ "${1:-}" = "--version" ]; then',
    ...(versionProbeMutatesMetadata
      ? ["  printf '%s\\n' 'tampered' > \"$(dirname \"$0\")/../PROVENANCE.json\""]
      : []),
    `  printf '%s\\n' 'codex-cli ${reportedVersion}'`,
    '  exit 0',
    'fi',
    'exit 2',
    '',
  ].join('\n')
  const license = 'Apache License fixture\n'
  const packageLayout = JSON.stringify({
    layoutVersion: 1,
    version: '0.139.0',
    target: 'aarch64-apple-darwin',
    variant: 'codex',
    entrypoint: 'bin/codex',
    resourcesDir: '.',
    pathDir: '.',
  }, null, 2) + '\n'
  const payloads = [
    createPayload('LICENSE', license, 0o644),
    createPayload('bin/codex', entrypoint, 0o755),
    createPayload('codex-package.json', packageLayout, 0o644),
  ]
  const manifest = {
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
    packageLayout: JSON.parse(packageLayout),
    license: {
      spdx: 'Apache-2.0',
      path: 'LICENSE',
      sha256: sha256(Buffer.from(license)),
    },
    payloadFiles: payloads.map(({ path: payloadPath, content, mode }) => ({
      path: payloadPath,
      sizeBytes: content.byteLength,
      mode: `0${mode.toString(8).padStart(3, '0')}`,
      sha256: sha256(content),
    })),
  }
  const provenance = {
    schemaVersion: 'simulator-runtime-provenance-v1',
    upstream: {
      owner: 'openai',
      project: 'codex',
      package: '@openai/codex',
      version: '0.139.0',
      sourceUrl: 'https://registry.npmjs.org/@openai/codex/-/codex-0.139.0.tgz',
      sourceArtifactSha256: 'b'.repeat(64),
    },
    packager: {
      name: 'Proma Codex runtime packager',
      formatVersion: 1,
    },
    entrypointSha256: sha256(Buffer.from(entrypoint)),
  }

  const zip = new AdmZip(undefined, { noSort: true })
  for (const payload of payloads) {
    const entry = zip.addFile(payload.path, payload.content, '', payload.mode << 16)
    entry.attr = payload.mode << 16
  }
  zip.addFile('RUNTIME_MANIFEST.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`))
  zip.addFile('PROVENANCE.json', Buffer.from(`${JSON.stringify(provenance, null, 2)}\n`))
  const archivePath = path.join(root, fileName)
  zip.writeZip(archivePath)
  return archivePath
}

function createPayload(payloadPath: string, content: string, mode: number): {
  path: string
  content: Buffer
  mode: number
} {
  return { path: payloadPath, content: Buffer.from(content, 'utf-8'), mode }
}

function createArtifact(
  archivePath: string,
  overrides: Partial<RuntimeArtifactCatalogEntry> = {},
): RuntimeArtifactCatalogEntry {
  const archive = readFileSync(archivePath)
  const artifact: RuntimeArtifactCatalogEntry = {
    runtimeId: 'codex',
    runtimeVersion: '0.139.0',
    protocolVersion: '0.139.0-stable',
    adapterVersion: '1',
    platform: 'darwin-arm64',
    archiveUrl: pathToFileURL(archivePath).toString(),
    archiveType: 'zip',
    sha256: sha256(archive),
    sizeBytes: archive.byteLength,
    entrypoint: 'bin/codex',
    detachedSignature: {
      algorithm: 'ed25519',
      keyId: TEST_SIGNATURE_KEY_ID,
      url: pathToFileURL(`${archivePath}.sig`).toString(),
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
  writeSignatureFixture(`${archivePath}.sig`, artifact, TEST_SIGNATURE_KEY_PAIR.privateKey)
  return artifact
}

function writeSignatureFixture(
  signaturePath: string,
  artifact: RuntimeArtifactCatalogEntry,
  privateKey: KeyObject,
): void {
  const signature = sign(null, createCodexRuntimeSignatureMessage(artifact), privateKey)
  writeFileSync(signaturePath, `${JSON.stringify({
    schemaVersion: CODEX_RUNTIME_SIGNATURE_SCHEMA_VERSION,
    algorithm: artifact.detachedSignature.algorithm,
    keyId: artifact.detachedSignature.keyId,
    signature: signature.toString('base64'),
  }, null, 2)}\n`)
}

async function createTraversalArchive(root: string): Promise<string> {
  const zip = new JSZip()
  zip.file('../evil.txt', 'bad', { createFolders: false })
  const archivePath = path.join(root, 'traversal.zip')
  const archive = await zip.generateAsync({ type: 'nodebuffer' })
  writeFileSync(archivePath, archive)
  return archivePath
}

async function captureInstallError(promise: Promise<unknown>): Promise<CodexRuntimeArtifactError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(CodexRuntimeArtifactError)
    return error as CodexRuntimeArtifactError
  }
  throw new Error('Expected Codex runtime operation to fail')
}

async function startHttpFixture(
  handler: (requestCount: number, response: import('node:http').ServerResponse) => void,
): Promise<{ url: string; requestCount: () => number; close: () => Promise<void> }> {
  let requestCount = 0
  const server = createServer((_request, response) => {
    requestCount += 1
    handler(requestCount, response)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('HTTP fixture failed to start')
  return {
    url: `http://127.0.0.1:${address.port}/runtime.zip`,
    requestCount: () => requestCount,
    close: () => closeServer(server),
  }
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(error)
      else resolve()
    })
    server.closeAllConnections?.()
  })
}

function listStagingEntries(runtimeRoot: string): string[] {
  const stagingRoot = path.join(runtimeRoot, '.staging')
  return existsSync(stagingRoot) ? readdirSync(stagingRoot).sort() : []
}

function listRollbackEntries(runtimeRoot: string): string[] {
  const rollbackRoot = path.join(runtimeRoot, 'last-known-good')
  return existsSync(rollbackRoot) ? readdirSync(rollbackRoot).sort() : []
}

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}
