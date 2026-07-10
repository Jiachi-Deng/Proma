import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Provider, createStore } from 'jotai'
import { TooltipProvider } from '@/components/ui/tooltip'
import { thinkingExpandedAtom } from '@/atoms/chat-atoms'
import { PresentationMessageHistory } from './PresentationMessageHistory'
import {
  buildPresentationHistory,
  type PresentationHistoryGroup,
} from './agent-presentation-history'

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
    items: [
      {
        schemaVersion: 1,
        projectionVersion: 1,
        id: 'reasoning:1',
        kind: 'reasoning',
        durability: 'persistent',
        timestamp: 1_725_000_000_100,
        source: { runtime: 'codex-app-server', sessionId: 'session-1' },
        text: 'Check the stable event log first.',
        summary: false,
        state: 'completed',
      },
      {
        schemaVersion: 1,
        projectionVersion: 1,
        id: 'message:assistant:1',
        kind: 'message',
        durability: 'persistent',
        timestamp: 1_725_000_000_200,
        source: { runtime: 'codex-app-server', sessionId: 'session-1' },
        role: 'assistant',
        text: 'Use the **Presentation** sidecar.',
        state: 'completed',
      },
    ],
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
    expect(html.match(/data-presentation-kind="message"/g)).toHaveLength(2)
    expect(html).toContain('Explain the migration')
    expect(html).toContain('Thinking')
    expect(html).toContain('Check the stable event log first.')
    expect(html).toContain('<strong>Presentation</strong>')
    expect(html).toContain('Codex 默认模型')
    expect(html).toContain('1,024 tokens')
    expect(html).toContain('已被用户中断')
  })

  test('keeps tool, file change, approval, and message content in source order', () => {
    const source = { runtime: 'codex-app-server' as const, sessionId: 'session-complex' }
    const complexGroups = buildPresentationHistory([
      {
        schemaVersion: 1,
        projectionVersion: 1,
        id: 'user:complex',
        kind: 'message',
        durability: 'persistent',
        timestamp: 1,
        source,
        role: 'user',
        text: 'Make the change',
        state: 'completed',
      },
      {
        schemaVersion: 1,
        projectionVersion: 1,
        id: 'tool:complex',
        kind: 'tool',
        durability: 'persistent',
        timestamp: 2,
        source,
        callId: 'call:tool',
        category: 'command',
        name: 'Run tests',
        state: 'completed',
        output: 'ok',
      },
      {
        schemaVersion: 1,
        projectionVersion: 1,
        id: 'file:complex',
        kind: 'fileChange',
        durability: 'persistent',
        timestamp: 3,
        source,
        callId: 'call:file',
        state: 'completed',
        changes: [{ path: 'src/index.ts', operation: 'update', diff: '@@ -1 +1 @@\n-old\n+new\n' }],
      },
      {
        schemaVersion: 1,
        projectionVersion: 1,
        id: 'approval:complex',
        kind: 'approval',
        durability: 'persistent',
        timestamp: 4,
        source,
        requestId: 'request:private',
        approvalKind: 'command',
        state: 'approved',
      },
      {
        schemaVersion: 1,
        projectionVersion: 1,
        id: 'assistant:complex',
        kind: 'message',
        durability: 'persistent',
        timestamp: 5,
        source,
        role: 'assistant',
        text: 'Done',
        state: 'completed',
      },
    ])
    expect(complexGroups).not.toBeNull()
    if (!complexGroups) return

    const html = renderToStaticMarkup(
      <TooltipProvider>
        <PresentationMessageHistory groups={complexGroups} runtimeModelLabel="Codex 默认模型" />
      </TooltipProvider>,
    )

    const toolIndex = html.indexOf('Run tests')
    const fileIndex = html.indexOf('src/index.ts')
    const approvalIndex = html.indexOf('命令审批')
    const messageIndex = html.indexOf('Done')
    expect(toolIndex).toBeGreaterThan(-1)
    expect(fileIndex).toBeGreaterThan(toolIndex)
    expect(approvalIndex).toBeGreaterThan(fileIndex)
    expect(messageIndex).toBeGreaterThan(approvalIndex)
    expect(html).not.toContain('request:private')
  })

  test('restores Claude fork and rewind only for correlated mainline UUIDs', () => {
    const source = {
      runtime: 'claude-sdk' as const,
      sessionId: 'session-claude',
      eventId: 'assistant-mainline-uuid',
    }
    const claudeGroups = buildPresentationHistory([
      {
        schemaVersion: 1,
        projectionVersion: 1,
        id: 'user:claude',
        kind: 'message',
        durability: 'persistent',
        timestamp: 1,
        source: { runtime: 'claude-sdk', sessionId: 'session-claude', eventId: 'user-uuid' },
        role: 'user',
        text: 'Question',
        state: 'completed',
      },
      {
        schemaVersion: 1,
        projectionVersion: 1,
        id: 'assistant:claude',
        kind: 'message',
        durability: 'persistent',
        timestamp: 2,
        source,
        role: 'assistant',
        text: 'Answer',
        state: 'completed',
      },
    ])
    expect(claudeGroups).not.toBeNull()
    if (!claudeGroups) return

    const withActions = renderToStaticMarkup(
      <TooltipProvider>
        <PresentationMessageHistory
          groups={claudeGroups}
          actionableAssistantEventIds={new Set(['assistant-mainline-uuid'])}
          onFork={() => undefined}
          onRewind={() => undefined}
        />
      </TooltipProvider>,
    )
    const withoutActions = renderToStaticMarkup(
      <TooltipProvider>
        <PresentationMessageHistory
          groups={claudeGroups}
          actionableAssistantEventIds={new Set()}
          onFork={() => undefined}
          onRewind={() => undefined}
        />
      </TooltipProvider>,
    )

    expect(withActions).toContain('lucide-split')
    expect(withActions).toContain('lucide-undo2')
    expect(withActions).toContain('按当前模型从此处分叉')
    expect(withActions).toContain('回退到此处')
    expect(withoutActions).not.toContain('lucide-split')
    expect(withoutActions).not.toContain('lucide-undo2')
  })

  test('preserves the legacy Claude duration footer without duplicating token badges', () => {
    const claudeGroups = buildPresentationHistory([
      {
        schemaVersion: 1,
        projectionVersion: 1,
        id: 'user:footer',
        kind: 'message',
        durability: 'persistent',
        timestamp: 1,
        source: { runtime: 'claude-sdk', sessionId: 'session-footer', eventId: 'user-footer' },
        role: 'user',
        text: 'Question',
        state: 'completed',
      },
      {
        schemaVersion: 1,
        projectionVersion: 1,
        id: 'assistant:footer',
        kind: 'message',
        durability: 'persistent',
        timestamp: 2,
        source: { runtime: 'claude-sdk', sessionId: 'session-footer', eventId: 'assistant-footer' },
        role: 'assistant',
        text: 'Answer',
        state: 'completed',
      },
      {
        schemaVersion: 1,
        projectionVersion: 1,
        id: 'usage:footer',
        kind: 'usage',
        durability: 'persistent',
        timestamp: 3,
        source: { runtime: 'claude-sdk', sessionId: 'session-footer' },
        scope: 'turn',
        total: {
          totalTokens: 17,
          inputTokens: 13,
          cachedInputTokens: 3,
          outputTokens: 4,
          reasoningTokens: 0,
        },
      },
    ])
    expect(claudeGroups).not.toBeNull()
    if (!claudeGroups) return

    const html = renderToStaticMarkup(
      <TooltipProvider>
        <PresentationMessageHistory
          groups={claudeGroups}
          sdkFootersByAssistantEventId={{
            'assistant-footer': {
              durationMs: 1_250,
              usage: {
                inputTokens: 13,
                outputTokens: 4,
                cacheReadTokens: 2,
                cacheCreationTokens: 1,
              },
            },
          }}
        />
      </TooltipProvider>,
    )

    expect(html).toContain('1.3s')
    expect(html).not.toContain('17 tokens')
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
    expect(agentMessages).toContain('selectPresentationHistoryForRenderer(presentationItems')
    expect(agentMessages).toContain('hasLiveMessages: (liveMessages?.length ?? 0) > 0')
    expect(agentMessages).toContain(
      'shouldFallbackToSDKHistory(allSDKMessages, claudePresentationSDKFooters)',
    )
    expect(agentMessages).toContain('extractClaudePresentationSDKFooters(allSDKMessages)')
    expect(agentMessages).toContain('sdkFootersByAssistantEventId={')
    expect(agentMessages).toContain('sdkFallbackRequired,')
    expect(agentMessages).toContain('presentationGroups ? (')
    expect(agentMessages).toContain('<PresentationMessageHistory')
    expect(agentMessages).toContain(': allGroups.map((group, idx) => {')
  })
})
