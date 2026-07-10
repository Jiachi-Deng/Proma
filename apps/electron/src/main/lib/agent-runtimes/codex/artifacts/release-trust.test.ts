import { describe, expect, test } from 'bun:test'
import { createHash, createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  CODEX_RUNTIME_RELEASE_KEY_ID,
  CODEX_RUNTIME_RELEASE_KEY_IDS,
  CODEX_RUNTIME_RELEASE_PUBLIC_KEY_FINGERPRINT_SHA256,
  CODEX_RUNTIME_RELEASE_PUBLIC_KEY_PEM,
  CODEX_RUNTIME_TRUSTED_PUBLIC_KEYS,
} from './release-trust'

describe('Codex runtime release trust', () => {
  test('pins one valid Ed25519 public key with the expected fingerprint', () => {
    const publicKey = createPublicKey(CODEX_RUNTIME_RELEASE_PUBLIC_KEY_PEM)
    expect(publicKey.type).toBe('public')
    expect(publicKey.asymmetricKeyType).toBe('ed25519')
    expect(createHash('sha256')
      .update(publicKey.export({ type: 'spki', format: 'der' }))
      .digest('hex'))
      .toBe(CODEX_RUNTIME_RELEASE_PUBLIC_KEY_FINGERPRINT_SHA256)
    expect(CODEX_RUNTIME_TRUSTED_PUBLIC_KEYS).toEqual({
      [CODEX_RUNTIME_RELEASE_KEY_ID]: CODEX_RUNTIME_RELEASE_PUBLIC_KEY_PEM,
    })
    expect(CODEX_RUNTIME_RELEASE_KEY_IDS).toEqual([CODEX_RUNTIME_RELEASE_KEY_ID])
    expect(Object.isFrozen(CODEX_RUNTIME_RELEASE_KEY_IDS)).toBe(true)
    expect(Object.isFrozen(CODEX_RUNTIME_TRUSTED_PUBLIC_KEYS)).toBe(true)
  })

  test('does not contain a private key', () => {
    const source = readFileSync(new URL('./release-trust.ts', import.meta.url), 'utf-8')
    expect(source).not.toContain('BEGIN PRIVATE KEY')
  })
})
