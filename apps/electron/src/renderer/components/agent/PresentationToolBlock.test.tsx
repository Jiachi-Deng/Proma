import { describe, expect, test } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { AgentPresentationToolItem } from '@proma/shared'
import { PresentationToolBlock } from './PresentationToolBlock'

function createToolItem(
  overrides: Partial<AgentPresentationToolItem> = {},
): AgentPresentationToolItem {
  return {
    schemaVersion: 1,
    projectionVersion: 1,
    id: 'tool:item:1',
    kind: 'tool',
    durability: 'persistent',
    timestamp: 1_725_000_000_000,
    source: {
      runtime: 'codex-app-server',
      sessionId: 'session-1',
      turnId: 'turn-1',
    },
    callId: 'call-1',
    category: 'generic',
    name: 'Tool',
    state: 'started',
    ...overrides,
  }
}

function renderTool(item: AgentPresentationToolItem): string {
  return renderToStaticMarkup(<PresentationToolBlock item={item} />)
}

describe('PresentationToolBlock', () => {
  test('renders a completed command with its details collapsed by default', () => {
    const html = renderTool(createToolItem({
      id: 'tool:command:1',
      category: 'command',
      name: 'Run tests',
      state: 'completed',
      output: '12 tests passed',
    }))

    expect(html).toContain('data-presentation-kind="tool"')
    expect(html).toContain('data-presentation-item-id="tool:command:1"')
    expect(html).toContain('lucide-terminal')
    expect(html).toContain('Run tests')
    expect(html).toContain('已完成')
    expect(html).toContain('data-state="closed"')
    expect(html).not.toContain('12 tests passed')
  })

  test('renders a failed web search with a restrained error treatment', () => {
    const html = renderTool(createToolItem({
      category: 'webSearch',
      name: 'Search documentation',
      state: 'failed',
      isError: true,
      output: 'Network access denied',
    }))

    expect(html).toContain('lucide-search')
    expect(html).toContain('Search documentation')
    expect(html).toContain('失败')
    expect(html).toContain('border-destructive/35')
    expect(html).toContain('Network access denied')
    expect(html).toContain('data-state="open"')
  })

  test('shows input, output, and progress with stable JSON formatting', () => {
    const html = renderTool(createToolItem({
      category: 'mcp',
      name: 'MCP request',
      state: 'progress',
      input: { zebra: 2, alpha: { second: false, first: true } },
      output: ['ready', { count: 1 }],
      progressText: 'Waiting for the provider',
    }))

    expect(html).toContain('lucide-plug')
    expect(html).toContain('输入')
    expect(html).toContain('输出')
    expect(html).toContain('进度')
    expect(html).toContain('Waiting for the provider')
    expect(html).toContain('max-h-64')
    expect(html.indexOf('&quot;alpha&quot;')).toBeLessThan(html.indexOf('&quot;zebra&quot;'))
    expect(html.indexOf('&quot;first&quot;')).toBeLessThan(html.indexOf('&quot;second&quot;'))
  })

  test('escapes HTML and never copies detail values into DOM attributes', () => {
    const inputSensitive = 'input-secret-<script>alert("x")</script>'
    const outputSensitive = 'output-secret-<admin>"&token'
    const progressSensitive = 'progress-secret-<waiting>'
    const html = renderTool(createToolItem({
      id: 'tool:safe-id',
      category: 'generic',
      name: 'Inspect response',
      state: 'progress',
      input: { payload: inputSensitive },
      output: { credential: outputSensitive },
      progressText: progressSensitive,
    }))

    expect(html).toContain('input-secret-&lt;script&gt;alert(\\&quot;x\\&quot;)&lt;/script&gt;')
    expect(html).not.toContain('<script>')
    expect(html).toContain('output-secret-&lt;admin&gt;\\&quot;&amp;token')
    expect(html).toContain('progress-secret-&lt;waiting&gt;')

    const dataAttributes = html.match(/\sdata-[\w:-]+="[^"]*"/g) ?? []
    for (const attribute of dataAttributes) {
      expect(attribute).not.toContain('input-secret-')
      expect(attribute).not.toContain('output-secret-')
      expect(attribute).not.toContain('progress-secret-')
    }
  })
})
