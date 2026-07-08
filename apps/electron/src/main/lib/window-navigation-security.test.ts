import { describe, expect, test } from 'bun:test'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import {
  decideFrameNavigation,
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

describe('decideFrameNavigation', () => {
  test('Given main frame navigation When checking policy Then reuses renderer navigation decision', () => {
    expect(decideFrameNavigation({
      url: 'https://example.com/docs',
      isMainFrame: true,
    }, {
      isDev: true,
      devRendererOrigin: DEFAULT_PROMA_DEV_RENDERER_ORIGIN,
    })).toEqual({ allow: false, openExternal: true })
  })

  test('Given host app frame self navigation When target stays on same origin Then allows it', () => {
    expect(decideFrameNavigation({
      url: 'http://127.0.0.1:64343/project/1',
      isMainFrame: false,
      currentFrameUrl: 'http://127.0.0.1:64343/',
    }, {
      isDev: true,
      devRendererOrigin: DEFAULT_PROMA_DEV_RENDERER_ORIGIN,
    })).toEqual({ allow: true, openExternal: false })
  })

  test('Given host app frame navigation When target is external Then denies without opening externally', () => {
    expect(decideFrameNavigation({
      url: 'https://example.com/docs',
      isMainFrame: false,
      currentFrameUrl: 'http://127.0.0.1:64343/',
    }, {
      isDev: true,
      devRendererOrigin: DEFAULT_PROMA_DEV_RENDERER_ORIGIN,
    })).toEqual({ allow: false, openExternal: false })
  })

  test('Given host app frame navigation When target is Proma dev renderer Then denies it', () => {
    expect(decideFrameNavigation({
      url: 'http://localhost:5173/settings',
      isMainFrame: false,
      currentFrameUrl: 'http://127.0.0.1:64343/',
    }, {
      isDev: true,
      devRendererOrigin: DEFAULT_PROMA_DEV_RENDERER_ORIGIN,
    })).toEqual({ allow: false, openExternal: false })
  })

  test('Given host app frame navigation When target is another loopback origin Then denies it', () => {
    expect(decideFrameNavigation({
      url: 'http://127.0.0.1:4096/',
      isMainFrame: false,
      currentFrameUrl: 'http://127.0.0.1:64343/',
    }, {
      isDev: true,
      devRendererOrigin: DEFAULT_PROMA_DEV_RENDERER_ORIGIN,
    })).toEqual({ allow: false, openExternal: false })
  })

  test('Given host app initiated child frame navigation When target stays on initiator origin Then allows it', () => {
    expect(decideFrameNavigation({
      url: 'http://127.0.0.1:64343/embed',
      isMainFrame: false,
      currentFrameUrl: 'about:blank',
      initiatorUrl: 'http://127.0.0.1:64343/',
    }, {
      isDev: true,
      devRendererOrigin: DEFAULT_PROMA_DEV_RENDERER_ORIGIN,
    })).toEqual({ allow: true, openExternal: false })
  })

  test('Given non-host iframe navigation When checking policy Then leaves existing embeds alone', () => {
    expect(decideFrameNavigation({
      url: 'https://www.youtube.com/embed/demo',
      isMainFrame: false,
      currentFrameUrl: 'https://www.youtube.com/embed/old',
      initiatorUrl: 'http://localhost:5173/settings',
    }, {
      isDev: true,
      devRendererOrigin: DEFAULT_PROMA_DEV_RENDERER_ORIGIN,
    })).toEqual({ allow: true, openExternal: false })
  })
})
