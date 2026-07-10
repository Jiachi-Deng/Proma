import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { rm, stat } from 'node:fs/promises'
import { get as httpGet, type IncomingMessage } from 'node:http'
import { get as httpsGet } from 'node:https'
import { Transform, type Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import {
  MAX_CODEX_RUNTIME_ARCHIVE_BYTES,
  type RuntimeArtifactCatalogEntry,
} from './catalog'
import {
  assertRuntimeInstallNotAborted,
  CodexRuntimeArtifactError,
  isRuntimeInstallCancelled,
  runtimeInstallCancelled,
} from './errors'

export interface RuntimeArtifactDownloadLimits {
  maxArchiveBytes: number
  maxRedirects: number
  maxAttemptsPerHttpUrl: number
  retryDelayMs: number
  requestTimeoutMs: number
}

export interface RuntimeArtifactDownloadProgress {
  downloadedBytes: number
  totalBytes: number
  sourceUrl: string
  attempt: number
  attempts: number
}

export interface DownloadRuntimeArtifactOptions {
  artifact: RuntimeArtifactCatalogEntry
  destinationPath: string
  signal?: AbortSignal
  limits?: Partial<RuntimeArtifactDownloadLimits>
  onProgress?: (progress: RuntimeArtifactDownloadProgress) => void
  onVerifying?: () => void
}

export interface DownloadedRuntimeArtifact {
  sourceUrl: string
  sha256: string
  sizeBytes: number
}

export const DEFAULT_RUNTIME_ARTIFACT_DOWNLOAD_LIMITS: Readonly<RuntimeArtifactDownloadLimits> = Object.freeze({
  maxArchiveBytes: MAX_CODEX_RUNTIME_ARCHIVE_BYTES,
  maxRedirects: 5,
  maxAttemptsPerHttpUrl: 3,
  retryDelayMs: 250,
  requestTimeoutMs: 30_000,
})

export async function downloadRuntimeArtifact(
  options: DownloadRuntimeArtifactOptions,
): Promise<DownloadedRuntimeArtifact> {
  const limits = resolveLimits(options.limits)
  if (options.artifact.sizeBytes > limits.maxArchiveBytes) {
    throw new CodexRuntimeArtifactError('SIZE_LIMIT', 'Codex runtime archive exceeds the configured size limit')
  }
  assertRuntimeInstallNotAborted(options.signal)

  const urls = [options.artifact.archiveUrl, options.artifact.fallbackUrl]
    .filter((url): url is string => Boolean(url))
  let lastError: unknown

  for (const sourceUrl of urls) {
    const attempts = isHttpUrl(sourceUrl) ? limits.maxAttemptsPerHttpUrl : 1
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      await rm(options.destinationPath, { force: true }).catch(() => undefined)
      try {
        const finalUrl = await downloadFromUrl({
          sourceUrl,
          destinationPath: options.destinationPath,
          expectedSizeBytes: options.artifact.sizeBytes,
          attempt,
          attempts,
          limits,
          signal: options.signal,
          onProgress: options.onProgress,
        })
        options.onVerifying?.()
        const sha256 = await computeSha256(options.destinationPath, options.signal)
        if (sha256 !== options.artifact.sha256) {
          throw new CodexRuntimeArtifactError(
            'HASH_MISMATCH',
            `Codex runtime archive SHA-256 mismatch: expected ${options.artifact.sha256}, actual ${sha256}`,
          )
        }
        return {
          sourceUrl: finalUrl,
          sha256,
          sizeBytes: (await stat(options.destinationPath)).size,
        }
      } catch (error) {
        lastError = error
        await rm(options.destinationPath, { force: true }).catch(() => undefined)
        if (isRuntimeInstallCancelled(error)) throw error
        if (!isRetryableDownloadError(error) || attempt === attempts) break
        await sleepWithAbort(limits.retryDelayMs * attempt, options.signal)
      }
    }
  }

  if (lastError instanceof Error) throw lastError
  throw new CodexRuntimeArtifactError('DOWNLOAD_FAILED', 'Codex runtime archive download failed')
}

interface DownloadFromUrlOptions {
  sourceUrl: string
  destinationPath: string
  expectedSizeBytes: number
  attempt: number
  attempts: number
  limits: RuntimeArtifactDownloadLimits
  signal?: AbortSignal
  onProgress?: (progress: RuntimeArtifactDownloadProgress) => void
}

