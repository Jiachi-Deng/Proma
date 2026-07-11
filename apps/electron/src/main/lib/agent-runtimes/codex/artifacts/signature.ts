import {
  createPublicKey,
  KeyObject,
  verify as verifyEd25519,
} from 'node:crypto'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { get as httpGet, type IncomingMessage } from 'node:http'
import { get as httpsGet } from 'node:https'
import { TextDecoder } from 'node:util'
import { fileURLToPath } from 'node:url'
import {
  parseRuntimeArtifactCatalogEntry,
  type RuntimeArtifactCatalogEntry,
  type RuntimeArtifactDetachedSignature,
} from './catalog'
import {
  assertRuntimeInstallNotAborted,
  CodexRuntimeArtifactError,
  isRuntimeInstallCancelled,
  runtimeInstallCancelled,
} from './errors'

export const CODEX_RUNTIME_SIGNATURE_MESSAGE_SCHEMA_VERSION =
  'codex-runtime-artifact-signature-message-v1' as const
export const CODEX_RUNTIME_SIGNATURE_SCHEMA_VERSION =
  'codex-runtime-artifact-signature-v1' as const
export const MAX_CODEX_RUNTIME_SIGNATURE_BYTES = 16 * 1024

export interface CodexRuntimeSignatureEnvelope {
  schemaVersion: typeof CODEX_RUNTIME_SIGNATURE_SCHEMA_VERSION
  algorithm: 'ed25519'
  keyId: string
  signature: string
}

export type CodexRuntimeEd25519PublicKey = string | Buffer | KeyObject
export type CodexRuntimeTrustedPublicKeys =
  | ReadonlyMap<string, CodexRuntimeEd25519PublicKey>
  | Readonly<Record<string, CodexRuntimeEd25519PublicKey>>

export interface CodexRuntimeSignatureDownloadLimits {
  maxSignatureBytes: number
  maxRedirects: number
  requestTimeoutMs: number
}

export const DEFAULT_CODEX_RUNTIME_SIGNATURE_DOWNLOAD_LIMITS: Readonly<
  CodexRuntimeSignatureDownloadLimits
> = Object.freeze({
  maxSignatureBytes: MAX_CODEX_RUNTIME_SIGNATURE_BYTES,
  maxRedirects: 5,
  requestTimeoutMs: 15_000,
})

export interface VerifyCodexRuntimeSignatureOptions {
  artifact: RuntimeArtifactCatalogEntry
  trustedPublicKeys: CodexRuntimeTrustedPublicKeys
  signal?: AbortSignal
  limits?: Partial<CodexRuntimeSignatureDownloadLimits>
}

export interface VerifiedCodexRuntimeSignature {
  algorithm: 'ed25519'
  keyId: string
  sourceUrl: string
}

/**
 * 返回 release signing 与 runtime verification 唯一允许签名的 byte 表示。
 * Transport URL 不入签名，使镜像可复用同一签名且不削弱 artifact identity。
 */
export function createCodexRuntimeSignatureMessage(
  artifact: RuntimeArtifactCatalogEntry,
): Buffer {
  return encodeCodexRuntimeSignatureMessage(parseRuntimeArtifactCatalogEntry(artifact))
}

function encodeCodexRuntimeSignatureMessage(
  artifact: RuntimeArtifactCatalogEntry,
): Buffer {
  const message = {
    schemaVersion: CODEX_RUNTIME_SIGNATURE_MESSAGE_SCHEMA_VERSION,
    artifactTuple: {
      runtimeId: artifact.runtimeId,
      runtimeVersion: artifact.runtimeVersion,
      protocolVersion: artifact.protocolVersion,
      adapterVersion: artifact.adapterVersion,
      platform: artifact.platform,
      archiveType: artifact.archiveType,
      entrypoint: artifact.entrypoint,
    },
    archive: {
      sha256: artifact.sha256,
      sizeBytes: artifact.sizeBytes,
    },
    detachedSignature: {
      algorithm: artifact.detachedSignature.algorithm,
      keyId: artifact.detachedSignature.keyId,
    },
    provenance: {
      path: artifact.provenance.path,
      sourceRepository: artifact.provenance.sourceRepository,
      sourceRevision: artifact.provenance.sourceRevision,
    },
    license: {
      path: artifact.license.path,
      spdxId: artifact.license.spdxId,
    },
  }
  return Buffer.from(`${JSON.stringify(message)}\n`, 'utf-8')
}

