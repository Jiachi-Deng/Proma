import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type {
  AgentPresentationApprovalItem,
  AgentPresentationApprovalKind,
  AgentPresentationApprovalState,
} from '@proma/shared'
import { PresentationApprovalBlock } from './PresentationApprovalBlock'

const requestId = 'private-approval-request-do-not-render'

function approvalItem(
  approvalKind: AgentPresentationApprovalKind,
  state: AgentPresentationApprovalState,
  overrides: Partial<AgentPresentationApprovalItem> = {},
): AgentPresentationApprovalItem {
  return {
    schemaVersion: 1,
    projectionVersion: 1,
    id: `approval:${approvalKind}:${state}`,
    kind: 'approval',
    durability: 'persistent',
    timestamp: 1_725_000_000_000,
    source: {
      runtime: 'codex-app-server',
      sessionId: 'session-1',
      turnId: 'turn-1',
    },
    requestId,
    approvalKind,
    state,
    ...overrides,
  }
}

function renderApproval(item: AgentPresentationApprovalItem): string {
  return renderToStaticMarkup(<PresentationApprovalBlock item={item} />)
}

describe('PresentationApprovalBlock', () => {
  test('renders every approval category with a distinct icon and Chinese label', () => {
    const categories: readonly [
      AgentPresentationApprovalKind,
      string,
      string,
    ][] = [
      ['command', '命令审批', 'lucide-terminal'],
      ['fileChange', '文件变更审批', 'lucide-file-pen-line'],
      ['permission', '权限审批', 'lucide-shield'],
      ['userInput', '用户输入', 'lucide-message-circle-question'],
    ]

    for (const [kind, label, iconClass] of categories) {
      const html = renderApproval(approvalItem(kind, 'pending'))
      expect(html).toContain(label)
      expect(html).toContain(iconClass)
    }
  })

  test('renders every historical state with a distinct icon and Chinese label', () => {
    const states: readonly [
      AgentPresentationApprovalState,
      string,
      string,
    ][] = [
      ['pending', '等待审批', 'lucide-clock3'],
      ['approved', '已批准', 'lucide-circle-check'],
      ['denied', '已拒绝', 'lucide-circle-x'],
      ['canceled', '已取消', 'lucide-circle-slash2'],
      ['expired', '已过期', 'lucide-timer-off'],
    ]

    for (const [state, label, iconClass] of states) {
      const html = renderApproval(approvalItem('command', state))
      expect(html).toContain(label)
      expect(html).toContain(iconClass)
    }
  })

  test('is read-only and exposes only the approved presentation data attributes', () => {
    const item = approvalItem('fileChange', 'approved')
    const html = renderApproval(item)
    const dataAttributes = [...html.matchAll(/\s(data-[a-z-]+)=/g)].map(match => match[1])

    expect(html).toContain('data-presentation-kind="approval"')
    expect(html).toContain(`data-presentation-item-id="${item.id}"`)
    expect(dataAttributes).toEqual([
      'data-presentation-kind',
      'data-presentation-item-id',
    ])
    expect(html).not.toContain('<button')
    expect(html).not.toContain(requestId)
  })

  test('renders an untrusted title as escaped visible text', () => {
    const maliciousTitle = '<img src=x onerror="alert(1)"><script>steal()</script>'
    const html = renderApproval(approvalItem('permission', 'denied', {
      title: maliciousTitle,
    }))

    expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;')
    expect(html).toContain('&lt;script&gt;steal()&lt;/script&gt;')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<script>')
  })

  test('contains no preload calls or request identity rendering path', () => {
    const source = readFileSync(new URL('./PresentationApprovalBlock.tsx', import.meta.url), 'utf8')

    expect(source).not.toContain('electronAPI')
    expect(source).not.toContain('requestId')
    expect(source).not.toContain('<button')
  })
})
