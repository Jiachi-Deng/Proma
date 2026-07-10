export type CodexRuntimeArtifactErrorCode =
  | 'CANCELLED'
  | 'DOWNLOAD_FAILED'
  | 'REDIRECT_LIMIT'
  | 'SIZE_LIMIT'
  | 'SIZE_MISMATCH'
  | 'HASH_MISMATCH'
  | 'UNSAFE_ARCHIVE'
  | 'PACKAGE_INVALID'
  | 'VERSION_MISMATCH'
  | 'STATE_INVALID'
  | 'ACTIVATION_FAILED'
  | 'ROLLBACK_UNAVAILABLE'

export class CodexRuntimeArtifactError extends Error {
  readonly code: CodexRuntimeArtifactErrorCode
  readonly retryable: boolean

  constructor(
    code: CodexRuntimeArtifactErrorCode,
    message: string,
    options: { cause?: unknown; retryable?: boolean } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'CodexRuntimeArtifactError'
    this.code = code
    this.retryable = options.retryable ?? false
  }
}

export function assertRuntimeInstallNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw runtimeInstallCancelled()
}

export function runtimeInstallCancelled(cause?: unknown): CodexRuntimeArtifactError {
  return new CodexRuntimeArtifactError('CANCELLED', 'Codex runtime installation was cancelled', { cause })
}

export function isRuntimeInstallCancelled(error: unknown): boolean {
  return error instanceof CodexRuntimeArtifactError && error.code === 'CANCELLED'
}
