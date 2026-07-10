import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'

export type GetAgentHostInteractionMainWindow = () => BrowserWindow | null | undefined

/**
 * Trust Host interaction IPC only when it originates from the current main
 * window's current main frame. Object identity is the security boundary.
 */
export function isTrustedAgentHostInteractionSender(
  event: IpcMainInvokeEvent,
  getMainWindow: GetAgentHostInteractionMainWindow,
): boolean {
  try {
    const mainWindow = getMainWindow()
    if (!mainWindow || mainWindow.isDestroyed()) return false

    const mainWebContents = mainWindow.webContents
    if (!mainWebContents || mainWebContents.isDestroyed()) return false

    const mainFrame = mainWebContents.mainFrame
    if (!mainFrame || mainFrame.isDestroyed()) return false

    const sender = event.sender
    const senderFrame = event.senderFrame
    if (sender !== mainWebContents || senderFrame !== mainFrame) return false

    return !sender.isDestroyed() && !senderFrame.isDestroyed()
  } catch {
    return false
  }
}
