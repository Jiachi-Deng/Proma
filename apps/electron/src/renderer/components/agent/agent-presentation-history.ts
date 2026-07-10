import { isAgentPresentationItem } from '@proma/shared'
import type {
  AgentPresentationApprovalItem,
  AgentPresentationFileChangeItem,
  AgentPresentationItem,
  AgentPresentationMessageItem,
  AgentPresentationReasoningItem,
  AgentPresentationStatusItem,
  AgentPresentationToolItem,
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
  /** 按事实源顺序排列的可见内容；usage/status 作为 turn 元数据单独保存。 */
  readonly items: readonly PresentationAssistantContentItem[]
  readonly usage?: AgentPresentationUsageItem
  readonly status?: AgentPresentationStatusItem
}

export type PresentationAssistantContentItem =
  | AgentPresentationMessageItem
  | AgentPresentationReasoningItem
  | AgentPresentationToolItem
  | AgentPresentationFileChangeItem
  | AgentPresentationApprovalItem

export interface PresentationHistorySelectionOptions {
  readonly streaming: boolean
  readonly hasLiveMessages: boolean
  readonly sdkFallbackRequired: boolean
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
  readonly items: PresentationAssistantContentItem[]
  usage?: AgentPresentationUsageItem
  status?: AgentPresentationStatusItem
}

function collapseUpdates(items: readonly AgentPresentationItem[]): readonly AgentPresentationItem[] | null {
  const collapsed: AgentPresentationItem[] = []
  const indexesById = new Map<string, number>()
  let sessionId: string | undefined
  let runtime: AgentPresentationItem['source']['runtime'] | undefined

  for (const item of items) {
    if (!isAgentPresentationItem(item)) return null
    if (sessionId === undefined) sessionId = item.source.sessionId
    else if (item.source.sessionId !== sessionId) return null
    if (runtime === undefined) runtime = item.source.runtime
    else if (item.source.runtime !== runtime) return null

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
    items: [],
  }
}

function finishAssistantGroup(
  group: MutableAssistantHistoryGroup | null,
  groups: PresentationHistoryGroup[],
): boolean {
  if (!group) return true
  if (group.items.length === 0) return false

  groups.push({
    type: 'assistant',
    id: group.id,
    timestamp: group.timestamp,
    messages: group.messages,
    reasoning: group.reasoning,
    items: group.items,
    ...(group.usage ? { usage: group.usage } : {}),
    ...(group.status ? { status: group.status } : {}),
  })
  return true
}

/**
 * Builds the subset of persisted Presentation history that the renderer can
 * display without losing any capability from the legacy SDK message path.
 */
export function buildPresentationHistory(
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
        break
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

    if (item.kind === 'usage' || item.kind === 'status') {
      if (!assistantGroup) return null
      if (item.kind === 'usage') assistantGroup.usage = item
      else assistantGroup.status = item
      continue
    }

    assistantGroup ??= createAssistantGroup(item)
    assistantGroup.items.push(item)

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
      case 'tool':
      case 'fileChange':
      case 'approval':
        break
      default: {
        const exhaustive: never = item
        return exhaustive
      }
    }
  }

  if (!finishAssistantGroup(assistantGroup, groups)) return null
  return groups
}

/**
 * Selects the V2 history only when the complete persisted transcript can move
 * as one unit. A null result means the caller must render SDKMessage history.
 */
export function selectPresentationHistoryForRenderer(
  items: readonly AgentPresentationItem[] | null | undefined,
  options: PresentationHistorySelectionOptions,
): readonly PresentationHistoryGroup[] | null {
  if (
    !items
    || options.streaming
    || options.hasLiveMessages
    || options.sdkFallbackRequired
  ) return null

  const groups = buildPresentationHistory(items)
  if (groups?.some(group => group.type === 'assistant' && group.status?.state === 'failed')) {
    return null
  }
  return groups
}

/** Returns the last mainline Claude UUID that remains safe for fork/rewind. */
export function getPresentationAssistantActionId(
  group: PresentationAssistantHistoryGroup,
  actionableEventIds: ReadonlySet<string>,
): string | null {
  for (let index = group.items.length - 1; index >= 0; index -= 1) {
    const item = group.items[index]
    if (
      item?.kind === 'message'
      && item.role === 'assistant'
      && item.source.runtime === 'claude-sdk'
      && item.source.eventId
      && actionableEventIds.has(item.source.eventId)
    ) return item.source.eventId
  }
  return null
}
