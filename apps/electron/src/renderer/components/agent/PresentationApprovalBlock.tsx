import type { LucideIcon } from 'lucide-react'
import {
  CircleCheck,
  CircleSlash2,
  CircleX,
  Clock3,
  FilePenLine,
  MessageCircleQuestion,
  Shield,
  Terminal,
  TimerOff,
} from 'lucide-react'
import type {
  AgentPresentationApprovalItem,
  AgentPresentationApprovalKind,
  AgentPresentationApprovalState,
} from '@proma/shared'
import { Badge } from '@/components/ui/badge'
import { cn } from '@/lib/utils'

interface PresentationApprovalBlockProps {
  item: AgentPresentationApprovalItem
}

interface ApprovalDisplay {
  label: string
  icon: LucideIcon
}

interface ApprovalStateDisplay extends ApprovalDisplay {
  className: string
}

const APPROVAL_KIND_DISPLAY: Record<AgentPresentationApprovalKind, ApprovalDisplay> = {
  command: { label: '命令审批', icon: Terminal },
  fileChange: { label: '文件变更审批', icon: FilePenLine },
  permission: { label: '权限审批', icon: Shield },
  userInput: { label: '用户输入', icon: MessageCircleQuestion },
}

const APPROVAL_STATE_DISPLAY: Record<AgentPresentationApprovalState, ApprovalStateDisplay> = {
  pending: {
    label: '等待审批',
    icon: Clock3,
    className: 'border-amber-500/30 text-amber-700 dark:text-amber-300',
  },
  approved: {
    label: '已批准',
    icon: CircleCheck,
    className: 'border-emerald-500/30 text-emerald-700 dark:text-emerald-300',
  },
  denied: {
    label: '已拒绝',
    icon: CircleX,
    className: 'border-destructive/30 text-destructive',
  },
  canceled: {
    label: '已取消',
    icon: CircleSlash2,
    className: 'border-muted-foreground/30 text-muted-foreground',
  },
  expired: {
    label: '已过期',
    icon: TimerOff,
    className: 'border-muted-foreground/30 text-muted-foreground',
  },
}

export function PresentationApprovalBlock({
  item,
}: PresentationApprovalBlockProps): React.ReactElement {
  const kindDisplay = APPROVAL_KIND_DISPLAY[item.approvalKind]
  const stateDisplay = APPROVAL_STATE_DISPLAY[item.state]
  const KindIcon = kindDisplay.icon
  const StateIcon = stateDisplay.icon

  return (
    <div
      data-presentation-kind="approval"
      data-presentation-item-id={item.id}
      className="rounded-md border border-border/60 bg-muted/20 px-3 py-2.5"
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <KindIcon
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 text-muted-foreground"
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-foreground/80">
              {kindDisplay.label}
            </span>
            <Badge
              variant="outline"
              className={cn('gap-1 px-2 py-0 text-[11px] font-medium', stateDisplay.className)}
            >
              <StateIcon aria-hidden="true" className="size-3" />
              {stateDisplay.label}
            </Badge>
          </div>
          {item.title && (
            <p className="mt-1 break-words text-sm text-muted-foreground">
              {item.title}
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