async function downloadFromUrl(options: DownloadFromUrlOptions): Promise<string> {
  assertRuntimeInstallNotAborted(options.signal)
  const parsed = new URL(options.sourceUrl)

  if (parsed.protocol === 'file:') {
    const sourcePath = fileURLToPath(parsed)
    const sourceStats = await stat(sourcePath).catch((error: unknown) => {
      throw new CodexRuntimeArtifactError('DOWNLOAD_FAILED', 'Codex runtime file source is unavailable', {
        cause: error,
      })
    })
    assertExpectedSize(sourceStats.size, options.expectedSizeBytes, options.limits.maxArchiveBytes)
    await writeReadableToFile(createReadStream(sourcePath), parsed.toString(), options)
    return parsed.toString()
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new CodexRuntimeArtifactError(
      'DOWNLOAD_FAILED',
      `Unsupported Codex runtime archive protocol: ${parsed.protocol}`,
    )
  }

  const { response, finalUrl } = await openHttpResponse(
    parsed,
    options.limits.maxRedirects,
    options.limits.requestTimeoutMs,
    options.signal,
  )
  const contentLength = readContentLength(response)
  if (contentLength != null) {
    assertExpectedSize(contentLength, options.expectedSizeBytes, options.limits.maxArchiveBytes)
  }
  await writeReadableToFile(response, finalUrl, options)
  return finalUrl
}

async function writeReadableToFile(
  readable: Readable,
  sourceUrl: string,
  options: DownloadFromUrlOptions,
): Promise<void> {
  let downloadedBytes = 0
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      downloadedBytes += chunk.byteLength
      if (downloadedBytes > options.limits.maxArchiveBytes) {
        callback(new CodexRuntimeArtifactError('SIZE_LIMIT', 'Codex runtime archive is too large'))
        return
      }
      if (downloadedBytes > options.expectedSizeBytes) {
        callback(new CodexRuntimeArtifactError(
          'SIZE_MISMATCH',
          `Codex runtime archive size mismatch: expected ${options.expectedSizeBytes}, received more data`,
        ))
        return
      }
      options.onProgress?.({
        downloadedBytes,
        totalBytes: options.expectedSizeBytes,
        sourceUrl,
        attempt: options.attempt,
        attempts: options.attempts,
      })
      callback(null, chunk)
    },
  })

  try {
    await pipeline(
      readable,
      meter,
      createWriteStream(options.destinationPath, { flags: 'wx', mode: 0o600 }),
      { signal: options.signal },
    )
  } catch (error) {
    if (options.signal?.aborted) throw runtimeInstallCancelled(error)
    if (error instanceof CodexRuntimeArtifactError) throw error
    throw new CodexRuntimeArtifactError('DOWNLOAD_FAILED', 'Codex runtime archive download failed', {
      cause: error,
      retryable: true,
    })
  }

  assertExpectedSize(downloadedBytes, options.expectedSizeBytes, options.limits.maxArchiveBytes)
  options.onProgress?.({
    downloadedBytes,
    totalBytes: options.expectedSizeBytes,
    sourceUrl,
    attempt: options.attempt,
    attempts: options.attempts,
  })
}