export async function verifyCodexRuntimeSignature(
  options: VerifyCodexRuntimeSignatureOptions,
): Promise<VerifiedCodexRuntimeSignature> {
  let artifact: RuntimeArtifactCatalogEntry
  try {
    artifact = parseRuntimeArtifactCatalogEntry(options.artifact)
  } catch (error) {
    throw new CodexRuntimeArtifactError(
      'PACKAGE_INVALID',
      'Codex runtime artifact signature metadata is invalid',
      { cause: error },
    )
  }
  const publicKey = resolveTrustedEd25519PublicKey(
    options.trustedPublicKeys,
    artifact.detachedSignature.keyId,
  )
  const limits = resolveSignatureDownloadLimits(options.limits)
  const downloaded = await downloadSignatureEnvelope(
    artifact.detachedSignature.url,
    limits,
    options.signal,
  )
  const envelope = parseSignatureEnvelope(
    downloaded.content,
    artifact.detachedSignature,
  )

  let verified: boolean
  try {
    verified = verifyEd25519(
      null,
      encodeCodexRuntimeSignatureMessage(artifact),
      publicKey,
      envelope.signatureBytes,
    )
  } catch (error) {
    throw new CodexRuntimeArtifactError(
      'PACKAGE_INVALID',
      'Codex runtime detached signature verification failed',
      { cause: error },
    )
  }
  if (!verified) {
    throw new CodexRuntimeArtifactError(
      'PACKAGE_INVALID',
      'Codex runtime detached signature verification failed',
    )
  }

  return {
    algorithm: envelope.algorithm,
    keyId: envelope.keyId,
    sourceUrl: downloaded.sourceUrl,
  }
}

function resolveTrustedEd25519PublicKey(
  trustedPublicKeys: CodexRuntimeTrustedPublicKeys | undefined,
  keyId: string,
): KeyObject {
  if (!trustedPublicKeys || typeof trustedPublicKeys !== 'object') {
    throw new CodexRuntimeArtifactError(
      'PACKAGE_INVALID',
      'A trusted Codex runtime public key mapping is required',
    )
  }

  let publicKeyInput: CodexRuntimeEd25519PublicKey | undefined
  try {
    if (isReadonlyMap(trustedPublicKeys)) {
      publicKeyInput = trustedPublicKeys.get(keyId)
    } else if (Object.prototype.hasOwnProperty.call(trustedPublicKeys, keyId)) {
      publicKeyInput = trustedPublicKeys[keyId]
    }
  } catch (error) {
    throw new CodexRuntimeArtifactError(
      'PACKAGE_INVALID',
      `Trusted Codex runtime public key lookup failed for keyId ${keyId}`,
      { cause: error },
    )
  }
  if (publicKeyInput === undefined) {
    throw new CodexRuntimeArtifactError(
      'PACKAGE_INVALID',
      `No trusted Codex runtime public key is configured for keyId ${keyId}`,
    )
  }

  let publicKey: KeyObject
  try {
    publicKey = publicKeyInput instanceof KeyObject
      ? publicKeyInput
      : createPublicKey(publicKeyInput)
  } catch (error) {
    throw new CodexRuntimeArtifactError(
      'PACKAGE_INVALID',
      `Trusted Codex runtime public key is malformed for keyId ${keyId}`,
      { cause: error },
    )
  }
  if (publicKey.type !== 'public' || publicKey.asymmetricKeyType !== 'ed25519') {
    throw new CodexRuntimeArtifactError(
      'PACKAGE_INVALID',
      `Trusted Codex runtime public key must be Ed25519 for keyId ${keyId}`,
    )
  }
  return publicKey
}

function isReadonlyMap(
  value: CodexRuntimeTrustedPublicKeys,
): value is ReadonlyMap<string, CodexRuntimeEd25519PublicKey> {
  const candidate = value as Partial<ReadonlyMap<string, CodexRuntimeEd25519PublicKey>>
  return typeof candidate.get === 'function' && typeof candidate.has === 'function'
}

