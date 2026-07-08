import { fileURLToPath } from 'node:url'

export const DEFAULT_PROMA_DEV_RENDERER_ORIGIN = 'http://localhost:5173'

export interface RendererNavigationPolicy {
  isDev: boolean
  devRendererOrigin?: string
  productionRendererFileUrl?: string
}

export interface WindowOpenPolicy extends RendererNavigationPolicy {
  referrerUrl?: string
}

export interface FrameNavigationInput {
  url: string
  isMainFrame: boolean
  currentFrameUrl?: string
  initiatorUrl?: string
}

export interface NavigationDecision {
  allow: boolean
  openExternal: boolean
}

export function decideRendererNavigation(url: string, policy: RendererNavigationPolicy): NavigationDecision {
  if (isPromaRendererUrl(url, policy)) {
    return { allow: true, openExternal: false }
  }

  return {
    allow: false,
    openExternal: shouldOpenBlockedUrlExternally(url, policy),
  }
}

export function decideWindowOpen(url: string, policy: WindowOpenPolicy): NavigationDecision {
  if (
    policy.referrerUrl &&
    isLoopbackHttpUrl(policy.referrerUrl) &&
    !isPromaRendererUrl(policy.referrerUrl, policy)
  ) {
    return { allow: false, openExternal: false }
  }

  return {
    allow: false,
    openExternal: shouldOpenBlockedUrlExternally(url, policy),
  }
}

export function decideFrameNavigation(input: FrameNavigationInput, policy: RendererNavigationPolicy): NavigationDecision {
  if (input.isMainFrame) {
    return decideRendererNavigation(input.url, policy)
  }

  if (isHostAppFrameUrl(input.currentFrameUrl, policy)) {
    return {
      allow: isSameHostAppFrameOrigin(input.url, input.currentFrameUrl, policy),
      openExternal: false,
    }
  }

  if (isHostAppFrameUrl(input.initiatorUrl, policy)) {
    return {
      allow: isSameHostAppFrameOrigin(input.url, input.initiatorUrl, policy),
      openExternal: false,
    }
  }

  return { allow: true, openExternal: false }
}

export function isPromaRendererUrl(url: string, policy: RendererNavigationPolicy): boolean {
  if (policy.isDev) {
    return isSameHttpOrigin(url, policy.devRendererOrigin ?? DEFAULT_PROMA_DEV_RENDERER_ORIGIN)
  }

  if (!policy.productionRendererFileUrl) return false
  return isSameFileDocument(url, policy.productionRendererFileUrl)
}

function shouldOpenBlockedUrlExternally(url: string, policy: RendererNavigationPolicy): boolean {
  return isHttpOrHttpsUrl(url) && !isPromaRendererUrl(url, policy) && !isLoopbackHttpUrl(url)
}

function isHostAppFrameUrl(url: string | undefined, policy: RendererNavigationPolicy): url is string {
  return Boolean(url && isLoopbackHttpUrl(url) && !isPromaRendererUrl(url, policy))
}

function isSameHostAppFrameOrigin(url: string, expectedUrl: string, policy: RendererNavigationPolicy): boolean {
  return isHostAppFrameUrl(url, policy) && getOrigin(url) === getOrigin(expectedUrl)
}

function isSameHttpOrigin(url: string, expectedOrigin: string): boolean {
  try {
    const parsedUrl = new URL(url)
    const parsedOrigin = new URL(expectedOrigin)
    return parsedUrl.origin === parsedOrigin.origin
  } catch {
    return false
  }
}

function getOrigin(url: string): string | null {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

function isSameFileDocument(url: string, expectedFileUrl: string): boolean {
  try {
    const parsedUrl = new URL(url)
    const parsedExpected = new URL(expectedFileUrl)
    if (parsedUrl.protocol !== 'file:' || parsedExpected.protocol !== 'file:') return false
    return fileURLToPath(parsedUrl) === fileURLToPath(parsedExpected)
  } catch {
    return false
  }
}

function isHttpOrHttpsUrl(url: string): boolean {
  try {
    const parsedUrl = new URL(url)
    return parsedUrl.protocol === 'http:' || parsedUrl.protocol === 'https:'
  } catch {
    return false
  }
}

function isLoopbackHttpUrl(url: string): boolean {
  try {
    const parsedUrl = new URL(url)
    if (parsedUrl.protocol !== 'http:') return false
    const hostname = parsedUrl.hostname.toLowerCase()
    return (
      hostname === 'localhost' ||
      hostname === '::1' ||
      hostname === '[::1]' ||
      hostname === '127.0.0.1' ||
      /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)
    )
  } catch {
    return false
  }
}
