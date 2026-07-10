import { describe, expect, test } from 'bun:test'
import type {
  BrowserWindow,
  IpcMainInvokeEvent,
  WebContents,
  WebFrameMain,
} from 'electron'
import {
  isTrustedAgentHostInteractionSender,
  type GetAgentHostInteractionMainWindow,
} from './agent-host-interaction-trust'

interface FakeFrameOptions {
  readonly destroyed?: boolean
  readonly url?: string
}

interface FakeWebContentsOptions {
  readonly destroyed?: boolean
  readonly frame?: WebFrameMain
  readonly url?: string
}

interface FakeWindowOptions {
  readonly destroyed?: boolean
  readonly webContents?: WebContents
}

function createFrame(options: FakeFrameOptions = {}): WebFrameMain {
  return {
    isDestroyed: () => options.destroyed ?? false,
    url: options.url ?? 'proma://main',
  } as unknown as WebFrameMain
}

function createWebContents(options: FakeWebContentsOptions = {}): WebContents {
  return {
    isDestroyed: () => options.destroyed ?? false,
    mainFrame: options.frame ?? createFrame({ url: options.url }),
    getURL: () => options.url ?? 'proma://main',
  } as unknown as WebContents
}

function createWindow(options: FakeWindowOptions = {}): BrowserWindow {
  return {
    isDestroyed: () => options.destroyed ?? false,
    webContents: options.webContents ?? createWebContents(),
  } as unknown as BrowserWindow
}

function createEvent(sender: WebContents, senderFrame: WebFrameMain | null): IpcMainInvokeEvent {
  return { sender, senderFrame } as unknown as IpcMainInvokeEvent
}

function createTrustedHarness(): {
  readonly event: IpcMainInvokeEvent
  readonly getMainWindow: GetAgentHostInteractionMainWindow
  readonly mainWindow: BrowserWindow
  readonly sender: WebContents
  readonly mainFrame: WebFrameMain
} {
  const mainFrame = createFrame()
  const sender = createWebContents({ frame: mainFrame })
  const mainWindow = createWindow({ webContents: sender })
  return {
    event: createEvent(sender, mainFrame),
    getMainWindow: () => mainWindow,
    mainWindow,
    sender,
    mainFrame,
  }
}

function defineThrowingGetter(target: object, property: string, message: string): void {
  Object.defineProperty(target, property, {
    configurable: true,
    get() {
      throw new Error(message)
    },
  })
}

