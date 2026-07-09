type EvaluateInRenderer = (expression: string, awaitPromise?: boolean) => Promise<unknown>

type WorkspaceFillOptions = number | {
  timeoutMs?: number
  logPrefix?: string
}

export async function waitForWorkspaceIframeFill(
  evaluate: EvaluateInRenderer,
  appId: 'open-design' | 'openscience',
  appName: string,
  options: WorkspaceFillOptions = {},
): Promise<void> {
  const timeoutMs = typeof options === 'number' ? options : options.timeoutMs ?? 10_000
  const logPrefix = typeof options === 'number' ? '[smoke:host-apps]' : options.logPrefix ?? '[smoke:host-apps]'
  const deadline = Date.now() + timeoutMs
  let lastSnapshot: WorkspaceFillSnapshot | undefined

  while (Date.now() < deadline) {
    lastSnapshot = await inspectWorkspaceIframeFill(evaluate, appId, appName)
    if (lastSnapshot.ok) {
      console.log(`${logPrefix} visual ${appId} iframe fills workspace: ${formatWorkspaceFillSnapshot(lastSnapshot)}`)
      return
    }
    await sleep(250)
  }

  throw new Error(`Workspace iframe did not fill Proma main area for ${appId}: ${JSON.stringify(lastSnapshot)}`)
}

