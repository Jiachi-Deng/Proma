import { describe, expect, test } from 'bun:test'
import {
  AGENT_MSG_CACHE_MAX,
  setSessionPresentationItemsCache,
} from './agent-atoms'

type PresentationItems = NonNullable<
  Parameters<typeof setSessionPresentationItemsCache>[2]
>

describe('Agent Presentation items cache', () => {
  test('updating an existing session moves it to the LRU tail', () => {
    const firstItems: PresentationItems = []
    const updatedItems: PresentationItems = []
    const prev = new Map([
      ['session-a', firstItems],
      ['session-b', null],
    ])

    const next = setSessionPresentationItemsCache(
      prev,
      'session-a',
      updatedItems,
    )

    expect([...next.keys()]).toEqual(['session-b', 'session-a'])
    expect(next.get('session-a')).toBe(updatedItems)
  })

  test('evicts the oldest session when the cache exceeds its limit', () => {
    const prev = new Map(
      Array.from({ length: AGENT_MSG_CACHE_MAX }, (_, index) => [
        `session-${index}`,
        null,
      ] as const),
    )

    const next = setSessionPresentationItemsCache(prev, 'session-new', [])

    expect(next.size).toBe(AGENT_MSG_CACHE_MAX)
    expect(next.has('session-0')).toBeFalse()
    expect([...next.keys()].at(-1)).toBe('session-new')
  })

  test('keeps null as an explicit cache hit', () => {
    const next = setSessionPresentationItemsCache(new Map(), 'session-a', null)

    expect(next.has('session-a')).toBeTrue()
    expect(next.get('session-a')).toBeNull()
  })

  test('does not mutate the previous Map', () => {
    const originalItems: PresentationItems = []
    const prev = new Map([['session-a', originalItems]])

    const next = setSessionPresentationItemsCache(prev, 'session-a', null)

    expect(next).not.toBe(prev)
    expect(prev.get('session-a')).toBe(originalItems)
    expect([...prev.keys()]).toEqual(['session-a'])
  })
})
