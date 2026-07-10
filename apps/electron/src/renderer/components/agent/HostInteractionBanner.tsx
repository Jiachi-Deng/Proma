import * as React from 'react'
import {
  Ban,
  Check,
  CheckSquare2,
  CircleHelp,
  FileDiff,
  FolderOpen,
  Globe2,
  KeyRound,
  Send,
  ShieldCheck,
  Square,
  Terminal,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type {
  AgentHostApprovalAction,
  AgentHostApprovalResponse,
  AgentHostInteractionRequest,
  AgentHostInteractionResponse,
  AgentHostUserInputCancelResponse,
  AgentHostUserInputQuestion,
  AgentHostUserInputSubmitResponse,
} from '@proma/shared'

const MAX_ANSWER_LENGTH = 8_192
const MAX_DIFF_PREVIEW_CHARACTERS = 4_000
const MAX_DIFF_PREVIEW_LINES = 40

const APPROVAL_ACTIONS = new Set<AgentHostApprovalAction>([
  'allow_once',
  'allow_session',
  'deny',
  'cancel',
])

export interface HostInteractionBannerProps {
  readonly request: AgentHostInteractionRequest
  readonly busy: boolean
  readonly onRespond: (response: AgentHostInteractionResponse) => void | Promise<void>
}

export interface HostUserInputQuestionDraft {
  readonly selected: readonly string[]
  readonly text: string
  readonly other: string
}

export type HostUserInputDrafts = Readonly<
  Record<string, HostUserInputQuestionDraft>
>

export type HostUserInputValidationResult =
  | { readonly valid: false }
  | {
    readonly valid: true
    readonly answers: Readonly<Record<string, readonly string[]>>
  }

export interface HostInteractionResponseClaim {
  readonly accepted: boolean
  readonly claimedRequestKey: string | null
}

export interface HostUnifiedDiffSummary {
  readonly additions: number
  readonly deletions: number
  readonly lineCount: number
  readonly preview: string
  readonly truncated: boolean
}

function responseIdentity(request: AgentHostInteractionRequest): Pick<
  AgentHostInteractionResponse,
  'requestId' | 'sessionId' | 'turnId' | 'itemId'
> {
  return {
    requestId: request.requestId,
    sessionId: request.sessionId,
    turnId: request.turnId,
    itemId: request.itemId,
  }
}

export function getHostInteractionRequestKey(
  request: AgentHostInteractionRequest,
): string {
  return JSON.stringify([
    request.requestId,
    request.sessionId,
    request.turnId,
    request.itemId,
  ])
}

/** Pure compare-and-claim helper used by the component's same-request response lock. */
export function claimHostInteractionResponse(
  request: AgentHostInteractionRequest,
  busy: boolean,
  claimedRequestKey: string | null,
): HostInteractionResponseClaim {
  const requestKey = getHostInteractionRequestKey(request)
  if (busy || claimedRequestKey === requestKey) {
    return { accepted: false, claimedRequestKey }
  }

  return { accepted: true, claimedRequestKey: requestKey }
}

export function buildHostApprovalResponse(
  request: AgentHostInteractionRequest,
  action: AgentHostApprovalAction,
): AgentHostApprovalResponse | null {
  if (request.interaction.kind === 'user_input' || !APPROVAL_ACTIONS.has(action)) {
    return null
  }

  return {
    type: 'approval',
    interactionKind: request.interaction.kind,
    action,
    ...responseIdentity(request),
  }
}

export function buildHostUserInputCancelResponse(
  request: AgentHostInteractionRequest,
): AgentHostUserInputCancelResponse | null {
  if (request.interaction.kind !== 'user_input') return null

  return {
    type: 'user_input',
    action: 'cancel',
    ...responseIdentity(request),
  }
}

export function createHostUserInputDrafts(
  request: AgentHostInteractionRequest,
): HostUserInputDrafts {
  if (request.interaction.kind !== 'user_input') return {}

  return request.interaction.questions.reduce<Record<string, HostUserInputQuestionDraft>>(
    (drafts, question) => {
      drafts[question.id] = { selected: [], text: '', other: '' }
      return drafts
    },
    {},
  )
}

export function toggleHostUserInputOption(
  question: AgentHostUserInputQuestion,
  draft: HostUserInputQuestionDraft,
  label: string,
): HostUserInputQuestionDraft {
  if (question.options === null
    || !question.options.some((option) => option.label === label)) {
    return draft
  }

  const selected = draft.selected.includes(label)
  if (!question.multiple) {
    return {
      ...draft,
      selected: selected ? [] : [label],
      other: selected ? draft.other : '',
    }
  }

  return {
    ...draft,
    selected: selected
      ? draft.selected.filter((selectedLabel) => selectedLabel !== label)
      : [...draft.selected, label],
  }
}

export function updateHostUserInputOther(
  question: AgentHostUserInputQuestion,
  draft: HostUserInputQuestionDraft,
  other: string,
): HostUserInputQuestionDraft {
  return {
    ...draft,
    other,
    selected: !question.multiple && other.length > 0 ? [] : draft.selected,
  }
}

function isValidAnswerText(value: string): boolean {
  return value.length <= MAX_ANSWER_LENGTH
    && value.trim().length > 0
    && !value.includes('\0')
}

export function validateHostUserInputForm(
  request: AgentHostInteractionRequest,
  drafts: HostUserInputDrafts,
): HostUserInputValidationResult {
  if (request.interaction.kind !== 'user_input') return { valid: false }

  const answers: Record<string, readonly string[]> = {}

  for (const question of request.interaction.questions) {
    const draft = drafts[question.id]
    if (!draft) return { valid: false }

    if (question.options === null) {
      if (draft.text.length === 0 && !question.required) continue
      if (!isValidAnswerText(draft.text)) return { valid: false }
      answers[question.id] = [draft.text]
      continue
    }

    const optionLabels = new Set(question.options.map((option) => option.label))
    const questionAnswers: string[] = []
    const seenAnswers = new Set<string>()

    for (const selected of draft.selected) {
      if (!optionLabels.has(selected) || seenAnswers.has(selected)) {
        return { valid: false }
      }
      seenAnswers.add(selected)
      questionAnswers.push(selected)
    }

    if (!question.multiple && questionAnswers.length > 1) return { valid: false }

    if (draft.other.length > 0) {
      if (!question.allowsOther || !isValidAnswerText(draft.other)) {
        return { valid: false }
      }
      if (!question.multiple && questionAnswers.length > 0) return { valid: false }
      if (!seenAnswers.has(draft.other)) questionAnswers.push(draft.other)
    }

    if (questionAnswers.length === 0) {
      if (question.required) return { valid: false }
      continue
    }
    answers[question.id] = questionAnswers
  }

  return { valid: true, answers }
}

export function buildHostUserInputSubmitResponse(
  request: AgentHostInteractionRequest,
  drafts: HostUserInputDrafts,
): AgentHostUserInputSubmitResponse | null {
  const validation = validateHostUserInputForm(request, drafts)
  if (!validation.valid) return null

  return {
    type: 'user_input',
    action: 'submit',
    answers: validation.answers,
    ...responseIdentity(request),
  }
}

export function summarizeHostUnifiedDiff(unifiedDiff: string): HostUnifiedDiffSummary {
  if (unifiedDiff.length === 0) {
    return {
      additions: 0,
      deletions: 0,
      lineCount: 0,
      preview: '',
      truncated: false,
    }
  }

  const lines = unifiedDiff.replace(/\r\n?/g, '\n').split('\n')
  let additions = 0
  let deletions = 0

  for (const line of lines) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions += 1
    if (line.startsWith('-') && !line.startsWith('---')) deletions += 1
  }

  const linePreview = lines.slice(0, MAX_DIFF_PREVIEW_LINES).join('\n')
  const preview = linePreview.slice(0, MAX_DIFF_PREVIEW_CHARACTERS)

  return {
    additions,
    deletions,
    lineCount: lines.length,
    preview,
    truncated: lines.length > MAX_DIFF_PREVIEW_LINES || linePreview.length > preview.length,
  }
}

