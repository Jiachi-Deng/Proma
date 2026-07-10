import { describe, expect, test } from 'bun:test'
import { requireAcceptedHostInteractionResponse } from './HostInteractionBannerContainer'

describe('HostInteractionBannerContainer response claim', () => {
  test('accepts only an explicitly claimed Host response', () => {
    expect(() => requireAcceptedHostInteractionResponse({ accepted: true })).not.toThrow()
    expect(() => requireAcceptedHostInteractionResponse({ accepted: false }))
      .toThrow('no longer pending')
  })
})
