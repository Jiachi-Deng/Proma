import { describe, expect, test } from 'bun:test'
import { buildUsageTooltip, formatDuration } from './AgentDurationBadge'

describe('formatDuration', () => {
  test('formats milliseconds, seconds, and minutes', () => {
    expect(formatDuration(999)).toBe('999ms')
    expect(formatDuration(1_250)).toBe('1.3s')
    expect(formatDuration(65_400)).toBe('1m 5s')
  })
})

describe('buildUsageTooltip', () => {
  test('preserves duration and token usage labels', () => {
    expect(buildUsageTooltip(65_400, {
      inputTokens: 4_000,
      outputTokens: 500,
      cacheCreationTokens: 1_000,
      cacheReadTokens: 2_000,
    })).toBe([
      '耗时: 1m 5s',
      '输入: 1,000',
      '输出: 500',
      '缓存写入: 1,000',
      '缓存读取: 2,000',
    ].join('\n'))
  })

  test('shows only duration when usage is absent', () => {
    expect(buildUsageTooltip(250)).toBe('耗时: 250ms')
  })
})
