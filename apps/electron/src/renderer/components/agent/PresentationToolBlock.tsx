import * as React from 'react'
import {
  Ban,
  CheckCircle2,
  ChevronRight,
  CircleDashed,
  Loader2,
  Plug,
  Search,
  Terminal,
  Wrench,
  XCircle,
  type LucideIcon,
} from 'lucide-react'
import type {
  AgentPresentationJsonValue,
  AgentPresentationToolItem,
} from '@proma/shared'
import { Badge } from '@/components/ui/badge'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { cn } from '@/lib/utils'

export interface PresentationToolBlockProps {
  readonly item: AgentPresentationToolItem
}

const CATEGORY_ICONS: Readonly<Record<AgentPresentationToolItem['category'], LucideIcon>> = {
  command: Terminal,
  webSearch: Search,
  mcp: Plug,
  generic: Wrench,
}

const STATE_META: Readonly<Record<
  AgentPresentationToolItem['state'],
  { readonly label: string; readonly icon: LucideIcon }
>> = {
  started: { label: '已开始', icon: CircleDashed },
  progress: { label: '进行中', icon: Loader2 },
  completed: { label: '已完成', icon: CheckCircle2 },
  failed: { label: '失败', icon: XCircle },
  declined: { label: '已拒绝', icon: Ban },
}

function sortJsonValue(value: AgentPresentationJsonValue): AgentPresentationJsonValue {
  if (Array.isArray(value)) {
    return value.map(entry => sortJsonValue(entry))
  }

  if (value !== null && typeof value === 'object') {
    const objectValue = value as Readonly<Record<string, AgentPresentationJsonValue>>
    return Object.fromEntries(
      Object.entries(objectValue)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, sortJsonValue(entry)]),
    )
  }

  return value
}

export function formatPresentationToolJson(value: AgentPresentationJsonValue): string {
  return JSON.stringify(sortJsonValue(value), null, 2)
}

function ToolDetail({
  label,
  value,
  error,
}: {
  readonly label: string
  readonly value: string
  readonly error?: boolean
}): React.ReactElement {
  return (
    <section className="min-w-0 space-y-1.5">
      <h4 className="text-[11px] font-medium uppercase text-muted-foreground/70">
        {label}
      </h4>
      <pre
        className={cn(
          'max-h-64 min-w-0 overflow-auto rounded-md border bg-muted/25 px-3 py-2 text-xs font-mono whitespace-pre-wrap break-words [overflow-wrap:anywhere]',
          error
            ? 'border-destructive/25 bg-destructive/5 text-destructive'
            : 'border-border/60 text-foreground/75',
        )}
      >
        {value}
      </pre>
    </section>
  )
}

function ToolHeader({
  item,
  disclosure,
}: {
  readonly item: AgentPresentationToolItem
  readonly disclosure: boolean
}): React.ReactElement {
  const CategoryIcon = CATEGORY_ICONS[item.category]
  const state = STATE_META[item.state]
  const StateIcon = state.icon
  const error = item.isError === true || item.state === 'failed'

  return (
    <div className="flex min-w-0 flex-1 items-center gap-2.5 px-3 py-2 text-left">
      {disclosure && (
        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-150 group-data-[state=open]:rotate-90" />
      )}
      <CategoryIcon
        className={cn(
          'size-4 shrink-0',
          error ? 'text-destructive' : 'text-muted-foreground',
        )}
      />
      <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
        {item.name}
      </span>
      <Badge
        variant="outline"
        className={cn(
          'shrink-0 gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium',
          error
            ? 'border-destructive/30 bg-destructive/5 text-destructive'
            : item.state === 'completed'
              ? 'border-emerald-500/25 bg-emerald-500/5 text-emerald-700 dark:text-emerald-400'
              : 'border-border/70 text-muted-foreground',
        )}
      >
        <StateIcon
          className={cn(
            'size-3',
            item.state === 'progress' && 'animate-spin',
          )}
        />
        <span>{state.label}</span>
      </Badge>
    </div>
  )
}

function ToolDetails({
  item,
  error,
}: {
  readonly item: AgentPresentationToolItem
  readonly error: boolean
}): React.ReactElement {
  const details = [
    item.input !== undefined
      ? { label: '输入', value: formatPresentationToolJson(item.input) }
      : null,
    item.output !== undefined
      ? { label: '输出', value: formatPresentationToolJson(item.output), error }
      : null,
    item.progressText !== undefined
      ? { label: '进度', value: item.progressText, error }
      : null,
  ].filter((detail): detail is { label: string; value: string; error?: boolean } => detail !== null)

  return (
    <div className="space-y-3">
      {details.map(detail => (
        <ToolDetail
          key={detail.label}
          label={detail.label}
          value={detail.value}
          error={detail.error}
        />
      ))}
    </div>
  )
}

export function PresentationToolBlock({
  item,
}: PresentationToolBlockProps): React.ReactElement {
  const error = item.isError === true || item.state === 'failed'
  const hasDetails = item.input !== undefined
    || item.output !== undefined
    || item.progressText !== undefined
  const [open, setOpen] = React.useState(item.state !== 'completed')

  const rootClassName = cn(
    'w-full overflow-hidden rounded-md border bg-muted/10',
    error ? 'border-destructive/35 bg-destructive/[0.04]' : 'border-border/70',
  )

  if (!hasDetails) {
    return (
      <div
        className={rootClassName}
        data-presentation-kind="tool"
        data-presentation-item-id={item.id}
      >
        <ToolHeader item={item} disclosure={false} />
      </div>
    )
  }

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className={rootClassName}
      data-presentation-kind="tool"
      data-presentation-item-id={item.id}
    >
      <CollapsibleTrigger asChild>
        <button
          type="button"
          className="group flex w-full min-w-0 transition-colors hover:bg-muted/30"
          aria-label="切换工具详情"
        >
          <ToolHeader item={item} disclosure />
        </button>
      </CollapsibleTrigger>
      {open && (
        <CollapsibleContent className="border-t border-border/60 px-3 py-3">
          <ToolDetails item={item} error={error} />
        </CollapsibleContent>
      )}
    </Collapsible>
  )
}
