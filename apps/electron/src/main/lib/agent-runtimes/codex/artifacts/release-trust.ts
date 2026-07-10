import type { CodexRuntimeTrustedPublicKeys } from './signature'

export const CODEX_RUNTIME_RELEASE_KEY_ID =
  'proma-codex-runtime-release-2026-07' as const

export const CODEX_RUNTIME_RELEASE_PUBLIC_KEY_FINGERPRINT_SHA256 =
  '43b58a4d555a5f39b59a3776ad6527a82a0a8f30cf47b1381765f58164ab2782' as const

export const CODEX_RUNTIME_RELEASE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEABXQWY62WxgfMjpAaVyQrubRVJD1xHexIDE5AMSwAVTQ=
-----END PUBLIC KEY-----
` as const

export const CODEX_RUNTIME_RELEASE_KEY_IDS: readonly string[] = Object.freeze([
  CODEX_RUNTIME_RELEASE_KEY_ID,
])

/**
 * Compiled trust anchor for Codex runtime releases. Remote catalogs may select
 * this keyId, but they cannot add or replace trusted keys.
 */
export const CODEX_RUNTIME_TRUSTED_PUBLIC_KEYS: CodexRuntimeTrustedPublicKeys =
  Object.freeze({
    [CODEX_RUNTIME_RELEASE_KEY_ID]: CODEX_RUNTIME_RELEASE_PUBLIC_KEY_PEM,
  })
