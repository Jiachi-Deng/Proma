import { describe, expect, test } from 'bun:test'
import { createHash, createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import {
  HOST_APP_RELEASE_KEY_ID,
  HOST_APP_RELEASE_KEY_IDS,
  HOST_APP_RELEASE_PUBLIC_KEY_FINGERPRINT_SHA256,
  HOST_APP_RELEASE_PUBLIC_KEY_PEM,
  HOST_APP_RELEASE_TRUSTED_PUBLIC_KEYS,
} from './release-trust'

describe('Host App release trust', () => {
  test('pins one immutable Ed25519 public key', () => {
    const key = createPublicKey(HOST_APP_RELEASE_PUBLIC_KEY_PEM)
    expect(key.asymmetricKeyType).toBe('ed25519')
    expect(createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex'))
      .toBe(HOST_APP_RELEASE_PUBLIC_KEY_FINGERPRINT_SHA256)
    expect(HOST_APP_RELEASE_KEY_IDS).toEqual([HOST_APP_RELEASE_KEY_ID])
    expect(HOST_APP_RELEASE_TRUSTED_PUBLIC_KEYS).toEqual({ [HOST_APP_RELEASE_KEY_ID]: HOST_APP_RELEASE_PUBLIC_KEY_PEM })
    expect(Object.isFrozen(HOST_APP_RELEASE_KEY_IDS)).toBe(true)
    expect(Object.isFrozen(HOST_APP_RELEASE_TRUSTED_PUBLIC_KEYS)).toBe(true)
  })

  test('contains no private key material', () => {
    expect(readFileSync(new URL('./release-trust.ts', import.meta.url), 'utf-8')).not.toContain('BEGIN PRIVATE KEY')
  })
})
