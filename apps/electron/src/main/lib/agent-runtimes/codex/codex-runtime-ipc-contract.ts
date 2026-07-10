import type {
  CodexRuntimeApiKeyLoginInput,
  CodexRuntimeBindSessionInput,
  CodexRuntimeInstallProgressPayload,
} from '@proma/shared'
import type { CodexRuntimeInstallProgress } from './artifacts'

const MAX_CODEX_API_KEY_LENGTH = 8 * 1024

export function toRendererInstallProgress(
  progress: CodexRuntimeInstallProgress,
): CodexRuntimeInstallProgressPayload {
  return {
    runtimeId: 'codex',
    stage: progress.stage,
    ...(progress.downloadedBytes === undefined
      ? {}
      : { downloadedBytes: progress.downloadedBytes }),
    ...(progress.totalBytes === undefined ? {} : { totalBytes: progress.totalBytes }),
    ...(progress.attempt === undefined ? {} : { attempt: progress.attempt }),
    ...(progress.attempts === undefined ? {} : { attempts: progress.attempts }),
  }
}

export function parseCodexRuntimeBindSessionInput(
  value: unknown,
): CodexRuntimeBindSessionInput {
  if (!isRecord(value)) throw new TypeError('Codex Runtime bind input 必须是对象')
  const keys = Object.keys(value)
  if (keys.length !== 2 || !keys.includes('sessionId') || !keys.includes('profileId')) {
    throw new TypeError('Codex Runtime bind input 字段无效')
  }
  return {
    sessionId: parseCodexRuntimeOpaqueId(value.sessionId, 'sessionId'),
    profileId: parseCodexRuntimeOpaqueId(value.profileId, 'profileId'),
  }
}

export function parseCodexRuntimeApiKeyLoginInput(
  value: unknown,
): CodexRuntimeApiKeyLoginInput {
  if (!isRecord(value)) throw new TypeError('Codex Runtime API Key input 必须是对象')
  const keys = Object.keys(value)
  if (keys.length !== 1 || keys[0] !== 'apiKey') {
    throw new TypeError('Codex Runtime API Key input 字段无效')
  }
  if (
    typeof value.apiKey !== 'string'
    || value.apiKey.length === 0
    || value.apiKey.length > MAX_CODEX_API_KEY_LENGTH
    || /[^\x21-\x7e]/.test(value.apiKey)
  ) {
    throw new TypeError('Codex Runtime API Key 无效')
  }
  return { apiKey: value.apiKey }
}

export function parseCodexRuntimeOpaqueId(value: unknown, label: string): string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > 256
    || value !== value.trim()
    || /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new TypeError(`Codex Runtime ${label} 无效`)
  }
  return value
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
