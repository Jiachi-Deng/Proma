import { describe, expect, test } from 'bun:test'
import {
  HOST_APP_IFRAME_REFERRER_POLICY,
  HOST_APP_IFRAME_SANDBOX,
} from './HostAppsView'

describe('Host App iframe isolation policy', () => {
  test('given embedded workspace iframe when policy is applied then it keeps narrow sandbox permissions', () => {
    const permissions = new Set(HOST_APP_IFRAME_SANDBOX.split(/\s+/).filter(Boolean))

    expect(permissions).toEqual(new Set([
      'allow-forms',
      'allow-same-origin',
      'allow-scripts',
    ]))
    expect(permissions.has('allow-popups')).toBe(false)
    expect(permissions.has('allow-popups-to-escape-sandbox')).toBe(false)
    expect(permissions.has('allow-top-navigation')).toBe(false)
    expect(permissions.has('allow-top-navigation-by-user-activation')).toBe(false)
    expect(permissions.has('allow-downloads')).toBe(false)
  })

  test('given embedded workspace iframe when policy is applied then it does not send host referrer', () => {
    expect(HOST_APP_IFRAME_REFERRER_POLICY).toBe('no-referrer')
  })
})