function parseSignatureEnvelope(
  content: Buffer,
  expected: Pick<RuntimeArtifactDetachedSignature, 'algorithm' | 'keyId'>,
): CodexRuntimeSignatureEnvelope & { signatureBytes: Buffer } {
  if (content.byteLength === 0) {
    throw signatureFormatError('Codex runtime detached signature envelope is empty')
  }
  if (content.byteLength > MAX_CODEX_RUNTIME_SIGNATURE_BYTES) {
    throw new CodexRuntimeArtifactError(
      'SIZE_LIMIT',
      'Codex runtime detached signature envelope exceeds the hard size limit',
    )
  }
  if (content.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) {
    throw signatureFormatError('Codex runtime detached signature envelope must not contain a UTF-8 BOM')
  }

  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(content)
  } catch (error) {
    throw signatureFormatError('Codex runtime detached signature envelope is not valid UTF-8', error)
  }

  let value: unknown
  try {
    value = JSON.parse(text) as unknown
  } catch (error) {
    throw signatureFormatError('Codex runtime detached signature envelope is malformed JSON', error)
  }
  if (!isRecord(value)) {
    throw signatureFormatError('Codex runtime detached signature envelope must be an object')
  }
  assertExactKeys(
    value,
    ['schemaVersion', 'algorithm', 'keyId', 'signature'],
    'Codex runtime detached signature envelope',
  )
  if (value.schemaVersion !== CODEX_RUNTIME_SIGNATURE_SCHEMA_VERSION) {
    throw signatureFormatError('Codex runtime detached signature envelope schemaVersion is unsupported')
  }
  if (value.algorithm !== expected.algorithm) {
    throw signatureFormatError('Codex runtime detached signature algorithm does not match the catalog')
  }
  if (value.keyId !== expected.keyId) {
    throw signatureFormatError('Codex runtime detached signature keyId does not match the catalog')
  }
  if (typeof value.signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(value.signature)) {
    throw signatureFormatError('Codex runtime detached signature must be a canonical base64 Ed25519 signature')
  }

  const signatureBytes = Buffer.from(value.signature, 'base64')
  if (signatureBytes.byteLength !== 64 || signatureBytes.toString('base64') !== value.signature) {
    throw signatureFormatError('Codex runtime detached signature must contain exactly 64 bytes')
  }
  return {
    schemaVersion: CODEX_RUNTIME_SIGNATURE_SCHEMA_VERSION,
    algorithm: 'ed25519',
    keyId: expected.keyId,
    signature: value.signature,
    signatureBytes,
  }
}

function resolveSignatureDownloadLimits(
  overrides: Partial<CodexRuntimeSignatureDownloadLimits> | undefined,
): CodexRuntimeSignatureDownloadLimits {
  const limits = {
    ...DEFAULT_CODEX_RUNTIME_SIGNATURE_DOWNLOAD_LIMITS,
    ...overrides,
  }
  requireIntegerLimit(
    limits.maxSignatureBytes,
    1,
    MAX_CODEX_RUNTIME_SIGNATURE_BYTES,
    'maxSignatureBytes',
  )
  requireIntegerLimit(limits.maxRedirects, 0, 10, 'maxRedirects')
  requireIntegerLimit(limits.requestTimeoutMs, 1, 120_000, 'requestTimeoutMs')
  return limits
}

function requireIntegerLimit(
  value: number,
  minimum: number,
  maximum: number,
  field: string,
): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new CodexRuntimeArtifactError(
      'PACKAGE_INVALID',
      `Codex runtime signature ${field} must be an integer between ${minimum} and ${maximum}`,
    )
  }
}

async function downloadSignatureEnvelope(
  sourceUrl: string,
  limits: CodexRuntimeSignatureDownloadLimits,
  signal?: AbortSignal,
): Promise<{ content: Buffer; sourceUrl: string }> {
  assertRuntimeInstallNotAborted(signal)

  let url: URL
  try {
    url = new URL(sourceUrl)
  } catch (error) {
    throw new CodexRuntimeArtifactError(
      'DOWNLOAD_FAILED',
      'Codex runtime detached signature URL is invalid',
      { cause: error },
    )
  }

  if (url.protocol === 'file:') {
    return downloadFileSignature(url, limits.maxSignatureBytes, signal)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new CodexRuntimeArtifactError(
      'DOWNLOAD_FAILED',
      `Unsupported Codex runtime detached signature protocol: ${url.protocol}`,
    )
  }
  return downloadHttpSignature(url, limits, limits.maxRedirects, signal)
}

