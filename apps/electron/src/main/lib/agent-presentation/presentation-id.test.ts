import { describe, expect, test } from 'bun:test'
import { createAgentPresentationId } from './presentation-id'

describe('createAgentPresentationId', () => {
  test('is deterministic, opaque, and sensitive to ordered segment boundaries', () => {
    const parts = ['codex-app-server', 'session-1', 'run-1', 'item-1', 'message']
    const first = createAgentPresentationId(parts)
    const second = createAgentPresentationId([...parts])

    expect(first).toBe(second)
    expect(first).toMatch(/^presentation-[0-9a-f]{32}$/)
    expect(first).not.toContain('session-1')
    expect(createAgentPresentationId(['ab', 'c'])).not.toBe(
      createAgentPresentationId(['a', 'bc']),
    )
    expect(createAgentPresentationId([...parts].reverse())).not.toBe(first)
  })

  test('accepts well-formed Unicode without reflecting it in the result', () => {
    const id = createAgentPresentationId(['claude-sdk', 'session-1', '推理'])
    expect(id).toMatch(/^presentation-[0-9a-f]{32}$/)
    expect(id).not.toContain('推理')
  })

  test('rejects malformed, sparse, augmented, proxied, and accessor arrays', () => {
    const sparse = Array(1) as string[]
    const augmented = ['one'] as string[] & { secret?: string }
    augmented.secret = 'must-not-be-read'
    let getterCalls = 0
    const accessor = ['one']
    Object.defineProperty(accessor, '0', {
      enumerable: true,
      get() {
        getterCalls += 1
        return 'secret'
      },
    })

    for (const value of [
      [],
      Array.from({ length: 17 }, (_, index) => `part-${index}`),
      sparse,
      augmented,
      new Proxy(['one'], {}),
      accessor,
      [''],
      [' padded '],
      ['line\nbreak'],
      ['bad\ud800'],
      ['x'.repeat(4_097)],
    ]) {
      expect(() => createAgentPresentationId(value)).toThrow(TypeError)
    }
    expect(getterCalls).toBe(0)
  })
})
