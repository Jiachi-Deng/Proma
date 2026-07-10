import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Provider, createStore } from 'jotai'
import { TooltipProvider } from '@/components/ui/tooltip'
import { thinkingExpandedAtom } from '@/atoms/chat-atoms'
import { PresentationMessageHistory } from './PresentationMessageHistory'
import type { PresentationHistoryGroup } from './agent-presentation-history'

const groups: readonly PresentationHistoryGroup[] = [
  {
    type: 'user',
    id: 'message:user:1',
    timestamp: 1_725_000_000_000,
    text: 'Explain the migration',
  },
  {
    type: 'assistant',
    id: 'reasoning:1',
    timestamp: 1_725_000_000_100,
    reasoning: [{
      id: 'reasoning:1',
      timestamp: 1_725_000_000_100,
      text: 'Check the stable event log first.',
      summary: false,
    }],
    messages: [{
      id: 'message:assistant:1',
      timestamp: 1_725_000_000_200,
      text: 'Use the **Presentation** sidecar.',
    }],
    usage: {
      schemaVersion: 1,
      projectionVersion: 1,
      id: 'usage:1',
      kind: 'usage',
      durability: 'persistent',
      timestamp: 1_725_000_000_300,
      source: { runtime: 'codex-app-server', sessionId: 'session-1' },
      scope: 'turn',
      total: {
        totalTokens: 1_024,
        inputTokens: 700,
        cachedInputTokens: 200,
        outputTokens: 324,
        reasoningTokens: 124,
      },
    },
    status: {
      schemaVersion: 1,
      projectionVersion: 1,
      id: 'status:1',
      kind: 'status',
      durability: 'persistent',
      timestamp: 1_725_000_000_400,
      source: { runtime: 'codex-app-server', sessionId: 'session-1' },
      scope: 'turn',
      state: 'interrupted',
    },
  },
]

describe('PresentationMessageHistory', () => {
  test('renders the migrated text, reasoning, usage, and status families', () => {
    const store = createStore()
    store.set(thinkingExpandedAtom, true)
    const html = renderToStaticMarkup(
      <Provider store={store}>
        <TooltipProvider>
          <PresentationMessageHistory
            groups={groups}
            runtimeModelLabel="Codex 默认模型"
            basePath="/workspace"
          />
        </TooltipProvider>
      </Provider>,
    )

    expect(html).toContain('data-presentation-group-id="message:user:1"')
    expect(html).toContain('Explain the migration')
    expect(html).toContain('Thinking')
    expect(html).toContain('Check the stable event log first.')
    expect(html).toContain('<strong>Presentation</strong>')
    expect(html).toContain('Codex 默认模型')
    expect(html).toContain('1,024 tokens')
    expect(html).toContain('已被用户中断')
  })
})

describe('Presentation renderer integration contract', () => {
  const agentView = readFileSync(new URL('./AgentView.tsx', import.meta.url), 'utf8')
  const agentMessages = readFileSync(new URL('./AgentMessages.tsx', import.meta.url), 'utf8')

  test('loads SDK fallback and Presentation history together through preload', () => {
    expect(agentView).toContain('Promise.all([')
    expect(agentView).toContain('getAgentSessionSDKMessages(sessionId)')
    expect(agentView).toContain('getAgentSessionPresentationItems(sessionId)')
    expect(agentView).toContain('presentationItems={persistedPresentationItems}')
    expect(agentView).toContain('setPersistedPresentationItems(null)')
  })

  test('chooses one history renderer and fails closed for live or Claude-only behavior', () => {
    expect(agentMessages).toContain('const presentationGroups = React.useMemo')
    expect(agentMessages).toContain('|| streaming')
    expect(agentMessages).toContain("group.status?.state === 'failed'")
    for (const callback of ['onFork', 'onRewind', 'onCompact']) {
      expect(agentMessages).toContain(`|| ${callback}`)
    }
    expect(agentMessages).toContain('presentationGroups ? (')
    expect(agentMessages).toContain('<PresentationMessageHistory')
    expect(agentMessages).toContain(': allGroups.map((group, idx) => {')
  })
})
