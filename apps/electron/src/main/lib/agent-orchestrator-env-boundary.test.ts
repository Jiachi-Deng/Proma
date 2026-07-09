import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const orchestratorSource = readFileSync(
  new URL('./agent-orchestrator.ts', import.meta.url),
  'utf-8',
)

describe('AgentOrchestrator credential environment boundary', () => {
  test('never mutates process-global Anthropic credentials', () => {
    expect(orchestratorSource).not.toMatch(
      /(?:delete\s+)?process\.env\.(?:ANTHROPIC_[A-Z0-9_]+)/,
    )
  })

  test('builds isolated child-process credentials through the runtime helper', () => {
    expect(orchestratorSource).toContain("from './agent-runtimes/claude/claude-runtime-env'")
    expect(orchestratorSource).toContain('buildClaudeRuntimeEnv({')
  })
})
