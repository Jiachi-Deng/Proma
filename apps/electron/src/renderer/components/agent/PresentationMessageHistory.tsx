import * as React from 'react'
import { useAtomValue } from 'jotai'
import { Bot, Brain, ChevronRight, Split, Undo2 } from 'lucide-react'
import {
  Message,
  MessageActions,
  MessageAction,
  MessageContent,
  MessageHeader,
  MessageResponse,
  UserMessageContent,
} from '@/components/ai-elements/message'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { Badge } from '@/components/ui/badge'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import { UserAvatar } from '@/components/chat/UserAvatar'
import { CopyButton } from '@/components/chat/CopyButton'
import { formatMessageTime } from '@/components/chat/ChatMessageItem'
import { channelsAtom, thinkingExpandedAtom } from '@/atoms/chat-atoms'
import { userProfileAtom } from '@/atoms/user-profile'
import { cn } from '@/lib/utils'
import { getModelLogo, resolveModelDisplayName, resolveModelProvider } from '@/lib/model-logo'
import { PresentationApprovalBlock } from './PresentationApprovalBlock'
import { PresentationFileChangeBlock } from './PresentationFileChangeBlock'
import { PresentationToolBlock } from './PresentationToolBlock'
import type {
  PresentationAssistantHistoryGroup,
  PresentationHistoryGroup,
} from './agent-presentation-history'
import { getPresentationAssistantActionId } from './agent-presentation-history'
import { DurationBadge } from './AgentDurationBadge'
import type { ClaudePresentationSDKFooter } from './presentation-sdk-footer'

interface PresentationMessageHistoryProps {
  groups: readonly PresentationHistoryGroup[]
  sessionModelId?: string
  runtimeModelLabel?: string | null
  basePath?: string
  basePaths?: string[]
  sdkFootersByAssistantEventId?: Readonly<Record<string, ClaudePresentationSDKFooter>>
  actionableAssistantEventIds?: ReadonlySet<string>
  onFork?: (eventId: string) => void
  onRewind?: (eventId: string) => void
}

function AssistantLogo({ model }: { model?: string }): React.ReactElement {
  const channels = useAtomValue(channelsAtom)
  if (model) {
    return (
      <img
        src={getModelLogo(model, resolveModelProvider(model, channels))}
        alt={model}
        className="size-[35px] rounded-[25%] object-cover"
      />
    )
  }
  return (
    <div className="flex size-[35px] items-center justify-center rounded-[25%] bg-primary/10">
      <Bot size={18} className="text-primary" />
    </div>
  )
}

