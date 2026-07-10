import * as React from 'react'
import { ArrowRight, ChevronRight, Files } from 'lucide-react'
import type {
  AgentPresentationFileChange,
  AgentPresentationFileChangeItem,
  AgentPresentationFileOperation,
  AgentPresentationProgressState,
} from '@proma/shared'
import { Badge } from '@/components/ui/badge'
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible'
import { cn } from '@/lib/utils'
import { EditResultRenderer } from './tool-result-renderers/edit-result'

interface PresentationFileChangeBlockProps {
  item: AgentPresentationFileChangeItem
  basePath?: string
}

const OPERATION_STYLES: Record<AgentPresentationFileOperation, string> = {
  create: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300',
  update: 'border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300',
  delete: 'border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300',
  move: 'border-violet-500/30 bg-violet-500/10 text-violet-700 dark:text-violet-300',
  unknown: 'border-muted-foreground/25 bg-muted/40 text-muted-foreground',
}

const OPERATION_LABELS: Record<AgentPresentationFileOperation, string> = {
  create: '新建',
  update: '修改',
  delete: '删除',
  move: '移动',
  unknown: '变更',
}

const STATE_STYLES: Record<AgentPresentationProgressState, string> = {
  started: 'border-sky-500/30 text-sky-700 dark:text-sky-300',
  progress: 'border-sky-500/30 text-sky-700 dark:text-sky-300',
  completed: 'border-emerald-500/30 text-emerald-700 dark:text-emerald-300',
  failed: 'border-destructive/30 text-destructive',
  declined: 'border-amber-500/30 text-amber-700 dark:text-amber-300',
}

const STATE_LABELS: Record<AgentPresentationProgressState, string> = {
  started: '已开始',
  progress: '进行中',
  completed: '已完成',
  failed: '失败',
  declined: '已拒绝',
}

function FileChangeRow({
  change,
  index,
  basePath,
}: {
  change: AgentPresentationFileChange
  index: number
  basePath?: string
}): React.ReactElement {
  const [open, setOpen] = React.useState(false)
  const diffLabel = change.diff.trim() ? '查看 unified diff' : '查看变更详情'

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="min-w-0 border-b border-border/50 last:border-b-0"
    >
      <CollapsibleTrigger
        type="button"
        aria-label={`${diffLabel}: ${change.path}`}
        className="flex min-h-11 w-full min-w-0 items-center gap-2 px-3 py-2 text-left hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <ChevronRight
          aria-hidden="true"
          className={cn(
            'size-3.5 shrink-0 text-muted-foreground transition-transform duration-150',
            open && 'rotate-90',
          )}
        />
        <Badge
          variant="outline"
          className={cn(
            'w-[4.5rem] shrink-0 justify-center rounded-sm px-1.5 py-0 font-mono text-[10px] font-medium',
            OPERATION_STYLES[change.operation],
          )}
        >
          {OPERATION_LABELS[change.operation]}
        </Badge>
        <div className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-xs">
          <span className="min-w-0 truncate" title={change.path}>{change.path}</span>
          {change.movePath && (
            <>
              <ArrowRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 truncate" title={change.movePath}>{change.movePath}</span>
            </>
          )}
        </div>
        <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
          {index + 1}
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="min-w-0 max-w-full border-t border-border/40 bg-content-area/40 p-2">
          <EditResultRenderer
            result={change.diff.trim() ? '文件变更' : '没有可显示的 diff'}
            isError={false}
            input={{ file_path: change.path, unified_diff: change.diff }}
            basePath={basePath}
          />
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

export function PresentationFileChangeBlock({
  item,
  basePath,
}: PresentationFileChangeBlockProps): React.ReactElement {
  return (
    <section
      data-presentation-kind="fileChange"
      data-presentation-item-id={item.id}
      data-presentation-state={item.state}
      className="min-w-0 max-w-full overflow-hidden rounded-md border border-border/70 bg-muted/10"
    >
      <header className="flex min-h-10 min-w-0 items-center gap-2 border-b border-border/60 px-3 py-2">
        <Files aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 text-xs font-medium text-foreground/80">
          文件变更
        </span>
        <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
          {item.changes.length} 个文件
        </span>
        <Badge
          variant="outline"
          className={cn(
            'shrink-0 rounded-sm px-1.5 py-0 font-mono text-[10px] font-medium',
            STATE_STYLES[item.state],
          )}
        >
          {STATE_LABELS[item.state]}
        </Badge>
      </header>
      {item.changes.length > 0 ? (
        <div className="max-h-[32rem] min-w-0 max-w-full overflow-x-hidden overflow-y-auto">
          {item.changes.map((change, index) => (
            <FileChangeRow
              key={`${change.path}:${change.movePath ?? ''}:${index}`}
              change={change}
              index={index}
              basePath={basePath}
            />
          ))}
        </div>
      ) : (
        <p className="px-3 py-4 text-xs text-muted-foreground">没有文件变更</p>
      )}
    </section>
  )
}
