import { isAgentPresentationItem } from '@proma/shared'
import type {
  AgentPresentationItem,
  AgentPresentationStatusItem,
  AgentPresentationUsageItem,
} from '@proma/shared'

export interface PresentationUserHistoryGroup {
  readonly type: 'user'
  readonly id: string
  readonly timestamp: number
  readonly text: string
}

export interface PresentationAssistantHistoryGroup {
  readonly type: 'assistant'
  readonly id: string
  readonly timestamp: number
  readonly messages: readonly {
    readonly id: string
    readonly timestamp: number
    readonly text: string
  }[]
  readonly reasoning: readonly {
    readonly id: string
    readonly timestamp: number
    readonly text: string
    readonly summary: boolean
  }[]
  readonly usage?: AgentPresentationUsageItem
  readonly status?: AgentPresentationStatusItem
}

export type PresentationHistoryGroup =
  | PresentationUserHistoryGroup
  | PresentationAssistantHistoryGroup

const UNSUPPORTED_USER_TEXT_MARKERS = [
  '<attached_files>',
  '<quoted_file>',
  '<quoted_context>',
  '<!--PROMA_SCHEDULED_RUN-->',
] as const

interface MutableAssistantHistoryGroup {
  readonly type: 'assistant'
  readonly id: string
  readonly timestamp: number
  readonly messages: Array<{
    readonly id: string
    readonly timestamp: number
    readonly text: string
  }>
  readonly reasoning: Array<{
    readonly id: string
    readonly timestamp: number
    readonly text: string
    readonly summary: boolean
  }>
  usage?: AgentPresentationUsageItem
  status?: AgentPresentationStatusItem
}

function collapseUpdates(items: readonly AgentPresentationItem[]): readonly AgentPresentationItem[] | null {
  const collapsed: AgentPresentationItem[] = []
  const indexesById = new Map<string, number>()
  let sessionId: string | undefined

  for (const item of items) {
    if (!isAgentPresentationItem(item)) return null
    if (sessionId === undefined) sessionId = item.source.sessionId
    else if (item.source.sessionId !== sessionId) return null

    const existingIndex = indexesById.get(item.id)
    if (existingIndex === undefined) {
      indexesById.set(item.id, collapsed.length)
      collapsed.push(item)
    } else {
      collapsed[existingIndex] = item
    }
  }

  return collapsed
}

function hasUnsupportedUserText(text: string): boolean {
  return UNSUPPORTED_USER_TEXT_MARKERS.some(marker => text.includes(marker))
}

function createAssistantGroup(item: AgentPresentationItem): MutableAssistantHistoryGroup {
  return {
    type: 'assistant',
    id: item.id,
    timestamp: item.timestamp,
    messages: [],
    reasoning: [],
  }
}

function finishAssistantGroup(
  group: MutableAssistantHistoryGroup | null,
  groups: PresentationHistoryGroup[],
): boolean {
  if (!group) return true
  if (group.messages.length === 0) return false

  groups.push({
    type: 'assistant',
    id: group.id,
    timestamp: group.timestamp,
    messages: group.messages,
    reasoning: group.reasoning,
    ...(group.usage ? { usage: group.usage } : {}),
    ...(group.status ? { status: group.status } : {}),
  })
  return true
}

/**
 * Builds the subset of persisted Presentation history that the renderer can
 * display without losing any capability from the legacy SDK message path.
 */
export function buildPresentationTextHistory(
  items: readonly AgentPresentationItem[],
): readonly PresentationHistoryGroup[] | null {
  const collapsed = collapseUpdates(items)
  if (!collapsed || collapsed.length === 0) return null

  let messageCount = 0

  for (const item of collapsed) {
    if (item.durability !== 'persistent') return null

    switch (item.kind) {
      case 'message':
        if (item.state !== 'completed') return null
        if (item.role === 'user' && hasUnsupportedUserText(item.text)) return null
        messageCount += 1
        break
      case 'reasoning':
        if (item.state !== 'completed') return null
        break
      case 'usage':
        break
      case 'status':
        if (item.state === 'started') return null
        break
      case 'tool':
      case 'fileChange':
      case 'approval':
        return null
      default: {
        const exhaustive: never = item
        return exhaustive
      }
    }
  }

  if (messageCount === 0) return null

  const groups: PresentationHistoryGroup[] = []
  let hasUserContext = false
  let assistantGroup: MutableAssistantHistoryGroup | null = null

  for (const item of collapsed) {
    if (item.kind === 'message' && item.role === 'user') {
      if (!finishAssistantGroup(assistantGroup, groups)) return null
      assistantGroup = null
      hasUserContext = true
      groups.push({
        type: 'user',
        id: item.id,
        timestamp: item.timestamp,
        text: item.text,
      })
      continue
    }

    if (!hasUserContext) return null
    assistantGroup ??= createAssistantGroup(item)

    switch (item.kind) {
      case 'message':
        assistantGroup.messages.push({
          id: item.id,
          timestamp: item.timestamp,
          text: item.text,
        })
        break
      case 'reasoning':
        assistantGroup.reasoning.push({
          id: item.id,
          timestamp: item.timestamp,
          text: item.text,
          summary: item.summary,
        })
        break
      case 'usage':
        assistantGroup.usage = item
        break
      case 'status':
        assistantGroup.status = item
        break
      case 'tool':
      case 'fileChange':
      case 'approval':
        return null
      default: {
        const exhaustive: never = item
        return exhaustive
      }
    }
  }

  if (!finishAssistantGroup(assistantGroup, groups)) return null
  return groups
}
