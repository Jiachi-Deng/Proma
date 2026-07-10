import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type {
  AgentPresentationFileChange,
  AgentPresentationFileChangeItem,
  AgentPresentationProgressState,
} from '@proma/shared'
import { PresentationFileChangeBlock } from './PresentationFileChangeBlock'

const SOURCE = readFileSync(new URL('./PresentationFileChangeBlock.tsx', import.meta.url), 'utf8')

function presentationItem(
  state: AgentPresentationProgressState,
  changes: readonly AgentPresentationFileChange[],
  id = `file-change:${state}`,
): AgentPresentationFileChangeItem {
  return {
    schemaVersion: 1,
    projectionVersion: 1,
    id,
    kind: 'fileChange',
    durability: 'persistent',
    timestamp: 1_725_000_000_000,
    source: {
      runtime: 'codex-app-server',
      sessionId: 'session-1',
      runId: 'run-1',
      turnId: 'turn-1',
      itemId: 'provider-file-change-1',
    },
    callId: 'call-1',
    state,
    changes,
  }
}

function renderItem(item: AgentPresentationFileChangeItem): string {
  return renderToStaticMarkup(
    <PresentationFileChangeBlock item={item} basePath="/workspace" />,
  )
}

describe('PresentationFileChangeBlock summaries', () => {
  test('renders a stable scrollable summary for multiple file operations', () => {
    const html = renderItem(presentationItem('completed', [
      { path: 'src/new.ts', operation: 'create', diff: '@@ -0,0 +1 @@\n+new\n' },
      { path: 'src/update.ts', operation: 'update', diff: '@@ -1 +1 @@\n-old\n+new\n' },
      { path: 'src/old.ts', operation: 'delete', diff: '@@ -1 +0,0 @@\n-old\n' },
      { path: 'src/mystery.ts', operation: 'unknown', diff: '' },
    ], 'file-change:multi'))

    expect(html).toContain('data-presentation-kind="fileChange"')
    expect(html).toContain('data-presentation-item-id="file-change:multi"')
    expect(html).toContain('data-presentation-state="completed"')
    expect(html).toContain('4 个文件')
    for (const label of ['新建', '修改', '删除', '变更', '已完成']) {
      expect(html).toContain(`>${label}<`)
    }
    for (const path of ['src/new.ts', 'src/update.ts', 'src/old.ts', 'src/mystery.ts']) {
      expect(html).toContain(path)
    }
    expect(html).toContain('max-h-[32rem]')
    expect(html).toContain('overflow-y-auto')
  })

  test('shows both paths for a move operation', () => {
    const html = renderItem(presentationItem('progress', [{
      path: 'src/before.ts',
      operation: 'move',
      movePath: 'src/after.ts',
      diff: '',
    }]))

    expect(html).toContain('>移动<')
    expect(html).toContain('src/before.ts')
    expect(html).toContain('src/after.ts')
    expect(html).toContain('>进行中<')
  })

  test('renders every public progress state, including failed and declined', () => {
    const change: AgentPresentationFileChange = {
      path: 'src/state.ts',
      operation: 'update',
      diff: '',
    }

    const states = [
      ['started', '已开始'],
      ['progress', '进行中'],
      ['completed', '已完成'],
      ['failed', '失败'],
      ['declined', '已拒绝'],
    ] as const
    for (const [state, label] of states) {
      const html = renderItem(presentationItem(state, [change]))
      expect(html).toContain(`data-presentation-state="${state}"`)
      expect(html).toContain(`>${label}<`)
    }
  })

  test('lets React escape untrusted paths and move targets', () => {
    const html = renderItem(presentationItem('failed', [{
      path: '<script>alert("path")</script>.ts',
      operation: 'move',
      movePath: '<img src=x onerror="alert(1)">',
      diff: '@@ -1 +1 @@\n-<old>\n+<new>\n',
    }]))

    expect(html).not.toContain('<script>')
    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;script&gt;alert(&quot;path&quot;)&lt;/script&gt;.ts')
    expect(html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;')
    expect(html).toContain('>失败<')
  })
})

describe('PresentationFileChangeBlock diff contract', () => {
  test('keeps diffs collapsed initially and delegates expansion to EditResultRenderer', () => {
    const secretDiff = '@@ -1 +1 @@\n-before\n+after\n'
    const html = renderItem(presentationItem('completed', [{
      path: 'src/example.ts',
      operation: 'update',
      diff: secretDiff,
    }]))

    expect(html).toContain('aria-label="查看 unified diff: src/example.ts"')
    expect(html).not.toContain('-before')
    expect(SOURCE).toContain("import { EditResultRenderer } from './tool-result-renderers/edit-result'")
    expect(SOURCE).toContain('<EditResultRenderer')
    expect(SOURCE).toContain("input={{ file_path: change.path, unified_diff: change.diff }}")
    expect(SOURCE).toContain('basePath={basePath}')
    expect(SOURCE).not.toContain('SDKMessage')
    expect(SOURCE).not.toContain('electronAPI')
  })
})