interface FormState {
  readonly requestKey: string
  readonly drafts: HostUserInputDrafts
}

interface RequestPresentation {
  readonly title: string
  readonly icon: React.ComponentType<{ className?: string }>
}

const REQUEST_PRESENTATIONS: Record<
  AgentHostInteractionRequest['interaction']['kind'],
  RequestPresentation
> = {
  command_execution: { title: '命令执行需要确认', icon: Terminal },
  file_change: { title: '文件变更需要确认', icon: FileDiff },
  permissions: { title: '权限需要确认', icon: ShieldCheck },
  user_input: { title: '需要你的输入', icon: CircleHelp },
}

const FILE_CHANGE_LABELS = {
  create: 'Create',
  update: 'Update',
  delete: 'Delete',
  rename: 'Rename',
} as const

export function HostInteractionBanner({
  request,
  busy,
  onRespond,
}: HostInteractionBannerProps): React.ReactElement {
  const requestKey = getHostInteractionRequestKey(request)
  const [claimedRequestKey, setClaimedRequestKey] = React.useState<string | null>(null)
  const claimedRequestKeyRef = React.useRef<string | null>(null)
  const [formState, setFormState] = React.useState<FormState>(() => ({
    requestKey,
    drafts: createHostUserInputDrafts(request),
  }))
  const fieldPrefix = React.useId()

  const drafts = formState.requestKey === requestKey
    ? formState.drafts
    : createHostUserInputDrafts(request)
  const responseLocked = claimedRequestKey === requestKey
  const controlsDisabled = busy || responseLocked
  const presentation = REQUEST_PRESENTATIONS[request.interaction.kind]
  const RequestIcon = presentation.icon
  const validation = validateHostUserInputForm(request, drafts)

  React.useEffect(() => {
    setFormState((current) => current.requestKey === requestKey
      ? current
      : { requestKey, drafts: createHostUserInputDrafts(request) })
  }, [request, requestKey])

  const releaseRejectedClaim = React.useCallback((claimedKey: string): void => {
    if (claimedRequestKeyRef.current !== claimedKey) return
    claimedRequestKeyRef.current = null
    setClaimedRequestKey((current) => current === claimedKey ? null : current)
  }, [])

  const respond = React.useCallback((response: AgentHostInteractionResponse): void => {
    const claim = claimHostInteractionResponse(request, busy, claimedRequestKeyRef.current)
    if (!claim.accepted || !claim.claimedRequestKey) return

    const claimedKey = claim.claimedRequestKey
    claimedRequestKeyRef.current = claimedKey
    setClaimedRequestKey(claimedKey)

    try {
      const result = onRespond(response)
      if (result && typeof result.then === 'function') {
        void Promise.resolve(result).catch(() => releaseRejectedClaim(claimedKey))
      }
    } catch {
      releaseRejectedClaim(claimedKey)
    }
  }, [busy, onRespond, releaseRejectedClaim, request])

  const updateQuestionDraft = React.useCallback((
    questionId: string,
    update: (draft: HostUserInputQuestionDraft) => HostUserInputQuestionDraft,
  ): void => {
    setFormState((current) => {
      const currentDrafts = current.requestKey === requestKey
        ? current.drafts
        : createHostUserInputDrafts(request)
      const questionDraft = currentDrafts[questionId]
      if (!questionDraft) return { requestKey, drafts: currentDrafts }

      return {
        requestKey,
        drafts: {
          ...currentDrafts,
          [questionId]: update(questionDraft),
        },
      }
    })
  }, [request, requestKey])

  const handleApproval = (action: AgentHostApprovalAction): void => {
    const response = buildHostApprovalResponse(request, action)
    if (response) respond(response)
  }

  const handleCancel = (): void => {
    const response = buildHostUserInputCancelResponse(request)
    if (response) respond(response)
  }

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const response = buildHostUserInputSubmitResponse(request, drafts)
    if (response) respond(response)
  }

  return (
    <section
      role="region"
      aria-label={presentation.title}
      className="mx-4 mb-3 min-w-0 max-w-full overflow-hidden rounded-md border border-border/60 bg-background/95 shadow-sm"
    >
      <header className="flex min-w-0 items-center gap-2 border-b border-border/50 px-3 py-2">
        <RequestIcon className="size-4 shrink-0 text-primary" />
        <h2 className="min-w-0 flex-1 text-sm font-medium text-foreground break-words [overflow-wrap:anywhere]">
          {presentation.title}
        </h2>
      </header>

      {request.interaction.kind === 'command_execution' && (
        <CommandRequestContent request={request.interaction} />
      )}

      {request.interaction.kind === 'file_change' && (
        <FileChangeRequestContent request={request.interaction} />
      )}

      {request.interaction.kind === 'permissions' && (
        <PermissionsRequestContent request={request.interaction} />
      )}

      {request.interaction.kind === 'user_input' ? (
        <form onSubmit={handleSubmit}>
          <div className="max-h-72 min-w-0 overflow-y-auto px-3">
            {request.interaction.questions.map((question, index) => (
              <UserInputQuestionField
                key={question.id}
                question={question}
                index={index}
                fieldPrefix={fieldPrefix}
                draft={drafts[question.id] ?? { selected: [], text: '', other: '' }}
                disabled={controlsDisabled}
                onChange={(update) => updateQuestionDraft(question.id, update)}
              />
            ))}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-border/50 px-3 py-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 px-2.5 text-xs text-muted-foreground"
              disabled={controlsDisabled}
              onClick={handleCancel}
            >
              <X className="size-3.5" />
              取消
            </Button>
            <Button
              type="submit"
              size="sm"
              className="h-7 px-3 text-xs"
              disabled={controlsDisabled || !validation.valid}
            >
              <Send className="size-3.5" />
              提交
            </Button>
          </div>
        </form>
      ) : (
        <ApprovalActions disabled={controlsDisabled} onAction={handleApproval} />
      )}
    </section>
  )
}