describe('Agent Host interaction trusted sender', () => {
  test('accepts only the current live main window webContents and main frame', () => {
    const harness = createTrustedHarness()

    expect(isTrustedAgentHostInteractionSender(
      harness.event,
      harness.getMainWindow,
    )).toBe(true)
  })

  test('rejects missing or destroyed main-window state', () => {
    const harness = createTrustedHarness()

    expect(isTrustedAgentHostInteractionSender(harness.event, () => null)).toBe(false)
    expect(isTrustedAgentHostInteractionSender(harness.event, () => undefined)).toBe(false)
    expect(isTrustedAgentHostInteractionSender(
      harness.event,
      () => createWindow({ destroyed: true, webContents: harness.sender }),
    )).toBe(false)
    expect(isTrustedAgentHostInteractionSender(
      harness.event,
      () => createWindow({
        webContents: createWebContents({ destroyed: true, frame: harness.mainFrame }),
      }),
    )).toBe(false)
  })

  test('rejects destroyed sender and main-frame identities', () => {
    const destroyedFrame = createFrame({ destroyed: true })
    const senderWithDestroyedFrame = createWebContents({ frame: destroyedFrame })
    const destroyedSender = createWebContents({ destroyed: true })

    expect(isTrustedAgentHostInteractionSender(
      createEvent(destroyedSender, destroyedSender.mainFrame),
      () => createWindow({ webContents: destroyedSender }),
    )).toBe(false)
    expect(isTrustedAgentHostInteractionSender(
      createEvent(senderWithDestroyedFrame, destroyedFrame),
      () => createWindow({ webContents: senderWithDestroyedFrame }),
    )).toBe(false)
  })

  test('rejects quick-task, voice, detached, and same-URL sender impostors', () => {
    const harness = createTrustedHarness()

    for (const label of ['quick-task', 'voice', 'detached', 'same-url']) {
      const impostorFrame = createFrame({ url: 'proma://main' })
      const impostor = createWebContents({ frame: impostorFrame, url: 'proma://main' })
      Object.assign(impostor as unknown as Record<string, unknown>, { label })

      expect(isTrustedAgentHostInteractionSender(
        createEvent(impostor, impostorFrame),
        harness.getMainWindow,
      )).toBe(false)
    }
  })

  test('rejects an iframe even when its sender is the current main webContents', () => {
    const harness = createTrustedHarness()
    const iframe = createFrame({ url: 'proma://main' })

    expect(isTrustedAgentHostInteractionSender(
      createEvent(harness.sender, iframe),
      harness.getMainWindow,
    )).toBe(false)
    expect(isTrustedAgentHostInteractionSender(
      createEvent(harness.sender, null),
      harness.getMainWindow,
    )).toBe(false)
  })

  test('rejects an event from a replaced old main window', () => {
    const oldHarness = createTrustedHarness()
    const currentHarness = createTrustedHarness()

    expect(isTrustedAgentHostInteractionSender(
      oldHarness.event,
      currentHarness.getMainWindow,
    )).toBe(false)
  })

  test('does not trust an empty or matching URL without object identity', () => {
    const trustedFrame = createFrame({ url: '' })
    const trustedSender = createWebContents({ frame: trustedFrame, url: '' })
    const mainWindow = createWindow({ webContents: trustedSender })

    for (const url of ['', 'proma://main']) {
      const impostorFrame = createFrame({ url })
      const impostor = createWebContents({ frame: impostorFrame, url })

      expect(isTrustedAgentHostInteractionSender(
        createEvent(impostor, impostorFrame),
        () => mainWindow,
      )).toBe(false)
    }
  })

  test('never reads URL properties while checking trusted identity', () => {
    const harness = createTrustedHarness()
    defineThrowingGetter(harness.sender, 'getURL', 'https://secret.example/sender')
    defineThrowingGetter(harness.mainFrame, 'url', 'https://secret.example/frame')

    expect(isTrustedAgentHostInteractionSender(
      harness.event,
      harness.getMainWindow,
    )).toBe(true)
  })

  test('fails closed when the main-window callback or a relevant getter throws', () => {
    const callbackHarness = createTrustedHarness()
    expect(isTrustedAgentHostInteractionSender(callbackHarness.event, () => {
      throw new Error('https://secret.example/callback')
    })).toBe(false)

    for (const [targetName, configure] of [
      ['window.webContents', (harness: ReturnType<typeof createTrustedHarness>) => {
        defineThrowingGetter(harness.mainWindow, 'webContents', 'https://secret.example/window')
      }],
      ['webContents.mainFrame', (harness: ReturnType<typeof createTrustedHarness>) => {
        defineThrowingGetter(harness.sender, 'mainFrame', 'https://secret.example/main-frame')
      }],
      ['event.sender', (harness: ReturnType<typeof createTrustedHarness>) => {
        defineThrowingGetter(harness.event, 'sender', 'https://secret.example/sender')
      }],
      ['event.senderFrame', (harness: ReturnType<typeof createTrustedHarness>) => {
        defineThrowingGetter(harness.event, 'senderFrame', 'https://secret.example/sender-frame')
      }],
    ] as const) {
      const harness = createTrustedHarness()
      configure(harness)
      expect(
        isTrustedAgentHostInteractionSender(harness.event, harness.getMainWindow),
        targetName,
      ).toBe(false)
    }
  })

  test('fails closed when any destruction predicate throws', () => {
    for (const [targetName, configure] of [
      ['window', (harness: ReturnType<typeof createTrustedHarness>) => {
        Object.assign(harness.mainWindow, {
          isDestroyed: () => { throw new Error('https://secret.example/window') },
        })
      }],
      ['webContents', (harness: ReturnType<typeof createTrustedHarness>) => {
        Object.assign(harness.sender, {
          isDestroyed: () => { throw new Error('https://secret.example/sender') },
        })
      }],
      ['mainFrame', (harness: ReturnType<typeof createTrustedHarness>) => {
        Object.assign(harness.mainFrame, {
          isDestroyed: () => { throw new Error('https://secret.example/frame') },
        })
      }],
    ] as const) {
      const harness = createTrustedHarness()
      configure(harness)
      expect(
        isTrustedAgentHostInteractionSender(harness.event, harness.getMainWindow),
        targetName,
      ).toBe(false)
    }
  })
})
