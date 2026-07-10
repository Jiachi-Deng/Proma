import { describe, expect, test } from 'bun:test'
import type { SDKMessage } from '@proma/shared'
import { isCodexTransientSDKMessage } from './agent-runtime-message-policy'

function assistantMessage(overrides: Record<string, unknown> = {}): SDKMessage {
  return {
    type: 'assistant',
    message: { content: [] },
    parent_tool_use_id: null,
    session_id: 'session-1',
    ...overrides,
  }
}

describe('Agent runtime 消息策略', () => {
  test('Given Codex bridge 临时投影消息 When 判定 Then 识别为 transient SDKMessage', () => {
    const message = assistantMessage({ _codexTransient: true })

    if (!isCodexTransientSDKMessage(message)) {
      throw new Error('Expected a Codex transient SDKMessage')
    }

    expect(message._codexTransient).toBe(true)
  })

  test('Given 没有临时标记的 SDKMessage When 判定 Then 不识别为 transient', () => {
    expect(isCodexTransientSDKMessage(assistantMessage())).toBe(false)
  })

  test.each([
    ['false', false],
    ['字符串 true', 'true'],
    ['数字 1', 1],
  ])('Given _codexTransient 为%s When 判定 Then 不误判', (_label, flag) => {
    expect(isCodexTransientSDKMessage(assistantMessage({ _codexTransient: flag }))).toBe(false)
  })
})