function DetailRow({
  label,
  children,
  mono = false,
}: React.PropsWithChildren<{ readonly label: string; readonly mono?: boolean }>): React.ReactElement {
  return (
    <div className="grid min-w-0 grid-cols-[4.25rem_minmax(0,1fr)] gap-2 text-xs">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={`min-w-0 break-words [overflow-wrap:anywhere] ${mono ? 'font-mono' : ''}`}>
        {children}
      </dd>
    </div>
  )
}

function CommandRequestContent({
  request,
}: {
  readonly request: Extract<
    AgentHostInteractionRequest['interaction'],
    { readonly kind: 'command_execution' }
  >
}): React.ReactElement {
  return (
    <div className="min-w-0 space-y-2 px-3 py-2.5">
      <pre className="max-h-28 min-w-0 max-w-full overflow-x-auto overflow-y-auto rounded-sm bg-muted/50 px-2.5 py-2 text-xs font-mono whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
        {request.command}
      </pre>
      <dl className="min-w-0 space-y-1.5">
        <DetailRow label="CWD" mono>{request.cwd}</DetailRow>
        {request.reason && <DetailRow label="Reason">{request.reason}</DetailRow>}
      </dl>
    </div>
  )
}

function FileChangeRequestContent({
  request,
}: {
  readonly request: Extract<
    AgentHostInteractionRequest['interaction'],
    { readonly kind: 'file_change' }
  >
}): React.ReactElement {
  return (
    <div className="min-w-0 px-3 py-2.5">
      {(request.reason || request.grantRoot) && (
        <dl className="mb-2 min-w-0 space-y-1.5">
          {request.reason && <DetailRow label="Reason">{request.reason}</DetailRow>}
          {request.grantRoot && <DetailRow label="Grant root" mono>{request.grantRoot}</DetailRow>}
        </dl>
      )}
      <div className="max-h-72 min-w-0 divide-y divide-border/50 overflow-y-auto border-y border-border/50">
        {request.changes.map((change) => {
          const summary = summarizeHostUnifiedDiff(change.unifiedDiff)
          return (
            <div key={`${change.kind}:${change.path}`} className="min-w-0 space-y-1.5 py-2">
              <div className="flex min-w-0 items-start gap-2 text-xs">
                <FileDiff className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-[10px] font-medium text-foreground">
                  {FILE_CHANGE_LABELS[change.kind]}
                </span>
                <span className="min-w-0 flex-1 font-mono break-words [overflow-wrap:anywhere]">
                  {change.path}
                  {change.kind === 'rename' && (
                    <>
                      <span className="px-1 text-muted-foreground">-&gt;</span>
                      {change.destinationPath}
                    </>
                  )}
                </span>
              </div>
              <div className="text-[11px] text-muted-foreground">
                Diff: +{summary.additions} / -{summary.deletions} · {summary.lineCount} lines
                {summary.truncated ? ' · preview truncated' : ''}
              </div>
              {summary.preview && (
                <pre className="max-h-[120px] min-w-0 max-w-full overflow-x-auto overflow-y-auto rounded-sm bg-muted/40 px-2 py-1.5 text-[11px] font-mono whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
                  {summary.preview}
                  {summary.truncated ? '\n...' : ''}
                </pre>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function PermissionsRequestContent({
  request,
}: {
  readonly request: Extract<
    AgentHostInteractionRequest['interaction'],
    { readonly kind: 'permissions' }
  >
}): React.ReactElement {
  return (
    <div className="min-w-0 space-y-2 px-3 py-2.5">
      <dl className="min-w-0 space-y-1.5">
        <DetailRow label="CWD" mono>{request.cwd}</DetailRow>
        {request.reason && <DetailRow label="Reason">{request.reason}</DetailRow>}
      </dl>
      <div className="max-h-56 min-w-0 divide-y divide-border/50 overflow-y-auto border-y border-border/50">
        {request.requestedPermissionProfile.network && (
          <PermissionLine icon={Globe2} label="Network" value="Outbound" />
        )}
        {request.requestedPermissionProfile.fileSystem.map((permission) => (
          <PermissionLine
            key={`${permission.access}:${permission.path}`}
            icon={FolderOpen}
            label={permission.access === 'read' ? 'Read' : 'Write'}
            value={permission.path}
            mono
          />
        ))}
      </div>
    </div>
  )
}

function PermissionLine({
  icon: Icon,
  label,
  value,
  mono = false,
}: {
  readonly icon: React.ComponentType<{ className?: string }>
  readonly label: string
  readonly value: string
  readonly mono?: boolean
}): React.ReactElement {
  return (
    <div className="grid min-w-0 grid-cols-[1rem_4.25rem_minmax(0,1fr)] items-start gap-2 py-1.5 text-xs">
      <Icon className="mt-0.5 size-3.5 text-muted-foreground" />
      <span className="font-medium text-foreground">{label}</span>
      <span className={`min-w-0 break-words [overflow-wrap:anywhere] ${mono ? 'font-mono' : ''}`}>
        {value}
      </span>
    </div>
  )
}

function UserInputQuestionField({
  question,
  index,
  fieldPrefix,
  draft,
  disabled,
  onChange,
}: {
  readonly question: AgentHostUserInputQuestion
  readonly index: number
  readonly fieldPrefix: string
  readonly draft: HostUserInputQuestionDraft
  readonly disabled: boolean
  readonly onChange: (
    update: (draft: HostUserInputQuestionDraft) => HostUserInputQuestionDraft,
  ) => void
}): React.ReactElement {
  const inputId = `${fieldPrefix}-question-${index}`

  const toggleOption = (label: string): void => {
    onChange((current) => toggleHostUserInputOption(question, current, label))
  }

  return (
    <fieldset className="min-w-0 border-t border-border/50 py-2.5 first:border-t-0">
      <legend className="sr-only">{question.header}</legend>
      <div className="mb-2 min-w-0">
        <div className="flex min-w-0 items-baseline gap-1.5 text-[11px] text-muted-foreground">
          <span className="min-w-0 font-medium break-words [overflow-wrap:anywhere]">
            {question.header}
          </span>
          {!question.required && <span className="shrink-0 font-normal">可选</span>}
        </div>
        <label
          htmlFor={question.options === null ? inputId : undefined}
          className="mt-0.5 block min-w-0 text-xs text-foreground break-words [overflow-wrap:anywhere]"
        >
          {question.question}
        </label>
      </div>

      {question.options === null ? (
        <div className="flex min-w-0 items-center gap-2">
          {question.isSecret
            ? <KeyRound className="size-3.5 shrink-0 text-muted-foreground" />
            : <CircleHelp className="size-3.5 shrink-0 text-muted-foreground" />}
          <Input
            id={inputId}
            name={question.id}
            type={question.isSecret ? 'password' : 'text'}
            autoComplete={question.isSecret ? 'off' : undefined}
            maxLength={MAX_ANSWER_LENGTH}
            className="h-8 min-w-0 text-xs"
            value={draft.text}
            disabled={disabled}
            onChange={(event) => onChange((current) => ({
              ...current,
              text: event.target.value,
            }))}
          />
        </div>
      ) : (
        <div className="min-w-0 space-y-1.5">
          {question.options.map((option) => {
            const selected = draft.selected.includes(option.label)
            return (
              <Button
                key={option.label}
                type="button"
                variant={selected ? 'secondary' : 'outline'}
                size="sm"
                className="h-auto w-full min-w-0 justify-start px-2.5 py-2 text-left whitespace-normal"
                aria-pressed={selected}
                disabled={disabled}
                onClick={() => toggleOption(option.label)}
              >
                {selected
                  ? <CheckSquare2 className="size-3.5 shrink-0" />
                  : <Square className="size-3.5 shrink-0" />}
                <span className="min-w-0 flex-1">
                  <span className="block min-w-0 text-xs font-medium break-words [overflow-wrap:anywhere]">
                    {option.label}
                  </span>
                  {option.description && (
                    <span className="mt-0.5 block min-w-0 text-[11px] font-normal text-muted-foreground break-words [overflow-wrap:anywhere]">
                      {option.description}
                    </span>
                  )}
                </span>
              </Button>
            )
          })}

          {question.allowsOther && (
            <div className="flex min-w-0 items-center gap-2 pt-0.5">
              <CircleHelp className="size-3.5 shrink-0 text-muted-foreground" />
              <Input
                id={`${inputId}-other`}
                name={`${question.id}-other`}
                type="text"
                maxLength={MAX_ANSWER_LENGTH}
                className="h-8 min-w-0 text-xs"
                placeholder="其他"
                value={draft.other}
                disabled={disabled}
                onChange={(event) => onChange((current) => (
                  updateHostUserInputOther(question, current, event.target.value)
                ))}
              />
            </div>
          )}
        </div>
      )}
    </fieldset>
  )
}

function ApprovalActions({
  disabled,
  onAction,
}: {
  readonly disabled: boolean
  readonly onAction: (action: AgentHostApprovalAction) => void
}): React.ReactElement {
  return (
    <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-border/50 px-3 py-2">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 px-2.5 text-xs text-muted-foreground"
        disabled={disabled}
        onClick={() => onAction('cancel')}
      >
        <X className="size-3.5" />
        取消
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="h-7 px-2.5 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
        disabled={disabled}
        onClick={() => onAction('deny')}
      >
        <Ban className="size-3.5" />
        拒绝
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="h-7 px-2.5 text-xs"
        disabled={disabled}
        onClick={() => onAction('allow_session')}
      >
        <ShieldCheck className="size-3.5" />
        允许本会话
      </Button>
      <Button
        type="button"
        size="sm"
        className="h-7 px-3 text-xs"
        disabled={disabled}
        onClick={() => onAction('allow_once')}
      >
        <Check className="size-3.5" />
        允许一次
      </Button>
    </div>
  )
}