async function downloadFileSignature(
  url: URL,
  maxSignatureBytes: number,
  signal?: AbortSignal,
): Promise<{ content: Buffer; sourceUrl: string }> {
  let filePath: string
  try {
    filePath = fileURLToPath(url)
  } catch (error) {
    throw new CodexRuntimeArtifactError(
      'DOWNLOAD_FAILED',
      'Codex runtime detached signature file URL is invalid',
      { cause: error },
    )
  }

  const metadata = await stat(filePath).catch((error: unknown) => {
    throw new CodexRuntimeArtifactError(
      'DOWNLOAD_FAILED',
      'Codex runtime detached signature file is unavailable',
      { cause: error },
    )
  })
  if (!metadata.isFile()) {
    throw new CodexRuntimeArtifactError(
      'DOWNLOAD_FAILED',
      'Codex runtime detached signature source is not a regular file',
    )
  }
  assertSignatureSize(metadata.size, maxSignatureBytes)
  assertRuntimeInstallNotAborted(signal)

  const chunks: Buffer[] = []
  let receivedBytes = 0
  try {
    for await (const chunk of createReadStream(filePath, {
      highWaterMark: Math.min(maxSignatureBytes, 4 * 1024),
      signal,
    })) {
      assertRuntimeInstallNotAborted(signal)
      const buffer = chunk as Buffer
      receivedBytes += buffer.byteLength
      if (receivedBytes > maxSignatureBytes) {
        throw new CodexRuntimeArtifactError(
          'SIZE_LIMIT',
          'Codex runtime detached signature envelope is too large',
        )
      }
      chunks.push(buffer)
    }
  } catch (error) {
    if (signal?.aborted) throw runtimeInstallCancelled(error)
    if (error instanceof CodexRuntimeArtifactError) throw error
    throw new CodexRuntimeArtifactError(
      'DOWNLOAD_FAILED',
      'Codex runtime detached signature file could not be read',
      { cause: error },
    )
  }
  assertRuntimeInstallNotAborted(signal)
  return {
    content: Buffer.concat(chunks, receivedBytes),
    sourceUrl: url.toString(),
  }
}

