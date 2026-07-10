import { describe, expect, test } from 'bun:test'
import { PHASE_4A_DISPLAY_EVENTS } from './__fixtures__/phase-4a-display'
import { rebuildCodexCompatMessages } from './codex-compatibility-bridge'
import { CodexRuntimeRecoveryService } from './codex-runtime-recovery'

describe('Codex Phase 4A display replay golden', () => {
  test('rebuilds byte-identical persistent tool lifecycle messages', async () => {
    const golden = (await Bun.file(new URL(
      './__fixtures__/phase-4a-display.golden.json',
      import.meta.url,
    )).text()).trim()
    const first = JSON.stringify(rebuildCodexCompatMessages(PHASE_4A_DISPLAY_EVENTS))
    const second = JSON.stringify(rebuildCodexCompatMessages(PHASE_4A_DISPLAY_EVENTS))

    expect(first).toBe(golden)
    expect(second).toBe(first)
    expect(JSON.parse(first)).toHaveLength(9)
    expect(first).not.toContain('partial')
    expect(first).not.toContain('Reading issue')
    expect(first).not.toContain('aggregate-only')
    expect(first).not.toContain('orphan-command')
  })

  test('recovers the same golden bytes from a persisted run', async () => {
    const golden = (await Bun.file(new URL(
      './__fixtures__/phase-4a-display.golden.json',
      import.meta.url,
    )).text()).trim()
    const recovery = new CodexRuntimeRecoveryService({
      async listRunIds(sessionId) {
        expect(sessionId).toBe('proma-display')
        return ['run-display']
      },
      async replay(sessionId, runId) {
        expect(sessionId).toBe('proma-display')
        expect(runId).toBe('run-display')
        return PHASE_4A_DISPLAY_EVENTS
      },
    })

    const recovered = await recovery.recoverSession('proma-display')
    expect(recovered.runIds).toEqual(['run-display'])
    expect(JSON.stringify(recovered.messages)).toBe(golden)
  })
})
