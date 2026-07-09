import { normalizeAnthropicBaseUrlForSdk } from '@proma/core'

const DEFAULT_ANTHROPIC_BASE_URL = 'https://api.anthropic.com'

export type ClaudeRuntimeAuthMode = 'api-key' | 'bearer' | 'bearer-with-user-agent'

interface ClaudeRuntimeEnvInputBase {
  env: Readonly<Record<string, string | undefined>>
  apiKey: string
  baseUrl?: string
  customHeaders?: string
}

export type ClaudeRuntimeEnvInput =
  | (ClaudeRuntimeEnvInputBase & {
      authMode: 'api-key' | 'bearer'
    })
  | (ClaudeRuntimeEnvInputBase & {
      authMode: 'bearer-with-user-agent'
      customHeaders: string
    })

/**
 * Builds an isolated Claude SDK environment without mutating the source env.
 */
export function buildClaudeRuntimeEnv(
  input: ClaudeRuntimeEnvInput,
): Record<string, string | undefined> {
  const runtimeEnv: Record<string, string | undefined> = {}

  for (const [key, value] of Object.entries(input.env)) {
    if (!key.startsWith('ANTHROPIC_')) {
      runtimeEnv[key] = value
    }
  }

  if (input.authMode === 'api-key') {
    runtimeEnv.ANTHROPIC_API_KEY = input.apiKey
  } else {
    runtimeEnv.ANTHROPIC_AUTH_TOKEN = input.apiKey
  }

  if (input.customHeaders !== undefined) {
    runtimeEnv.ANTHROPIC_CUSTOM_HEADERS = input.customHeaders
  }

  if (input.baseUrl && input.baseUrl !== DEFAULT_ANTHROPIC_BASE_URL) {
    runtimeEnv.ANTHROPIC_BASE_URL = normalizeAnthropicBaseUrlForSdk(input.baseUrl)
  }

  return runtimeEnv
}