function openHttpResponse(
  url: URL,
  redirectsRemaining: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ response: IncomingMessage; finalUrl: string }> {
  return new Promise((resolve, reject) => {
    assertRuntimeInstallNotAborted(signal)
    const get = url.protocol === 'http:' ? httpGet : httpsGet
    let settled = false

    const cleanup = () => signal?.removeEventListener('abort', abort)
    const rejectOnce = (error: unknown) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const abort = () => {
      request.destroy(runtimeInstallCancelled())
      rejectOnce(runtimeInstallCancelled())
    }

    const request = get(url, (response) => {
      if (settled) {
        response.resume()
        return
      }
      const statusCode = response.statusCode ?? 0
      if (statusCode >= 300 && statusCode < 400) {
        const location = response.headers.location
        response.resume()
        if (!location) {
          rejectOnce(new CodexRuntimeArtifactError('DOWNLOAD_FAILED', 'Runtime archive redirect is missing Location'))
          return
        }
        if (redirectsRemaining <= 0) {
          rejectOnce(new CodexRuntimeArtifactError('REDIRECT_LIMIT', 'Runtime archive redirect limit exceeded'))
          return
        }

        let nextUrl: URL
        try {
          nextUrl = new URL(location, url)
        } catch (error) {
          rejectOnce(new CodexRuntimeArtifactError('DOWNLOAD_FAILED', 'Runtime archive redirect URL is invalid', {
            cause: error,
          }))
          return
        }
        if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
          rejectOnce(new CodexRuntimeArtifactError('DOWNLOAD_FAILED', 'Runtime archive redirect protocol is unsupported'))
          return
        }
        if (url.protocol === 'https:' && nextUrl.protocol === 'http:') {
          rejectOnce(new CodexRuntimeArtifactError('DOWNLOAD_FAILED', 'Runtime archive redirect cannot downgrade HTTPS'))
          return
        }

        settled = true
        cleanup()
        openHttpResponse(nextUrl, redirectsRemaining - 1, timeoutMs, signal).then(resolve, reject)
        return
      }

      if (statusCode < 200 || statusCode >= 300) {
        response.resume()
        rejectOnce(new CodexRuntimeArtifactError(
          'DOWNLOAD_FAILED',
          `Codex runtime archive download failed with HTTP ${statusCode || '?'}`,
          { retryable: statusCode === 408 || statusCode === 429 || statusCode >= 500 },
        ))
        return
      }

      settled = true
      cleanup()
      resolve({ response, finalUrl: url.toString() })
    })

    signal?.addEventListener('abort', abort, { once: true })
    request.setTimeout(timeoutMs, () => {
      const error = new CodexRuntimeArtifactError('DOWNLOAD_FAILED', 'Codex runtime archive request timed out', {
        retryable: true,
      })
      request.destroy(error)
      rejectOnce(error)
    })
    request.once('error', (error) => {
      if (isRuntimeInstallCancelled(error) || signal?.aborted) {
        rejectOnce(runtimeInstallCancelled(error))
        return
      }
      rejectOnce(new CodexRuntimeArtifactError('DOWNLOAD_FAILED', 'Codex runtime archive request failed', {
        cause: error,
        retryable: isRetryableNetworkError(error),
      }))
    })
  })
}

function readContentLength(response: IncomingMessage): number | null {
  const value = response.headers['content-length']
  if (value == null) return null
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    response.resume()
    throw new CodexRuntimeArtifactError('SIZE_MISMATCH', 'Runtime archive Content-Length is invalid')
  }
  return parsed
}

function assertExpectedSize(actual: number, expected: number, max: number): void {
  if (actual > max) {
    throw new CodexRuntimeArtifactError('SIZE_LIMIT', 'Codex runtime archive is too large')
  }
  if (actual !== expected) {
    throw new CodexRuntimeArtifactError(
      'SIZE_MISMATCH',
      `Codex runtime archive size mismatch: expected ${expected}, actual ${actual}`,
    )
  }
}

async function computeSha256(filePath: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  try {
    for await (const chunk of createReadStream(filePath)) {
      assertRuntimeInstallNotAborted(signal)
      hash.update(chunk as Buffer)
    }
  } catch (error) {
    if (signal?.aborted) throw runtimeInstallCancelled(error)
    throw error
  }
  return hash.digest('hex')
}

function isHttpUrl(value: string): boolean {
  const protocol = new URL(value).protocol
  return protocol === 'http:' || protocol === 'https:'
}

function isRetryableDownloadError(error: unknown): boolean {
  return error instanceof CodexRuntimeArtifactError && error.retryable
}

function isRetryableNetworkError(error: NodeJS.ErrnoException): boolean {
  return new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN'])
    .has(error.code ?? '')
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  assertRuntimeInstallNotAborted(signal)
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup()
      resolve()
    }, ms)
    const abort = () => {
      clearTimeout(timeout)
      cleanup()
      reject(runtimeInstallCancelled())
    }
    const cleanup = () => signal?.removeEventListener('abort', abort)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

function resolveLimits(
  overrides: Partial<RuntimeArtifactDownloadLimits> | undefined,
): RuntimeArtifactDownloadLimits {
  const limits = { ...DEFAULT_RUNTIME_ARTIFACT_DOWNLOAD_LIMITS, ...overrides }
  requireIntegerInRange(limits.maxArchiveBytes, 1, MAX_CODEX_RUNTIME_ARCHIVE_BYTES, 'maxArchiveBytes')
  requireIntegerInRange(limits.maxRedirects, 0, 10, 'maxRedirects')
  requireIntegerInRange(limits.maxAttemptsPerHttpUrl, 1, 5, 'maxAttemptsPerHttpUrl')
  requireIntegerInRange(limits.retryDelayMs, 0, 60_000, 'retryDelayMs')
  requireIntegerInRange(limits.requestTimeoutMs, 1, 300_000, 'requestTimeoutMs')
  return limits
}

function requireIntegerInRange(value: number, min: number, max: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${field} must be an integer between ${min} and ${max}`)
  }
}
