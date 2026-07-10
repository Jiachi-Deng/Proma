import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type {
  AgentHostApprovalAction,
  AgentHostInteraction,
  AgentHostInteractionRequest,
} from '@proma/shared'
import { parseAgentHostInteractionResponse } from '@proma/shared'
import {
  HostInteractionBanner,
  buildHostApprovalResponse,
  buildHostUserInputCancelResponse,
  buildHostUserInputSubmitResponse,
  claimHostInteractionResponse,
  createHostUserInputDrafts,
  summarizeHostUnifiedDiff,
  toggleHostUserInputOption,
  updateHostUserInputOther,
  validateHostUserInputForm,
  type HostUserInputDrafts,
} from './HostInteractionBanner'

const baseEnvelope = {
  schemaVersion: 1 as const,
  requestId: 'proma-request-1',
  runtime: 'codex-app-server' as const,
  sessionId: 'session-1',
  runId: 'run-1',
  providerSessionId: 'thread-1',
  turnId: 'turn-1',
  itemId: 'item-1',
  createdAt: 1_725_000_000_000,
}

function hostRequest<TInteraction extends AgentHostInteraction>(
  interaction: TInteraction,
  identity: Partial<Pick<
    AgentHostInteractionRequest,
    'requestId' | 'sessionId' | 'turnId' | 'itemId'
  >> = {},
): AgentHostInteractionRequest & { readonly interaction: TInteraction } {
  return { ...baseEnvelope, ...identity, interaction }
}

const commandRequest = hostRequest({
  kind: 'command_execution',
  command: 'bun test apps/electron/src/renderer',
  cwd: '/workspace/proma',
  reason: 'Run the targeted suite',
})

const fileChangeRequest = hostRequest({
  kind: 'file_change',
  reason: 'Apply the reviewed patch',
  grantRoot: '/workspace/proma',
  changes: [
    {
      kind: 'update',
      path: '/workspace/proma/src/index.ts',
      unifiedDiff: '--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1 @@\n-old\n+new\n',
    },
    {
      kind: 'rename',
      path: '/workspace/proma/src/old.ts',
      destinationPath: '/workspace/proma/src/new.ts',
      unifiedDiff: '',
    },
  ],
})

const permissionsRequest = hostRequest({
  kind: 'permissions',
  cwd: '/workspace/proma',
  reason: 'Fetch and update generated sources',
  requestedPermissionProfile: {
    network: { access: 'outbound' },
    fileSystem: [
      { path: '/workspace/proma/packages/shared', access: 'read' },
      { path: '/workspace/proma/apps/electron/src', access: 'write' },
    ],
  },
})

const userInputRequest = hostRequest({
  kind: 'user_input',
  questions: [
    {
      id: 'detail-level',
      header: 'Detail',
      question: 'How much detail should be included?',
      required: true,
      multiple: true,
      allowsOther: true,
      isSecret: false,
      options: [
        { label: 'Concise', description: 'Only the result' },
        { label: 'Detailed', description: 'Result and rationale' },
      ],
    },
    {
      id: 'access-token',
      header: 'Token',
      question: 'Provide the temporary token',
      required: true,
      multiple: false,
      allowsOther: true,
      isSecret: true,
      options: null,
    },
  ],
})

const optionalSingleInputRequest = hostRequest({
  kind: 'user_input',
  questions: [
    {
      id: 'format',
      header: 'Format',
      question: 'Choose an output format',
      required: false,
      multiple: false,
      allowsOther: true,
      isSecret: false,
      options: [
        { label: 'Markdown', description: 'A Markdown document' },
        { label: 'HTML', description: 'An HTML document' },
      ],
    },
    {
      id: 'notes',
      header: 'Notes',
      question: 'Add any optional notes',
      required: false,
      multiple: false,
      allowsOther: true,
      isSecret: false,
      options: null,
    },
  ],
})

function renderBanner(
  request: AgentHostInteractionRequest,
  busy = false,
): string {
  return renderToStaticMarkup(
    <HostInteractionBanner request={request} busy={busy} onRespond={() => undefined} />,
  )
}

function openingButtonTag(html: string, label: string): string {
  const labelIndex = html.indexOf(label)
  if (labelIndex === -1) return ''
  const start = html.lastIndexOf('<button', labelIndex)
  const end = html.indexOf('>', start)
  return start === -1 || end === -1 ? '' : html.slice(start, end + 1)
}

