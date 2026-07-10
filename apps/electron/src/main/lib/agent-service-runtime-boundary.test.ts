import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('./agent-service.ts', import.meta.url), 'utf-8')

describe('Agent service runtime boundary', () => {
  test('routes renderer and headless runs through the same Router entrypoint', () => {
    expect(source).toContain('async function runAgentWithCallbacks(')
    expect(source.match(/await runAgentWithCallbacks\(/g)).toHaveLength(2)
    expect(source).toContain('runtimeRouter.runWithController(input')
  })

  test('keeps an explicit Claude-only rollback path without Codex fallback', () => {
    expect(source).toContain('if (!runtimeFeaturePolicy.agentRuntimeRouter)')
    expect(source).toContain('assertLegacyClaudePathAllowed(input.sessionId)')
    expect(source).toContain("binding.kind === 'claude-sdk'")
    expect(source).toContain('不能执行已绑定的 ${binding.kind} 会话')
  })

  test('routes lifecycle and compatibility operations by session binding', () => {
    expect(source).toContain('runtimeRouter.stop(sessionId)')
    expect(source).toContain('runtimeRouter.isActive(sessionId)')
    expect(source).toContain('runtimeRouter.queueWithController(input')
    expect(source.match(/runtimeRouter\.withController\(sessionId/g)).toHaveLength(2)
    expect(source).toContain('runtimeRouter.dispose()')
  })
})
