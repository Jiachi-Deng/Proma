import { describe, expect, test } from 'bun:test'
import { openScienceAdapter } from './openscience'

describe('openScienceAdapter', () => {
  test('Given localhost readiness URL When parsing Then preserves localhost for embedded UI', () => {
    const runtime = openScienceAdapter.parseReadiness({
      stream: 'stdout',
      line: 'openscience server listening on http://localhost:4096',
    }, {} as never)

    expect(runtime).toMatchObject({
      url: 'http://localhost:4096',
      port: 4096,
    })
  })
})