describe('HostInteractionBanner rendering', () => {
  test('renders command, cwd, and reason in the trusted command banner', () => {
    const html = renderBanner(commandRequest)

    expect(html).toContain('命令执行需要确认')
    expect(html).toContain(commandRequest.interaction.command)
    expect(html).toContain(commandRequest.interaction.cwd)
    expect(html).toContain(commandRequest.interaction.reason!)
    expect(html).toContain('允许一次')
    expect(html).toContain('允许本会话')
    expect(html).toContain('拒绝')
    expect(html).toContain('取消')
  })

  test('renders file paths, kinds, rename destination, and bounded diff summary', () => {
    const html = renderBanner(fileChangeRequest)

    expect(html).toContain('文件变更需要确认')
    expect(html).toContain('/workspace/proma/src/index.ts')
    expect(html).toContain('/workspace/proma/src/old.ts')
    expect(html).toContain('/workspace/proma/src/new.ts')
    expect(html).toContain('Update')
    expect(html).toContain('Rename')
    expect(html).toContain('Diff: +1 / -1')
    expect(html).toContain('max-h-[120px]')
  })

  test('renders requested Network, Read, and Write permissions', () => {
    const html = renderBanner(permissionsRequest)

    expect(html).toContain('权限需要确认')
    expect(html).toContain('Network')
    expect(html).toContain('Outbound')
    expect(html).toContain('Read')
    expect(html).toContain('/workspace/proma/packages/shared')
    expect(html).toContain('Write')
    expect(html).toContain('/workspace/proma/apps/electron/src')
  })

  test('renders question options, other input, and secret as password without secret data attributes', () => {
    const html = renderBanner(userInputRequest)

    expect(html).toContain('需要你的输入')
    expect(html).toContain('Detail')
    expect(html).toContain('Concise')
    expect(html).toContain('Only the result')
    expect(html).toContain('placeholder="其他"')
    expect(html).toContain('name="access-token"')
    expect(html).toContain('type="password"')
    expect(html).not.toContain('data-secret')
    expect(html).not.toContain('data-answer')
    expect(html).not.toContain('isSecret')
  })

  test('marks only optional questions with lightweight text', () => {
    const optionalHtml = renderBanner(optionalSingleInputRequest)
    const requiredHtml = renderBanner(userInputRequest)

    expect(optionalHtml).toContain('可选')
    expect(optionalHtml).toContain('flex min-w-0 items-baseline gap-1.5')
    expect(requiredHtml).not.toContain('可选')
  })
})