function downloadHttpSignature(
  url: URL,
  limits: CodexRuntimeSignatureDownloadLimits,
  redirectsRemaining: number,
  signal?: AbortSignal,
): Promise<{ content: Buffer; sourceUrl: string }> {
  assertRuntimeInstallNotAborted(signal)

  return new Promise((resolve, reject) => {
    const get = url.protocol === 'http:' ? httpGet : httpsGet
    let settled = false
    let activeResponse: IncomingMessage | undefined
    let hardTimeout: ReturnType<typeof setTimeout> | undefined

    const cleanup = () => {
      signal?.removeEventListener('abort', abort)
      if (hardTimeout) clearTimeout(hardTimeout)
    }
    const rejectOnce = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      activeResponse?.destroy()
      request.destroy()
      reject(error)
    }
    const abort = () => rejectOnce(runtimeInstallCancelled())

    const request = get(url, (response) => {
      activeResponse = response
      if (settled) {
        response.destroy()
        return
      }
      response.setTimeout(limits.requestTimeoutMs, () => {
        rejectOnce(new CodexRuntimeArtifactError(
          'DOWNLOAD_FAILED',
          'Codex runtime detached signature response timed out',
        ))
      })
      const statusCode = response.statusCode ?? 0
      if (statusCode >= 300 && statusCode < 400) {
        const location = response.headers.location
        if (!location) {
          rejectOnce(new CodexRuntimeArtifactError(
            'DOWNLOAD_FAILED',
            'Codex runtime detached signature redirect is missing Location',
          ))
          return
        }
        if (redirectsRemaining <= 0) {
          rejectOnce(new CodexRuntimeArtifactError(
            'REDIRECT_LIMIT',
            'Codex runtime detached signature redirect limit exceeded',
          ))
          return
        }

        let nextUrl: URL
        try {
          nextUrl = new URL(location, url)
        } catch (error) {
          rejectOnce(new CodexRuntimeArtifactError(
            'DOWNLOAD_FAILED',
            'Codex runtime detached signature redirect URL is invalid',
            { cause: error },
          ))
          return
        }
        if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
          rejectOnce(new CodexRuntimeArtifactError(
            'DOWNLOAD_FAILED',
            'Codex runtime detached signature redirect protocol is unsupported',
          ))
          return
        }
        if (nextUrl.username || nextUrl.password || nextUrl.hash) {
          rejectOnce(new CodexRuntimeArtifactError(
            'DOWNLOAD_FAILED',
            'Codex runtime detached signature redirect URL is unsafe',
          ))
          return
        }
        if (url.protocol === 'https:' && nextUrl.protocol === 'http:') {
          rejectOnce(new CodexRuntimeArtifactError(
            'DOWNLOAD_FAILED',
            'Codex runtime detached signature redirect cannot downgrade HTTPS',
          ))
          return
        }

        settled = true
        cleanup()
        request.setTimeout(0)
        response.socket?.setTimeout(0)
        response.destroy()
        downloadHttpSignature(nextUrl, limits, redirectsRemaining - 1, signal).then(resolve, reject)
        return
      }

      if (statusCode < 200 || statusCode >= 300) {
        rejectOnce(new CodexRuntimeArtifactError(
          'DOWNLOAD_FAILED',
          `Codex runtime detached signature download failed with HTTP ${statusCode || '?'}`,
        ))
        return
      }

      let expectedSize: number | null
      try {
        expectedSize = readSignatureContentLength(response)
        if (expectedSize != null) assertSignatureSize(expectedSize, limits.maxSignatureBytes)
      } catch (error) {
        rejectOnce(error)
        return
      }

      const chunks: Buffer[] = []
      let receivedBytes = 0
      response.on('data', (chunk: Buffer | string) => {
        if (settled) return
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        receivedBytes += buffer.byteLength
        if (receivedBytes > limits.maxSignatureBytes) {
          response.destroy()
          rejectOnce(new CodexRuntimeArtifactError(
            'SIZE_LIMIT',
            'Codex runtime detached signature envelope is too large',
          ))
          return
        }
        chunks.push(buffer)
      })
      response.once('end', () => {
        if (settled) return
        if (expectedSize != null && receivedBytes !== expectedSize) {
          rejectOnce(new CodexRuntimeArtifactError(
            'DOWNLOAD_FAILED',
            'Codex runtime detached signature Content-Length does not match the response body',
          ))
          return
        }
        settled = true
        cleanup()
        request.setTimeout(0)
        response.socket?.setTimeout(0)
        resolve({ content: Buffer.concat(chunks, receivedBytes), sourceUrl: url.toString() })
      })
      response.once('aborted', () => {
        rejectOnce(new CodexRuntimeArtifactError(
          'DOWNLOAD_FAILED',
          'Codex runtime detached signature response was interrupted',
        ))
      })
      response.once('error', (error) => {
        if (signal?.aborted || isRuntimeInstallCancelled(error)) {
          rejectOnce(runtimeInstallCancelled(error))
          return
        }
        rejectOnce(new CodexRuntimeArtifactError(
          'DOWNLOAD_FAILED',
          'Codex runtime detached signature response failed',
          { cause: error },
        ))
      })
    })

    request.setTimeout(limits.requestTimeoutMs, () => {
      rejectOnce(new CodexRuntimeArtifactError(
        'DOWNLOAD_FAILED',
        'Codex runtime detached signature request timed out',
      ))
    })
    request.once('error', (error) => {
      if (signal?.aborted || isRuntimeInstallCancelled(error)) {
        rejectOnce(runtimeInstallCancelled(error))
        return
      }
      rejectOnce(new CodexRuntimeArtifactError(
        'DOWNLOAD_FAILED',
        'Codex runtime detached signature request failed',
        { cause: error },
      ))
    })
    hardTimeout = setTimeout(() => {
      rejectOnce(new CodexRuntimeArtifactError(
        'DOWNLOAD_FAILED',
        'Codex runtime detached signature request timed out',
      ))
    }, limits.requestTimeoutMs)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
  })
}

function readSignatureContentLength(response: IncomingMessage): number | null {
  const value = response.headers['content-length']
  if (value == null) return null
  if (Array.isArray(value) || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new CodexRuntimeArtifactError(
      'DOWNLOAD_FAILED',
      'Codex runtime detached signature Content-Length is invalid',
    )
  }
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed)) {
    throw new CodexRuntimeArtifactError(
      'DOWNLOAD_FAILED',
      'Codex runtime detached signature Content-Length is invalid',
    )
  }
  return parsed
}

function assertSignatureSize(size: number, maxSignatureBytes: number): void {
  if (size > maxSignatureBytes) {
    throw new CodexRuntimeArtifactError(
      'SIZE_LIMIT',
      'Codex runtime detached signature envelope is too large',
    )
  }
}

function assertExactKeys(
  value: Record<string, unknown>,
  expectedKeys: readonly string[],
  field: string,
): void {
  const actualKeys = Object.keys(value).sort()
  const sortedExpectedKeys = [...expectedKeys].sort()
  if (
    actualKeys.length !== sortedExpectedKeys.length ||
    actualKeys.some((key, index) => key !== sortedExpectedKeys[index])
  ) {
    throw signatureFormatError(`${field} has unexpected fields`)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function signatureFormatError(message: string, cause?: unknown): CodexRuntimeArtifactError {
  return new CodexRuntimeArtifactError(
    'PACKAGE_INVALID',
    message,
    cause === undefined ? undefined : { cause },
  )
}
