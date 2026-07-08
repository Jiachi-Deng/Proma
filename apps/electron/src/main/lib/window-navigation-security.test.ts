import { describe, expect, test } from 'bun:test'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import {
  decideRendererNavigation,
  decideWindowOpen,
  DEFAULT_PROMA_DEV_RENDERER_ORIGIN,
  isPromaRendererUrl,
} from './window-navigation-security'

const productionRendererFileUrl = pathToFileURL(join('/Applications', 'Proma.app', 'Contents', 'Resources', 'app.asar', 'renderer', 'index.html')).toString()

describe('isPromaRendererUrl', () => {
  test('Given dev renderer origin When URL matches origin Then allows path and query variations', () => {
    expect(isPromaRendererUrl('http://localhost:5173/?window=main', {
      isDev: true,
      devRendererOrigin: DEFAULT_PROMA_DEV_RENDERER_ORIGIN,
    })).toBe(true)
  })

  test('Given dev renderer origin When loopback module uses another port Then rejects it', () => {
    expect(isPromaRendererUrl('http://127.0.0.1:64343/', {
      isDev: true,
      devRendererOrigin: DEFAULT_PROMA_DEV_RENDERER_ORIGIN,
    })).toBe(false)
    expect(isPromaRendererUrl('http://localhost:4096/global/health', {
      isDev: true,
      devRendererOrigin: DEFAULT_PROMA_DEV_RENDERER_ORIGIN,
    })).toBe(false)
  })

  test('Given production renderer file When URL targets same document Then allows query and hash variations', () => {
    expect(isPromaRendererUrl(`${productionRendererFileUrl}?window=detached-preview#view`, {
      isDev: false,
      productionRendererFileUrl,
    })).toBe(true)
  })
})

describe('decideRendererNavigation', () => {
  test('Given Proma dev renderer navigation When checking policy Then allows it in-window', () => {
    expect(decideRendererNavigation('http://localhost:5173/settings', {
      isDev: true,
      devRendererOrigin: DEFAULT_PROMA_DEV_RENDERER_ORIGIN,
    })).toEqual({ allow: true, openExternal: false })
  })

  test('Given host app loopback navigation When checking policy Then denies without opening system browser', () => {
    expect(decideRendererNavigation('http://127.0.0.1:64343/workspace', {
      isDev: true,
      devRendererOrigin: DEFAULT_PROMA_DEV_RENDERER_ORIGIN,
    })).toEqual({ allow: false, openExternal: false })
  })

  test('Given external web navigation When checking policy Then denies in-window and opens externally', () => {
    expect(decideRendererNavigation('https://example.com/docs', {
      isDev: true,
      devRendererOrigin: DEFAULT_PROMA_DEV_RENDERER_ORIGIN,
    })).toEqual({ allow: false, openExternal: true })
  })
})

describe('decideWindowOpen', () => {
  test('Given external link from Proma renderer When checking policy Then opens externally', () => {
    expect(decideWindowOpen('https://example.com/docs', {
      isDev: true,
      devRendererOrigin: DEFAULT_PROMA_DEV_RENDERER_ORIGIN,
      referrerUrl: 'http://localhost:5173/',
    })).toEqual({ allow: false, openExternal: true })
  })

  test('Given popup from host app loopback frame When checking policy Then denies without opening externally', () => {
    expect(decideWindowOpen('https://example.com/docs', {
      isDev: true,
      devRendererOrigin: DEFAULT_PROMA_DEV_RENDERER_ORIGIN,
      referrerUrl: 'http://127.0.0.1:64343/',
    })).toEqual({ allow: false, openExternal: false })
  })
})