describe('HostInteractionBanner response builders', () => {
  test('maps every approval action and interaction kind', () => {
    const actions: AgentHostApprovalAction[] = [
      'allow_once',
      'allow_session',
      'deny',
      'cancel',
    ]

    for (const request of [commandRequest, fileChangeRequest, permissionsRequest]) {
      for (const action of actions) {
        const response = buildHostApprovalResponse(request, action)
        expect(response?.type).toBe('approval')
        expect(response?.interactionKind).toBe(request.interaction.kind)
        expect(response?.action).toBe(action)
        expect(parseAgentHostInteractionResponse(response, request)).toBe(response)
      }
    }

    expect(buildHostApprovalResponse(userInputRequest, 'allow_once')).toBeNull()
  })

  test('copies the four request identities into every response', () => {
    const identity = {
      requestId: 'request-four',
      sessionId: 'session-four',
      turnId: 'turn-four',
      itemId: 'item-four',
    }
    const approvalRequest = hostRequest(commandRequest.interaction, identity)
    const inputRequest = hostRequest(userInputRequest.interaction, identity)
    const drafts: HostUserInputDrafts = {
      'detail-level': { selected: ['Detailed'], text: '', other: '' },
      'access-token': { selected: [], text: 'private-token', other: '' },
    }

    const approval = buildHostApprovalResponse(approvalRequest, 'allow_once')
    const cancel = buildHostUserInputCancelResponse(inputRequest)
    const submit = buildHostUserInputSubmitResponse(inputRequest, drafts)

    expect(approval).toMatchObject(identity)
    expect(cancel).toMatchObject(identity)
    expect(submit).toMatchObject(identity)
    expect(parseAgentHostInteractionResponse(approval, approvalRequest)).toBe(approval)
    expect(parseAgentHostInteractionResponse(cancel, inputRequest)).toBe(cancel)
    expect(parseAgentHostInteractionResponse(submit, inputRequest)).toBe(submit)
  })

  test('validates and builds answers by question ID, including options and other', () => {
    const initialDrafts = createHostUserInputDrafts(userInputRequest)
    expect(Object.keys(initialDrafts)).toEqual(['detail-level', 'access-token'])
    expect(validateHostUserInputForm(userInputRequest, initialDrafts)).toEqual({ valid: false })

    const drafts: HostUserInputDrafts = {
      'detail-level': {
        selected: ['Detailed'],
        text: '',
        other: 'Include migration notes',
      },
      'access-token': {
        selected: [],
        text: ' private-token ',
        other: '',
      },
    }
    const validation = validateHostUserInputForm(userInputRequest, drafts)

    expect(validation).toEqual({
      valid: true,
      answers: {
        'detail-level': ['Detailed', 'Include migration notes'],
        'access-token': [' private-token '],
      },
    })
    expect(buildHostUserInputSubmitResponse(userInputRequest, drafts)).toMatchObject({
      type: 'user_input',
      action: 'submit',
      answers: validation.valid ? validation.answers : {},
    })
  })

  test('rejects unknown options, blank secrets, and answers for the wrong request kind', () => {
    expect(validateHostUserInputForm(userInputRequest, {
      'detail-level': { selected: ['Unknown'], text: '', other: '' },
      'access-token': { selected: [], text: 'secret', other: '' },
    })).toEqual({ valid: false })
    expect(validateHostUserInputForm(userInputRequest, {
      'detail-level': { selected: ['Concise'], text: '', other: '' },
      'access-token': { selected: [], text: '   ', other: '' },
    })).toEqual({ valid: false })
    expect(buildHostUserInputSubmitResponse(commandRequest, {})).toBeNull()
    expect(buildHostUserInputCancelResponse(commandRequest)).toBeNull()
  })

  test('omits unanswered optional questions and rejects invalid supplied optional text', () => {
    const initialDrafts = createHostUserInputDrafts(optionalSingleInputRequest)

    expect(validateHostUserInputForm(optionalSingleInputRequest, initialDrafts)).toEqual({
      valid: true,
      answers: {},
    })
    expect(buildHostUserInputSubmitResponse(optionalSingleInputRequest, initialDrafts))
      .toMatchObject({ answers: {} })
    expect(validateHostUserInputForm(optionalSingleInputRequest, {
      format: { selected: [], text: '', other: '   ' },
      notes: { selected: [], text: '', other: '' },
    })).toEqual({ valid: false })
  })

  test('replaces single selections while multiple selections continue to toggle', () => {
    const singleQuestion = optionalSingleInputRequest.interaction.questions[0]!
    const emptyDraft = { selected: [], text: '', other: '' }
    const markdownDraft = toggleHostUserInputOption(singleQuestion, emptyDraft, 'Markdown')
    const htmlDraft = toggleHostUserInputOption(singleQuestion, markdownDraft, 'HTML')

    expect(markdownDraft.selected).toEqual(['Markdown'])
    expect(htmlDraft.selected).toEqual(['HTML'])
    expect(toggleHostUserInputOption(singleQuestion, htmlDraft, 'HTML').selected).toEqual([])
    expect(toggleHostUserInputOption(singleQuestion, htmlDraft, 'Unknown')).toBe(htmlDraft)

    const multipleQuestion = userInputRequest.interaction.questions[0]!
    const conciseDraft = toggleHostUserInputOption(multipleQuestion, emptyDraft, 'Concise')
    const detailedDraft = toggleHostUserInputOption(multipleQuestion, conciseDraft, 'Detailed')
    expect(detailedDraft.selected).toEqual(['Concise', 'Detailed'])
    expect(toggleHostUserInputOption(multipleQuestion, detailedDraft, 'Concise').selected)
      .toEqual(['Detailed'])
  })

  test('keeps single-select custom answers mutually exclusive with listed options', () => {
    const question = optionalSingleInputRequest.interaction.questions[0]!
    const selectedDraft = { selected: ['Markdown'], text: '', other: '' }
    const customDraft = updateHostUserInputOther(question, selectedDraft, 'Plain text')

    expect(customDraft).toEqual({ selected: [], text: '', other: 'Plain text' })
    expect(toggleHostUserInputOption(question, customDraft, 'HTML')).toEqual({
      selected: ['HTML'],
      text: '',
      other: '',
    })
    expect(validateHostUserInputForm(optionalSingleInputRequest, {
      format: { selected: ['Markdown'], text: '', other: 'Plain text' },
      notes: { selected: [], text: '', other: '' },
    })).toEqual({ valid: false })
  })
})

