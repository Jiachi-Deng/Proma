import { describe, expect, test } from 'bun:test'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import type { RuntimeArtifactCatalogEntry } from './catalog'
import { CodexRuntimeArtifactError } from './errors'
import {
  CODEX_RUNTIME_SIGNATURE_MESSAGE_SCHEMA_VERSION,
  CODEX_RUNTIME_SIGNATURE_SCHEMA_VERSION,
  createCodexRuntimeSignatureMessage,
  verifyCodexRuntimeSignature,
} from './signature'

const TEST_KEY_ID = 'codex-release:test'
const TEST_KEY_PAIR = generateKeyPairSync('ed25519')
const TEST_TRUSTED_PUBLIC_KEYS = new Map([
  [TEST_KEY_ID, TEST_KEY_PAIR.publicKey],
])

describe('Codex runtime detached signatures', () => {
  test('Given an artifact When canonicalized Then emits the versioned closed UTF-8 message', () => {
    const artifact = createArtifact('file:///tmp/runtime.sig')

    const message = createCodexRuntimeSignatureMessage(artifact)

    expect(message.toString('utf-8')).toBe(
      `{"schemaVersion":"${CODEX_RUNTIME_SIGNATURE_MESSAGE_SCHEMA_VERSION}",` +
      '"artifactTuple":{"runtimeId":"codex","runtimeVersion":"0.139.0",' +
      '"protocolVersion":"0.139.0-stable","adapterVersion":"1",' +
      '"platform":"darwin-arm64","archiveType":"zip","entrypoint":"bin/codex"},' +
      `"archive":{"sha256":"${'a'.repeat(64)}","sizeBytes":123},` +
      '"detachedSignature":{"algorithm":"ed25519","keyId":"codex-release:test"},' +
      '"provenance":{"path":"PROVENANCE.json",' +
      '"sourceRepository":"https://github.com/openai/codex",' +
      '"sourceRevision":"0123456789abcdef0123456789abcdef01234567"},' +
      '"license":{"path":"LICENSE","spdxId":"Apache-2.0"}}\n',
    )
  })

  test('Given mirror URLs change When canonicalized Then the signed message is unchanged', () => {
    const first = createArtifact('https://releases.example.test/runtime.sig')
    const mirrored: RuntimeArtifactCatalogEntry = {
      ...first,
      archiveUrl: 'https://mirror.example.test/runtime.zip',
      fallbackUrl: 'file:///opt/proma/runtime.zip',
      detachedSignature: {
        ...first.detachedSignature,
        url: 'file:///opt/proma/runtime.sig',
      },
    }

    expect(createCodexRuntimeSignatureMessage(mirrored)).toEqual(
      createCodexRuntimeSignatureMessage(first),
    )
  })

  test('Given a valid local envelope When verified Then accepts the trusted Ed25519 signature', async () => {
    const root = makeTempRoot()
    try {
      const signaturePath = path.join(root, 'runtime.sig')
      const artifact = createArtifact(pathToFileURL(signaturePath).toString())
      writeFileSync(signaturePath, createSignedEnvelope(artifact))

      const verified = await verifyCodexRuntimeSignature({
        artifact,
        trustedPublicKeys: TEST_TRUSTED_PUBLIC_KEYS,
      })

      expect(verified).toEqual({
        algorithm: 'ed25519',
        keyId: TEST_KEY_ID,
        sourceUrl: pathToFileURL(signaturePath).toString(),
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given envelope metadata differs When verified Then rejects keyId, algorithm, and extra fields', async () => {
    const root = makeTempRoot()
    try {
      const signaturePath = path.join(root, 'runtime.sig')
      const artifact = createArtifact(pathToFileURL(signaturePath).toString())
      const cases: Array<Record<string, unknown>> = [
        { keyId: 'codex-release:other' },
        { algorithm: 'rsa-pss' },
        { unexpected: true },
      ]

      for (const overrides of cases) {
        writeFileSync(signaturePath, createSignedEnvelope(artifact, overrides))
        const error = await captureSignatureError(verifyCodexRuntimeSignature({
          artifact,
          trustedPublicKeys: TEST_TRUSTED_PUBLIC_KEYS,
        }))
        expect(error.code).toBe('PACKAGE_INVALID')
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given an HTTP signature redirect When verified Then follows it within the bound', async () => {
    const envelopeByPath = new Map<string, Buffer>()
    const server = await startHttpFixture((request, response) => {
      if (request.url === '/start') {
        response.writeHead(302, { Location: '/runtime.sig' })
        response.end()
        return
      }
      const envelope = envelopeByPath.get('/runtime.sig')!
      response.writeHead(200, { 'Content-Length': envelope.byteLength })
      response.end(envelope)
    })
    try {
      const artifact = createArtifact(`${server.origin}/start`)
      envelopeByPath.set('/runtime.sig', createSignedEnvelope(artifact))

      const verified = await verifyCodexRuntimeSignature({
        artifact,
        trustedPublicKeys: TEST_TRUSTED_PUBLIC_KEYS,
        limits: { maxRedirects: 1 },
      })

      expect(verified.sourceUrl).toBe(`${server.origin}/runtime.sig`)
      expect(server.requestCount()).toBe(2)
    } finally {
      await server.close()
    }
  })

  test('Given a response socket is released at end When cleaning timeouts Then avoids IncomingMessage.setTimeout', () => {
    const source = readFileSync(path.join(import.meta.dir, 'signature.ts'), 'utf-8')

    expect(source).not.toContain('response.setTimeout(0)')
    expect(source.match(/response\.socket\?\.setTimeout\(0\)/g)).toHaveLength(2)
  })

  test('Given signature redirects exceed the bound When verified Then rejects', async () => {
    const server = await startHttpFixture((_request, response) => {
      response.writeHead(302, { Location: '/loop' })
      response.end()
    })
    try {
      const artifact = createArtifact(`${server.origin}/loop`)

      const error = await captureSignatureError(verifyCodexRuntimeSignature({
        artifact,
        trustedPublicKeys: TEST_TRUSTED_PUBLIC_KEYS,
        limits: { maxRedirects: 1 },
      }))

      expect(error.code).toBe('REDIRECT_LIMIT')
      expect(server.requestCount()).toBe(2)
    } finally {
      await server.close()
    }
  })

  test('Given a signature exceeds the configured size When verified Then rejects before parsing', async () => {
    const root = makeTempRoot()
    try {
      const signaturePath = path.join(root, 'runtime.sig')
      const artifact = createArtifact(pathToFileURL(signaturePath).toString())
      writeFileSync(signaturePath, createSignedEnvelope(artifact))

      const error = await captureSignatureError(verifyCodexRuntimeSignature({
        artifact,
        trustedPublicKeys: TEST_TRUSTED_PUBLIC_KEYS,
        limits: { maxSignatureBytes: 32 },
      }))

      expect(error.code).toBe('SIZE_LIMIT')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('Given a chunked HTTP signature exceeds the size bound When verified Then stops the response', async () => {
    const server = await startHttpFixture((_request, response) => {
      response.writeHead(200)
      response.end(Buffer.alloc(64, 0x61))
    })
    try {
      const artifact = createArtifact(`${server.origin}/runtime.sig`)

      const error = await captureSignatureError(verifyCodexRuntimeSignature({
        artifact,
        trustedPublicKeys: TEST_TRUSTED_PUBLIC_KEYS,
        limits: { maxSignatureBytes: 32 },
      }))

      expect(error.code).toBe('SIZE_LIMIT')
    } finally {
      await server.close()
    }
  })

  test('Given an HTTP signature response drips bytes When verified Then hits the hard timeout', async () => {
    const server = await startHttpFixture((_request, response) => {
      response.writeHead(200)
      response.flushHeaders()
      const interval = setInterval(() => response.write(' '), 5)
      response.once('close', () => clearInterval(interval))
    })
    try {
      const artifact = createArtifact(`${server.origin}/runtime.sig`)

      const error = await captureSignatureError(verifyCodexRuntimeSignature({
        artifact,
        trustedPublicKeys: TEST_TRUSTED_PUBLIC_KEYS,
        limits: { requestTimeoutMs: 40 },
      }))

      expect(error.code).toBe('DOWNLOAD_FAILED')
      expect(error.message).toContain('timed out')
    } finally {
      await server.close()
    }
  })

  test('Given an HTTP signature request is cancelled When verified Then returns CANCELLED', async () => {
    const server = await startHttpFixture((_request, response) => {
      response.writeHead(200)
      response.flushHeaders()
    })
    const controller = new AbortController()
    try {
      const artifact = createArtifact(`${server.origin}/runtime.sig`)
      const verification = verifyCodexRuntimeSignature({
        artifact,
        trustedPublicKeys: TEST_TRUSTED_PUBLIC_KEYS,
        signal: controller.signal,
      })
      setTimeout(() => controller.abort(), 10)

      const error = await captureSignatureError(verification)

      expect(error.code).toBe('CANCELLED')
    } finally {
      await server.close()
    }
  })
})

function createArtifact(signatureUrl: string): RuntimeArtifactCatalogEntry {
  return {
    runtimeId: 'codex',
    runtimeVersion: '0.139.0',
    protocolVersion: '0.139.0-stable',
    adapterVersion: '1',
    platform: 'darwin-arm64',
    archiveUrl: 'https://releases.example.test/runtime.zip',
    archiveType: 'zip',
    sha256: 'a'.repeat(64),
    sizeBytes: 123,
    entrypoint: 'bin/codex',
    detachedSignature: {
      algorithm: 'ed25519',
      keyId: TEST_KEY_ID,
      url: signatureUrl,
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
  }
}

function createSignedEnvelope(
  artifact: RuntimeArtifactCatalogEntry,
  overrides: Record<string, unknown> = {},
): Buffer {
  const signature = sign(
    null,
    createCodexRuntimeSignatureMessage(artifact),
    TEST_KEY_PAIR.privateKey,
  )
  return Buffer.from(`${JSON.stringify({
    schemaVersion: CODEX_RUNTIME_SIGNATURE_SCHEMA_VERSION,
    algorithm: artifact.detachedSignature.algorithm,
    keyId: artifact.detachedSignature.keyId,
    signature: signature.toString('base64'),
    ...overrides,
  })}\n`, 'utf-8')
}

async function captureSignatureError(
  promise: Promise<unknown>,
): Promise<CodexRuntimeArtifactError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(CodexRuntimeArtifactError)
    return error as CodexRuntimeArtifactError
  }
  throw new Error('Expected Codex runtime signature verification to fail')
}

function makeTempRoot(): string {
  return mkdtempSync(path.join(tmpdir(), 'proma-codex-runtime-signature-'))
}

async function startHttpFixture(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{
  origin: string
  requestCount: () => number
  close: () => Promise<void>
}> {
  let requestCount = 0
  const server = createServer((request, response) => {
    requestCount += 1
    handler(request, response)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('HTTP fixture failed to start')
  return {
    origin: `http://127.0.0.1:${address.port}`,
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
