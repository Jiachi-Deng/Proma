export const HOST_APP_RELEASE_KEY_ID = 'proma-host-app-release-2026-07' as const

export const HOST_APP_RELEASE_PUBLIC_KEY_FINGERPRINT_SHA256 =
  'c443efa3be3c0eace2775081983caab80bbeec1814d6370cecc4124df7b446ad' as const

export const HOST_APP_RELEASE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAVPtqoKNNoDLPZ+Y5ZVmQjjUKaHt1m1g0Aen94wSlwwQ=
-----END PUBLIC KEY-----
` as const

export const HOST_APP_RELEASE_KEY_IDS: readonly string[] = Object.freeze([
  HOST_APP_RELEASE_KEY_ID,
])

export const HOST_APP_RELEASE_TRUSTED_PUBLIC_KEYS: Readonly<Record<string, string>> =
  Object.freeze({
    [HOST_APP_RELEASE_KEY_ID]: HOST_APP_RELEASE_PUBLIC_KEY_PEM,
  })