describe('HostInteractionBanner response locking and bounds', () => {
  test('disables invalid submit and every control while externally busy', () => {
    const invalidHtml = renderBanner(userInputRequest)
    expect(openingButtonTag(invalidHtml, '提交')).toContain('disabled=""')
    expect(openingButtonTag(invalidHtml, '取消')).not.toContain('disabled=""')

    const busyApprovalHtml = renderBanner(commandRequest, true)
    for (const label of ['允许一次', '允许本会话', '拒绝', '取消']) {
      expect(openingButtonTag(busyApprovalHtml, label)).toContain('disabled=""')
    }

    const busyInputHtml = renderBanner(userInputRequest, true)
    expect(openingButtonTag(busyInputHtml, '提交')).toContain('disabled=""')
    expect(openingButtonTag(busyInputHtml, '取消')).toContain('disabled=""')
  })

  test('accepts only the first same-request response claim and blocks busy claims', () => {
    const first = claimHostInteractionResponse(commandRequest, false, null)
    expect(first.accepted).toBe(true)
    expect(first.claimedRequestKey).not.toBeNull()

    const duplicate = claimHostInteractionResponse(
      commandRequest,
      false,
      first.claimedRequestKey,
    )
    expect(duplicate).toEqual({
      accepted: false,
      claimedRequestKey: first.claimedRequestKey,
    })
    expect(claimHostInteractionResponse(commandRequest, true, null)).toEqual({
      accepted: false,
      claimedRequestKey: null,
    })

    const nextRequest = hostRequest(commandRequest.interaction, { itemId: 'item-2' })
    expect(claimHostInteractionResponse(
      nextRequest,
      false,
      first.claimedRequestKey,
    ).accepted).toBe(true)
  })

  test('bounds long diff text and renders overflow-safe command, path, diff, and option classes', () => {
    const longLine = 'x'.repeat(10_000)
    const diffSummary = summarizeHostUnifiedDiff(`@@ -1 +1 @@\n-${longLine}\n+${longLine}y\n`)
    expect(diffSummary.preview.length).toBeLessThanOrEqual(4_000)
    expect(diffSummary.truncated).toBe(true)

    const longCommandHtml = renderBanner(hostRequest({
      ...commandRequest.interaction,
      command: longLine,
      cwd: `/${'path/'.repeat(500)}workspace`,
    }))
    expect(longCommandHtml).toContain('min-w-0 max-w-full')
    expect(longCommandHtml).toContain('whitespace-pre-wrap break-words [overflow-wrap:anywhere]')

    const longFileHtml = renderBanner(hostRequest({
      ...fileChangeRequest.interaction,
      changes: [{
        kind: 'update',
        path: `/${'nested/'.repeat(300)}file.ts`,
        unifiedDiff: `@@ -1 +1 @@\n-${longLine}\n+${longLine}y\n`,
      }],
    }))
    expect(longFileHtml).toContain('max-h-[120px] min-w-0 max-w-full')
    expect(longFileHtml).toContain('[overflow-wrap:anywhere]')

    const longOptionHtml = renderBanner(hostRequest({
      kind: 'user_input',
      questions: [{
        id: 'long-option',
        header: 'Choice',
        question: 'Select one',
        required: true,
        multiple: false,
        allowsOther: false,
        isSecret: false,
        options: [{ label: 'L'.repeat(500), description: 'D'.repeat(1_000) }],
      }],
    }))
    expect(longOptionHtml).toContain('whitespace-normal')
    expect(longOptionHtml).toContain('break-words [overflow-wrap:anywhere]')
  })
})