async function inspectWorkspaceIframeFill(
  evaluate: EvaluateInRenderer,
  appId: 'open-design' | 'openscience',
  appName: string,
): Promise<WorkspaceFillSnapshot> {
  return await evaluate(`(() => {
    const appId = ${JSON.stringify(appId)}
    const appName = ${JSON.stringify(appName)}
    const viewport = {
      left: 0,
      top: 0,
      right: window.innerWidth,
      bottom: window.innerHeight,
      width: window.innerWidth,
      height: window.innerHeight,
    }
    const toRect = (element) => {
      if (!element) return null
      const rect = element.getBoundingClientRect()
      return {
        left: Math.round(rect.left * 10) / 10,
        top: Math.round(rect.top * 10) / 10,
        right: Math.round(rect.right * 10) / 10,
        bottom: Math.round(rect.bottom * 10) / 10,
        width: Math.round(rect.width * 10) / 10,
        height: Math.round(rect.height * 10) / 10,
      }
    }
    const isVisible = (element) => {
      if (!element) return false
      const style = window.getComputedStyle(element)
      const rect = element.getBoundingClientRect()
      return style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        Number(style.opacity || '1') !== 0 &&
        rect.width > 1 &&
        rect.height > 1
    }
    const findFullHeightAncestor = (element, minWidth, maxWidth) => {
      let current = element
      while (current && current !== document.body) {
        const rect = current.getBoundingClientRect()
        if (
          rect.left <= 12 &&
          rect.height >= window.innerHeight - 16 &&
          rect.width >= minWidth &&
          rect.width <= maxWidth
        ) {
          return current
        }
        current = current.parentElement
      }
      return null
    }

    const stage = document.querySelector('[data-host-app-stage="' + appId + '"]')
    const stageIframe = stage?.querySelector('iframe')
    const namedIframe = Array.from(document.querySelectorAll('iframe'))
      .find((item) => item.getAttribute('title') === appName || item.getAttribute('title') === appId)
    const iframe = stageIframe || namedIframe || null
    const host = stage || iframe?.parentElement || null
    const expandButton = document.querySelector('button[aria-label="展开侧边栏"]')
    const collapseButton = document.querySelector('.sidebar-collapse-button')
    const rail = findFullHeightAncestor(expandButton, 50, 80)
    const expandedSidebar = findFullHeightAncestor(collapseButton, 180, 460)
    const visibleCards = Array.from(document.querySelectorAll('[data-host-app-card]'))
      .filter(isVisible)
      .map((item) => item.getAttribute('data-host-app-card') || '')
      .filter(Boolean)
    const visibleStageActions = Array.from(stage?.querySelectorAll('[data-host-app-action]') ?? [])
      .filter(isVisible)
      .map((item) => item.getAttribute('data-host-app-action') || '')
      .filter(Boolean)
    const titleVisible = Array.from(document.querySelectorAll('h1'))
      .some((item) => isVisible(item) && (item.textContent || '').includes('工作区模块'))

    const iframeRect = toRect(iframe)
    const hostRect = toRect(host)
    const railRect = toRect(rail)
    const expandedSidebarRect = toRect(expandedSidebar)
    const problems = []
    const edgeTolerance = 12
    const iframeTolerance = 4

    if (!iframeRect) problems.push('missing-iframe')
    if (!hostRect) problems.push('missing-host-container')
    if (!railRect) {
      problems.push('missing-collapsed-rail')
    } else {
      if (railRect.left > edgeTolerance) problems.push('collapsed-rail-not-at-left-edge')
      if (railRect.width < 50 || railRect.width > 80) problems.push('collapsed-rail-width:' + railRect.width)
    }
    if (expandedSidebarRect) problems.push('expanded-sidebar-visible:' + expandedSidebarRect.width)
    if (visibleCards.length > 0) problems.push('host-app-card-list-visible:' + visibleCards.join(','))
    if (visibleStageActions.length > 0) problems.push('host-app-stage-actions-visible:' + visibleStageActions.join(','))
    if (titleVisible) problems.push('host-apps-title-visible')

    if (hostRect && railRect) {
      const expectedLeft = railRect.right
      if (hostRect.left < expectedLeft - iframeTolerance || hostRect.left > expectedLeft + edgeTolerance) {
        problems.push('host-left-gap:' + Math.round((hostRect.left - expectedLeft) * 10) / 10)
      }
      if (hostRect.top > edgeTolerance) problems.push('host-top-gap:' + hostRect.top)
      if (viewport.width - hostRect.right > edgeTolerance) problems.push('host-right-gap:' + Math.round((viewport.width - hostRect.right) * 10) / 10)
      if (viewport.height - hostRect.bottom > edgeTolerance) problems.push('host-bottom-gap:' + Math.round((viewport.height - hostRect.bottom) * 10) / 10)
    }

    if (iframeRect && hostRect) {
      if (Math.abs(iframeRect.left - hostRect.left) > iframeTolerance) problems.push('iframe-left-not-flush')
      if (Math.abs(iframeRect.top - hostRect.top) > iframeTolerance) problems.push('iframe-top-not-flush')
      if (Math.abs(iframeRect.right - hostRect.right) > iframeTolerance) problems.push('iframe-right-not-flush')
      if (Math.abs(iframeRect.bottom - hostRect.bottom) > iframeTolerance) problems.push('iframe-bottom-not-flush')
    }

    return {
      ok: problems.length === 0,
      problems,
      appId,
      viewport,
      rail: railRect,
      host: hostRect,
      iframe: iframeRect,
      expandedSidebar: expandedSidebarRect,
      visibleCards,
      titleVisible,
    }
  })()`) as WorkspaceFillSnapshot
}

function formatWorkspaceFillSnapshot(snapshot: WorkspaceFillSnapshot): string {
  return [
    `rail=${formatRect(snapshot.rail)}`,
    `host=${formatRect(snapshot.host)}`,
    `iframe=${formatRect(snapshot.iframe)}`,
  ].join(' ')
}

function formatRect(rect: RectSnapshot | null | undefined): string {
  if (!rect) return 'null'
  return `${rect.left},${rect.top} ${rect.width}x${rect.height}`
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

interface WorkspaceFillSnapshot {
  ok: boolean
  problems: string[]
  appId: 'open-design' | 'openscience'
  viewport: RectSnapshot
  rail: RectSnapshot | null
  host: RectSnapshot | null
  iframe: RectSnapshot | null
  expandedSidebar: RectSnapshot | null
  visibleCards: string[]
  visibleStageActions: string[]
  titleVisible: boolean
}

interface RectSnapshot {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}
