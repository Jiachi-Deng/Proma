import { describe, expect, test } from 'bun:test'
import {
  buildClaudeRuntimeEnv,
  type ClaudeRuntimeEnvInput,
} from './claude-runtime-env'

const inheritedEnv = {
  PATH: '/usr/bin',
  HOME: '/tmp/proma-home',
  ANTHROPIC_API_KEY: 'stale-api-key',
  ANTHROPIC_AUTH_TOKEN: 'stale-bearer-token',
  ANTHROPIC_BASE_URL: 'https://stale.example.com',
  ANTHROPIC_CUSTOM_HEADERS: 'User-Agent: stale-client',
  ANTHROPIC_MODEL: 'stale-model',
} as const

describe('buildClaudeRuntimeEnv', () => {
  test('maps each auth mode to the existing Claude SDK credential variables', () => {
    const cases: Array<{
      input: ClaudeRuntimeEnvInput
      expectedAnthropicEnv: Record<string, string>
    }> = [
      {
        input: {
          env: inheritedEnv,
          apiKey: 'api-key-value',
          authMode: 'api-key',
        },
        expectedAnthropicEnv: {
          ANTHROPIC_API_KEY: 'api-key-value',
        },
      },
      {
        input: {
          env: inheritedEnv,
          apiKey: 'bearer-value',
          authMode: 'bearer',
        },
        expectedAnthropicEnv: {
          ANTHROPIC_AUTH_TOKEN: 'bearer-value',
        },
      },
      {
        input: {
          env: inheritedEnv,
          apiKey: 'bearer-with-ua-value',
          authMode: 'bearer-with-user-agent',
          customHeaders: 'User-Agent: Proma/0.14.13',
        },
        expectedAnthropicEnv: {
          ANTHROPIC_AUTH_TOKEN: 'bearer-with-ua-value',
          ANTHROPIC_CUSTOM_HEADERS: 'User-Agent: Proma/0.14.13',
        },
      },
    ]

    for (const { input, expectedAnthropicEnv } of cases) {
      const result = buildClaudeRuntimeEnv(input)
      const anthropicEnv = Object.fromEntries(
        Object.entries(result).filter(([key]) => key.startsWith('ANTHROPIC_')),
      )

      expect(anthropicEnv).toEqual(expectedAnthropicEnv)
      expect(result.PATH).toBe('/usr/bin')
      expect(result.HOME).toBe('/tmp/proma-home')
    }
  })

  test('isolates interleaved builds with distinct credentials and base URLs', async () => {
    const firstSource = {
      ...inheritedEnv,
      SESSION_MARKER: 'first',
    }
    const secondSource = {
      ...inheritedEnv,
      SESSION_MARKER: 'second',
    }
    const firstSourceBefore = { ...firstSource }
    const secondSourceBefore = { ...secondSource }
    const processEnvBefore = { ...process.env }

    const buildAfterYield = async (input: ClaudeRuntimeEnvInput) => {
      await Promise.resolve()
      const result = buildClaudeRuntimeEnv(input)
      await Promise.resolve()
      return result
    }

    const [first, second] = await Promise.all([
      buildAfterYield({
        env: firstSource,
        apiKey: 'first-api-key',
        authMode: 'api-key',
        baseUrl: 'https://first.example.com/anthropic/v1/messages/',
      }),
      buildAfterYield({
        env: secondSource,
        apiKey: 'second-bearer-token',
        authMode: 'bearer-with-user-agent',
        baseUrl: ' https://second.example.com/claude/v7/ ',
        customHeaders: 'User-Agent: Proma/second',
      }),
    ])

    expect(first).toMatchObject({
      SESSION_MARKER: 'first',
      ANTHROPIC_API_KEY: 'first-api-key',
      ANTHROPIC_BASE_URL: 'https://first.example.com/anthropic',
    })
    expect(first.ANTHROPIC_AUTH_TOKEN).toBeUndefined()
    expect(first.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined()

    expect(second).toMatchObject({
      SESSION_MARKER: 'second',
      ANTHROPIC_AUTH_TOKEN: 'second-bearer-token',
      ANTHROPIC_BASE_URL: 'https://second.example.com/claude',
      ANTHROPIC_CUSTOM_HEADERS: 'User-Agent: Proma/second',
    })
    expect(second.ANTHROPIC_API_KEY).toBeUndefined()

    expect(firstSource).toEqual(firstSourceBefore)
    expect(secondSource).toEqual(secondSourceBefore)
    expect(process.env).toEqual(processEnvBefore)
  })

  test('omits the default base URL and removes all inherited ANTHROPIC_ variables', () => {
    const result = buildClaudeRuntimeEnv({
      env: inheritedEnv,
      apiKey: 'current-token',
      authMode: 'bearer',
      baseUrl: 'https://api.anthropic.com',
    })

    expect(result).toEqual({
      PATH: '/usr/bin',
      HOME: '/tmp/proma-home',
      ANTHROPIC_AUTH_TOKEN: 'current-token',
    })
  })
})