function PresentationReasoningBlock({
  text,
  summary,
}: {
  text: string
  summary: boolean
}): React.ReactElement {
  const defaultOpen = useAtomValue(thinkingExpandedAtom)
  const [open, setOpen] = React.useState(defaultOpen)

  React.useEffect(() => setOpen(defaultOpen), [defaultOpen])

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="w-full">
      <CollapsibleTrigger className="flex max-w-full items-center gap-2 py-0.5 text-left text-[14px] text-muted-foreground transition-opacity hover:opacity-70">
        <ChevronRight
          className={cn(
            'size-3 shrink-0 transition-transform duration-150',
            open && 'rotate-90',
          )}
        />
        <Brain className="size-3.5 shrink-0" />
        <span>{summary ? '思考摘要' : 'Thinking'}</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="ml-[5px] mt-1.5 border-l-2 border-dashed border-muted-foreground/20 pl-5 text-sm text-muted-foreground">
          <MessageResponse>{text}</MessageResponse>
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

function statusLabel(
  status: PresentationAssistantHistoryGroup['status'],
): string | null {
  switch (status?.state) {
    case 'failed':
      return status.message || '运行失败'
    case 'interrupted':
    case 'stopped':
      return '已被用户中断'
    default:
      return null
  }
}

function AssistantHistoryGroup({
  group,
  sessionModelId,
  runtimeModelLabel,
  basePath,
  basePaths,
  sdkFootersByAssistantEventId,
  sdkFooterAssistantEventIds,
  actionableAssistantEventIds,
  onFork,
  onRewind,
}: {
  group: PresentationAssistantHistoryGroup
  sessionModelId?: string
  runtimeModelLabel?: string | null
  basePath?: string
  basePaths?: string[]
  sdkFootersByAssistantEventId?: Readonly<Record<string, ClaudePresentationSDKFooter>>
  sdkFooterAssistantEventIds?: ReadonlySet<string>
  actionableAssistantEventIds?: ReadonlySet<string>
  onFork?: (eventId: string) => void
  onRewind?: (eventId: string) => void
}): React.ReactElement {
  const channels = useAtomValue(channelsAtom)
  const model = sessionModelId
    ? resolveModelDisplayName(sessionModelId, channels)
    : runtimeModelLabel || undefined
  const text = group.messages.map(message => message.text).filter(Boolean).join('\n\n')
  const terminalLabel = statusLabel(group.status)
  const totalTokens = group.usage?.total.totalTokens
  const actionId = actionableAssistantEventIds
    ? getPresentationAssistantActionId(group, actionableAssistantEventIds)
    : null
  const sdkFooterEventId = sdkFooterAssistantEventIds
    ? getPresentationAssistantActionId(group, sdkFooterAssistantEventIds)
    : null
  const sdkFooter = sdkFooterEventId
    ? sdkFootersByAssistantEventId?.[sdkFooterEventId]
    : undefined
  const showPresentationTokenBadge = totalTokens !== undefined && sdkFooter?.durationMs === undefined

  return (
    <Message
      from="assistant"
      data-presentation-group-id={group.id}
      data-presentation-kind="message"
    >
      <MessageHeader
        model={model}
        time={formatMessageTime(group.timestamp)}
        logo={<AssistantLogo model={sessionModelId} />}
      />
      <MessageContent>
        {group.items.map(item => {
          switch (item.kind) {
            case 'message':
              return item.role === 'assistant' && item.text
                ? (
                    <MessageResponse key={item.id} basePath={basePath} basePaths={basePaths}>
                      {item.text}
                    </MessageResponse>
                  )
                : null
            case 'reasoning':
              return item.text
                ? <PresentationReasoningBlock key={item.id} text={item.text} summary={item.summary} />
                : null
            case 'tool':
              return <PresentationToolBlock key={item.id} item={item} />
            case 'fileChange':
              return <PresentationFileChangeBlock key={item.id} item={item} basePath={basePath} />
            case 'approval':
              return <PresentationApprovalBlock key={item.id} item={item} />
          }
        })}
        {group.status?.state === 'failed' && group.status.message && (
          <p className="text-sm text-destructive">{group.status.message}</p>
        )}
      </MessageContent>
      {(text || sdkFooter?.durationMs !== undefined || showPresentationTokenBadge || terminalLabel || (actionId && (onFork || onRewind))) && (
        <MessageActions className="min-h-[28px] justify-start pl-[46px] mt-0.5">
          {sdkFooter?.durationMs !== undefined && (
            <DurationBadge durationMs={sdkFooter.durationMs} usage={sdkFooter.usage} />
          )}
          {showPresentationTokenBadge && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="cursor-default text-[13px] tabular-nums text-muted-foreground/70">
                  {totalTokens.toLocaleString()} tokens
                </span>
              </TooltipTrigger>
              <TooltipContent side="top">
                <p>
                  输入 {group.usage?.total.inputTokens.toLocaleString() ?? 0}
                  {' · '}输出 {group.usage?.total.outputTokens.toLocaleString() ?? 0}
                  {group.usage?.total.reasoningTokens
                    ? ` · 推理 ${group.usage.total.reasoningTokens.toLocaleString()}`
                    : ''}
                </p>
              </TooltipContent>
            </Tooltip>
          )}
          {text && <CopyButton content={text} />}
          {actionId && onFork && (
            <MessageAction tooltip="按当前模型从此处分叉" onClick={() => onFork(actionId)}>
              <Split className="size-3.5" />
            </MessageAction>
          )}
          {actionId && onRewind && (
            <MessageAction tooltip="回退到此处" onClick={() => onRewind(actionId)}>
              <Undo2 className="size-3.5" />
            </MessageAction>
          )}
          {terminalLabel && (
            <Badge
              variant="outline"
              className={cn(
                'shrink-0 text-xs',
                group.status?.state === 'failed'
                  ? 'border-destructive/30 text-destructive'
                  : 'border-muted-foreground/30 text-muted-foreground/70',
              )}
            >
              {terminalLabel}
            </Badge>
          )}
        </MessageActions>
      )}
    </Message>
  )
}

export function PresentationMessageHistory({
  groups,
  sessionModelId,
  runtimeModelLabel,
  basePath,
  basePaths,
  sdkFootersByAssistantEventId,
  actionableAssistantEventIds,
  onFork,
  onRewind,
}: PresentationMessageHistoryProps): React.ReactElement {
  const userProfile = useAtomValue(userProfileAtom)
  const sdkFooterAssistantEventIds = React.useMemo(
    () => sdkFootersByAssistantEventId
      ? new Set(Object.keys(sdkFootersByAssistantEventId))
      : undefined,
    [sdkFootersByAssistantEventId],
  )

  return (
    <>
      {groups.map(group => {
        if (group.type === 'assistant') {
          return (
            <AssistantHistoryGroup
              key={group.id}
              group={group}
              sessionModelId={sessionModelId}
              runtimeModelLabel={runtimeModelLabel}
              basePath={basePath}
              basePaths={basePaths}
              sdkFootersByAssistantEventId={sdkFootersByAssistantEventId}
              sdkFooterAssistantEventIds={sdkFooterAssistantEventIds}
              actionableAssistantEventIds={actionableAssistantEventIds}
              onFork={onFork}
              onRewind={onRewind}
            />
          )
        }

        return (
          <Message
            key={group.id}
            from="user"
            data-presentation-group-id={group.id}
            data-presentation-kind="message"
          >
            <div className="mb-2.5 flex items-start gap-2.5">
              <UserAvatar avatar={userProfile.avatar} size={35} />
              <div className="flex h-[35px] flex-col justify-between">
                <span className="text-sm font-semibold leading-none text-foreground/60">
                  {userProfile.userName}
                </span>
                <span className="message-time text-[10px] leading-none text-foreground/[0.38]">
                  {formatMessageTime(group.timestamp)}
                </span>
              </div>
            </div>
            <MessageContent>
              {group.text && <UserMessageContent>{group.text}</UserMessageContent>}
            </MessageContent>
            {group.text && (
              <MessageActions className="pl-[46px] mt-0.5">
                <CopyButton content={group.text} />
              </MessageActions>
            )}
          </Message>
        )
      })}
    </>
  )
}
