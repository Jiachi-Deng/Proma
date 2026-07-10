import { describe, expect, test } from 'bun:test'
import path from 'node:path'
import type { WorkspaceMcpConfig } from '@proma/shared'
import type { ThreadStartParams } from './protocol/0.139.0/v2/ThreadStartParams'
import {
  CODEX_MCP_CONFIG_LIMITS,
  CodexMcpConfigError,
  adaptWorkspaceMcpConfigToCodexMcpServers,
  type CodexHttpMcpServerConfig,
  type CodexMcpConfigErrorCode,
  type CodexStdioMcpServerConfig,
} from './codex-mcp-config'

function workspace(servers: Record<string, unknown>): WorkspaceMcpConfig {
  return { servers } as unknown as WorkspaceMcpConfig
}

function stdio(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'stdio',
    command: 'npx',
    enabled: true,
    ...overrides,
  }
}

function http(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'http',
    url: 'https://mcp.example.test/v1',
    enabled: true,
    ...overrides,
  }
}

function expectCode(run: () => unknown, code: CodexMcpConfigErrorCode): CodexMcpConfigError {
  let thrown: unknown
  try {
    run()
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(CodexMcpConfigError)
  expect((thrown as CodexMcpConfigError).code).toBe(code)
  return thrown as CodexMcpConfigError
}

describe('Proma 到 Codex MCP 配置适配器', () => {
  test('Given 已启用的 stdio 与 HTTP 配置 When 适配 Then 输出 Codex stable raw config 且省略 Proma 元数据', () => {
    const filesystemRoot = path.parse(process.cwd()).root
    const safeExecutablePath = [
      path.join(filesystemRoot, 'usr', 'bin'),
      path.join(filesystemRoot, 'bin'),
    ].join(path.delimiter)
    const config = workspace({
      local_tools: stdio({
        command: path.join(filesystemRoot, 'opt', 'proma', 'mcp-server'),
        args: ['--mode', 'safe'],
        env: { API_TOKEN: 'stdio-secret', PATH: safeExecutablePath },
        timeout: 45,
        isBuiltin: false,
        lastTestResult: {
          success: true,
          message: 'connected',
          timestamp: 1_700_000_000_000,
        },
      }),
      remote_http: http({
        headers: {
          Authorization: 'Bearer http-secret',
          'X-Workspace': 'proma',
        },
      }),
      disabled_stdio: stdio({ enabled: false }),
      disabled_sse: {
        type: 'sse',
        url: 'https://legacy.example.test/sse',
        headers: { Authorization: 'Bearer unused' },
        enabled: false,
      },
    })

    const output = adaptWorkspaceMcpConfigToCodexMcpServers(config)

    expect(output).toEqual({
      local_tools: {
        command: path.join(filesystemRoot, 'opt', 'proma', 'mcp-server'),
        args: ['--mode', 'safe'],
        env: { API_TOKEN: 'stdio-secret', PATH: safeExecutablePath },
        required: false,
        default_tools_approval_mode: 'prompt',
        startup_timeout_sec: 45,
      },
      remote_http: {
        url: 'https://mcp.example.test/v1',
        http_headers: {
          Authorization: 'Bearer http-secret',
          'X-Workspace': 'proma',
        },
        required: false,
        default_tools_approval_mode: 'prompt',
      },
    })
    expect(Object.keys(output)).toEqual(['local_tools', 'remote_http'])
    expect(Object.keys(output.local_tools!).sort()).toEqual([
      'args',
      'command',
      'default_tools_approval_mode',
      'env',
      'required',
      'startup_timeout_sec',
    ])
    expect(Object.keys(output.remote_http!).sort()).toEqual([
      'default_tools_approval_mode',
      'http_headers',
      'required',
      'url',
    ])

    const params: ThreadStartParams = { config: { mcp_servers: output } }
    expect(params.config?.mcp_servers).toBe(output)
  })

  test('Given 空配置与空可选集合 When 适配 Then 返回冻结空 map 并应用 stdio 默认超时', () => {
    const empty = adaptWorkspaceMcpConfigToCodexMcpServers(workspace({}))
    expect(empty).toEqual({})
    expect(Object.isFrozen(empty)).toBe(true)
    expect(Object.getPrototypeOf(empty)).toBeNull()

    const output = adaptWorkspaceMcpConfigToCodexMcpServers(workspace({
      default_stdio: stdio({ args: [], env: {} }),
      no_headers: http({ headers: {} }),
    }))
    expect(output).toEqual({
      default_stdio: {
        command: 'npx',
        required: false,
        default_tools_approval_mode: 'prompt',
        startup_timeout_sec: CODEX_MCP_CONFIG_LIMITS.defaultStdioTimeoutSeconds,
      },
      no_headers: {
        url: 'https://mcp.example.test/v1',
        required: false,
        default_tools_approval_mode: 'prompt',
      },
    })
  })

  test('Given legacy SSE 已启用 When 适配 Then 因 Codex 0.139.0 无独立 SSE stable shape 而 fail closed', () => {
    const error = expectCode(() => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({
      legacy_sse: {
        type: 'sse',
        url: 'https://legacy.example.test/sse',
        headers: { Authorization: 'Bearer secret' },
        enabled: true,
      },
    })), 'unsupported_transport')

    expect(error.message).toContain('cannot represent legacy SSE')
    expect(error.message).not.toContain('secret')
  })

  test('Given bare 或规范化绝对 command When 适配 Then 接受；相对、空白和控制字符 command 均拒绝', () => {
    const absolute = path.join(path.parse(process.cwd()).root, 'usr', 'local', 'bin', 'mcp-server')
    const valid = adaptWorkspaceMcpConfigToCodexMcpServers(workspace({
      bare: stdio({ command: 'mcp-server.exe' }),
      absolute: stdio({ command: absolute }),
      max_length: stdio({ command: `x${'a'.repeat(CODEX_MCP_CONFIG_LIMITS.maxCommandLength - 1)}` }),
    }))
    expect((valid.bare as CodexStdioMcpServerConfig).command).toBe('mcp-server.exe')
    expect((valid.absolute as CodexStdioMcpServerConfig).command).toBe(absolute)

    for (const command of [
      '',
      ' npx',
      'npx ',
      './server',
      '../server',
      'bin/server',
      'bin\\server',
      '.',
      '..',
      'npx\n--yes',
      'npx\0hidden',
      `x${'a'.repeat(CODEX_MCP_CONFIG_LIMITS.maxCommandLength)}`,
    ]) {
      expectCode(() => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({
        unsafe: stdio({ command }),
      })), 'invalid_command')
    }
  })

  test('Given unknown、missing 或跨 transport 字段 When 适配 Then 拒绝而不推断或透传', () => {
    const cases: Array<[WorkspaceMcpConfig, CodexMcpConfigErrorCode]> = [
      [
        { servers: {}, extra: true } as unknown as WorkspaceMcpConfig,
        'invalid_config',
      ],
      [workspace({ bad: stdio({ accessToken: 'do-not-copy' }) }), 'invalid_server'],
      [workspace({ bad: { command: 'npx', enabled: true } }), 'invalid_server'],
      [workspace({ bad: stdio({ type: 'streamableHttp' }) }), 'unsupported_transport'],
      [workspace({ bad: stdio({ type: 'websocket' }) }), 'unsupported_transport'],
      [workspace({ bad: stdio({ url: 'https://example.test/mcp' }) }), 'conflicting_fields'],
      [workspace({ bad: stdio({ command: undefined }) }), 'invalid_command'],
      [workspace({ bad: http({ command: 'npx' }) }), 'conflicting_fields'],
      [workspace({ bad: http({ args: [] }) }), 'conflicting_fields'],
      [workspace({ bad: http({ env: {} }) }), 'conflicting_fields'],
      [workspace({ bad: http({ url: undefined }) }), 'invalid_url'],
      [workspace({ bad: http({ enabled: 'yes' }) }), 'invalid_server'],
      [workspace({ bad: stdio({ isBuiltin: 'yes' }) }), 'invalid_server'],
      [workspace({ bad: stdio({ lastTestResult: { success: true, message: 'ok' } }) }), 'invalid_server'],
      [workspace({ bad: stdio({ lastTestResult: { success: true, message: 'ok', timestamp: 1, extra: true } }) }), 'invalid_server'],
    ]

    for (const [config, code] of cases) {
      expectCode(() => adaptWorkspaceMcpConfigToCodexMcpServers(config), code)
    }
  })

  test('Given server 名称边界、保留名和大小写冲突 When 适配 Then 仅接受安全且唯一的名称', () => {
    const maxName = `a${'b'.repeat(CODEX_MCP_CONFIG_LIMITS.maxServerNameLength - 1)}`
    expect(adaptWorkspaceMcpConfigToCodexMcpServers(workspace({
      [maxName]: stdio(),
    }))[maxName]).toBeDefined()

    for (const name of [
      '',
      `a${'b'.repeat(CODEX_MCP_CONFIG_LIMITS.maxServerNameLength)}`,
      '-leading',
      'has space',
      'has.dot',
      'line\nbreak',
      '__proto__',
      'prototype',
      'constructor',
      'automation',
      'nano-banana',
    ]) {
      const servers = Object.create(null) as Record<string, unknown>
      servers[name] = stdio()
      expectCode(() => adaptWorkspaceMcpConfigToCodexMcpServers(workspace(servers)), 'invalid_server_name')
    }

    expectCode(() => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({
      GitHub: stdio({ enabled: false }),
      github: stdio({ enabled: false }),
    })), 'invalid_server_name')
  })

  test('Given server 数量达到边界 When 适配 Then 接受边界并拒绝 total 或 enabled 超限', () => {
    const atTotalLimit = Object.fromEntries(Array.from(
      { length: CODEX_MCP_CONFIG_LIMITS.maxServers },
      (_, index) => [`server_${index}`, stdio({ enabled: false })],
    ))
    expect(adaptWorkspaceMcpConfigToCodexMcpServers(workspace(atTotalLimit))).toEqual({})

    const overTotalLimit = {
      ...atTotalLimit,
      one_more_server: stdio({ enabled: false }),
    }
    expectCode(
      () => adaptWorkspaceMcpConfigToCodexMcpServers(workspace(overTotalLimit)),
      'limit_exceeded',
    )

    const atEnabledLimit = Object.fromEntries(Array.from(
      { length: CODEX_MCP_CONFIG_LIMITS.maxEnabledServers },
      (_, index) => [`enabled_${index}`, stdio()],
    ))
    expect(Object.keys(adaptWorkspaceMcpConfigToCodexMcpServers(workspace(atEnabledLimit))))
      .toHaveLength(CODEX_MCP_CONFIG_LIMITS.maxEnabledServers)

    const overEnabledLimit = {
      ...atEnabledLimit,
      enabled_overflow: stdio(),
    }
    expectCode(
      () => adaptWorkspaceMcpConfigToCodexMcpServers(workspace(overEnabledLimit)),
      'limit_exceeded',
    )
  })

  test('Given polluted prototype、symbol、getter 或 Proxy trap When 适配 Then 不执行 accessor 且固定错误 fail closed', () => {
    const customPrototypeServers = Object.create({ inherited: stdio() }) as Record<string, unknown>
    customPrototypeServers.safe = stdio()
    expectCode(
      () => adaptWorkspaceMcpConfigToCodexMcpServers(workspace(customPrototypeServers)),
      'invalid_config',
    )

    const customPrototypeEntry = Object.assign(Object.create({ enabled: true }), stdio())
    expectCode(
      () => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({ bad: customPrototypeEntry })),
      'invalid_server',
    )

    const symbolEntry = stdio()
    Object.defineProperty(symbolEntry, Symbol('hidden'), { value: 'secret', enumerable: true })
    expectCode(
      () => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({ bad: symbolEntry })),
      'invalid_server',
    )

    let getterCalls = 0
    const accessorEntry = { type: 'stdio', enabled: true }
    Object.defineProperty(accessorEntry, 'command', {
      enumerable: true,
      get: () => {
        getterCalls += 1
        throw new Error('getter-secret')
      },
    })
    const getterError = expectCode(
      () => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({ bad: accessorEntry })),
      'invalid_server',
    )
    expect(getterCalls).toBe(0)
    expect(getterError.message).not.toContain('getter-secret')

    const trapSecret = 'proxy-trap-secret'
    let trapCalls = 0
    const proxy = new Proxy({ servers: {} }, {
      ownKeys: () => {
        trapCalls += 1
        throw new Error(trapSecret)
      },
    })
    const proxyError = expectCode(
      () => adaptWorkspaceMcpConfigToCodexMcpServers(proxy as WorkspaceMcpConfig),
      'invalid_config',
    )
    expect(proxyError.message).not.toContain(trapSecret)
    expect(trapCalls).toBe(0)
  })

  test('Given __proto__ 污染键 When 适配 Then 拒绝且不污染任何输出原型', () => {
    const servers = JSON.parse(`{
      "__proto__": {"type":"stdio","command":"npx","enabled":true},
      "safe": {"type":"stdio","command":"npx","enabled":true}
    }`) as Record<string, unknown>
    expectCode(
      () => adaptWorkspaceMcpConfigToCodexMcpServers(workspace(servers)),
      'invalid_server_name',
    )
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined()

    const env = JSON.parse('{"__proto__":"polluted"}') as Record<string, unknown>
    expectCode(
      () => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({ bad: stdio({ env }) })),
      'invalid_env',
    )
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined()

    const headers = JSON.parse('{"__proto__":"polluted"}') as Record<string, unknown>
    expectCode(
      () => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({ bad: http({ headers }) })),
      'invalid_headers',
    )
    expect(({} as { polluted?: unknown }).polluted).toBeUndefined()
  })

  test('Given args 边界和恶意数组结构 When 适配 Then 仅接受 dense bounded string array', () => {
    const boundaryArgs = Array.from(
      { length: CODEX_MCP_CONFIG_LIMITS.maxArgs },
      (_, index) => `arg-${index}`,
    )
    const boundary = adaptWorkspaceMcpConfigToCodexMcpServers(workspace({
      safe: stdio({ args: boundaryArgs }),
    }))
    expect((boundary.safe as CodexStdioMcpServerConfig).args).toHaveLength(
      CODEX_MCP_CONFIG_LIMITS.maxArgs,
    )

    const sparse = new Array(2)
    sparse[1] = 'present'
    const extraProperty = ['safe'] as string[] & { extra?: string }
    extraProperty.extra = 'hidden'
    const accessorArgs = ['safe']
    let getterCalls = 0
    Object.defineProperty(accessorArgs, '0', {
      enumerable: true,
      get: () => {
        getterCalls += 1
        return 'unsafe'
      },
    })

    for (const args of [
      sparse,
      extraProperty,
      accessorArgs,
      [1],
      [null],
      ['line\nbreak'],
      [`x${'a'.repeat(CODEX_MCP_CONFIG_LIMITS.maxArgLength)}`],
      Array.from({ length: CODEX_MCP_CONFIG_LIMITS.maxArgs + 1 }, () => 'x'),
    ]) {
      expectCode(
        () => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({ bad: stdio({ args }) })),
        args.length > CODEX_MCP_CONFIG_LIMITS.maxArgs ? 'limit_exceeded' : 'invalid_args',
      )
    }
    expect(getterCalls).toBe(0)

    const atTotal = Array.from({ length: 8 }, () => (
      'x'.repeat(CODEX_MCP_CONFIG_LIMITS.maxArgLength)
    ))
    expect(() => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({
      safe: stdio({ args: atTotal }),
    }))).not.toThrow()
    expectCode(() => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({
      bad: stdio({ args: [...atTotal, 'x'] }),
    })), 'limit_exceeded')
  })

  test('Given env 边界和注入结构 When 适配 Then 校验 key/value、危险 loader 变量和大小写冲突', () => {
    const maxEnvKey = `K${'A'.repeat(CODEX_MCP_CONFIG_LIMITS.maxEnvKeyLength - 1)}`
    const boundaryEnv = Object.fromEntries(Array.from(
      { length: CODEX_MCP_CONFIG_LIMITS.maxEnvEntries },
      (_, index) => [`KEY_${index}`, 'value'],
    ))
    expect(() => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({
      safe: stdio({ env: boundaryEnv }),
      safe_lengths: stdio({
        env: { [maxEnvKey]: 'x'.repeat(CODEX_MCP_CONFIG_LIMITS.maxEnvValueLength) },
      }),
    }))).not.toThrow()

    const overTotalEnv = Object.fromEntries(Array.from(
      { length: 17 },
      (_, index) => [`TOTAL_${index}`, 'x'.repeat(CODEX_MCP_CONFIG_LIMITS.maxEnvValueLength)],
    ))
    expectCode(() => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({
      bad: stdio({ env: overTotalEnv }),
    })), 'limit_exceeded')

    const invalidEnvs: unknown[] = [
      Object.fromEntries(Array.from(
        { length: CODEX_MCP_CONFIG_LIMITS.maxEnvEntries + 1 },
        (_, index) => [`KEY_${index}`, 'value'],
      )),
      { 'BAD-KEY': 'value' },
      { '1BAD': 'value' },
      { [`K${'A'.repeat(CODEX_MCP_CONFIG_LIMITS.maxEnvKeyLength)}`]: 'value' },
      { PATH: '/usr/bin', Path: '/tmp/bin' },
      { PATH: `.${path.delimiter}${path.join(path.parse(process.cwd()).root, 'usr', 'bin')}` },
      { PATH: `${path.delimiter}${path.join(path.parse(process.cwd()).root, 'usr', 'bin')}` },
      {
        PATH: `${path.join(path.parse(process.cwd()).root, 'usr', 'local')}${path.sep}..${path.sep}bin`,
      },
      { NODE_OPTIONS: '--require=/tmp/inject.js' },
      { LD_PRELOAD: '/tmp/inject.so' },
      { TOKEN: 42 },
      { TOKEN: 'line\nbreak' },
      { TOKEN: `x${'a'.repeat(CODEX_MCP_CONFIG_LIMITS.maxEnvValueLength)}` },
      Object.assign(Object.create({ INHERITED: 'value' }), { SAFE: 'value' }),
    ]
    for (const env of invalidEnvs) {
      expectCode(
        () => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({ bad: stdio({ env }) })),
        Object.keys(env as object).length > CODEX_MCP_CONFIG_LIMITS.maxEnvEntries
          ? 'limit_exceeded'
          : 'invalid_env',
      )
    }
  })

  test('Given HTTP URL 边界 When 适配 Then 仅接受无 userinfo/hash 的 HTTP(S) URL', () => {
    const urlPrefix = 'https://boundary.example.test/'
    const maxUrl = `${urlPrefix}${'x'.repeat(CODEX_MCP_CONFIG_LIMITS.maxUrlLength - urlPrefix.length)}`
    const output = adaptWorkspaceMcpConfigToCodexMcpServers(workspace({
      https: http(),
      local_http: http({ url: 'http://127.0.0.1:3000/mcp?mode=local' }),
      max_url: http({ url: maxUrl }),
    }))
    expect((output.https as CodexHttpMcpServerConfig).url).toBe('https://mcp.example.test/v1')
    expect((output.local_http as CodexHttpMcpServerConfig).url)
      .toBe('http://127.0.0.1:3000/mcp?mode=local')
    expect((output.max_url as CodexHttpMcpServerConfig).url).toBe(maxUrl)

    for (const url of [
      '',
      ' https://example.test/mcp',
      'https://example.test/mcp ',
      'https://',
      'file:///etc/passwd',
      'data:text/plain,secret',
      'javascript:alert(1)',
      'ftp://example.test/mcp',
      'wss://example.test/mcp',
      'https://@example.test/mcp',
      'https://user:password@example.test/mcp',
      'https://example.test/mcp#',
      'https://example.test/mcp#secret',
      'https://example.test\\evil',
      `https://example.test/${'x'.repeat(CODEX_MCP_CONFIG_LIMITS.maxUrlLength)}`,
    ]) {
      expectCode(
        () => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({ bad: http({ url }) })),
        'invalid_url',
      )
    }
  })

  test('Given HTTP headers 边界和歧义 When 适配 Then 拒绝非法、hop-by-hop 和大小写重复字段', () => {
    const maxHeaderKey = `X-${'A'.repeat(CODEX_MCP_CONFIG_LIMITS.maxHeaderKeyLength - 2)}`
    const boundaryHeaders = Object.fromEntries(Array.from(
      { length: CODEX_MCP_CONFIG_LIMITS.maxHeaderEntries },
      (_, index) => [`X-Header-${index}`, 'value'],
    ))
    expect(() => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({
      safe: http({ headers: boundaryHeaders }),
      safe_lengths: http({
        headers: { [maxHeaderKey]: 'x'.repeat(CODEX_MCP_CONFIG_LIMITS.maxHeaderValueLength) },
      }),
    }))).not.toThrow()

    const overTotalHeaders = Object.fromEntries(Array.from(
      { length: 9 },
      (_, index) => [
        `X-Total-${index}`,
        'x'.repeat(CODEX_MCP_CONFIG_LIMITS.maxHeaderValueLength),
      ],
    ))
    expectCode(() => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({
      bad: http({ headers: overTotalHeaders }),
    })), 'limit_exceeded')

    const invalidHeaders: unknown[] = [
      Object.fromEntries(Array.from(
        { length: CODEX_MCP_CONFIG_LIMITS.maxHeaderEntries + 1 },
        (_, index) => [`X-Header-${index}`, 'value'],
      )),
      { 'Bad:Header': 'value' },
      { 'Bad\nHeader': 'value' },
      { [`X-${'A'.repeat(CODEX_MCP_CONFIG_LIMITS.maxHeaderKeyLength - 1)}`]: 'value' },
      { Host: 'evil.example.test' },
      { Connection: 'keep-alive' },
      { Authorization: 'one', authorization: 'two' },
      { Authorization: 42 },
      { Authorization: ' Bearer secret' },
      { Authorization: 'Bearer secret\r\nX-Evil: yes' },
      { Authorization: `x${'a'.repeat(CODEX_MCP_CONFIG_LIMITS.maxHeaderValueLength)}` },
      Object.assign(Object.create({ Inherited: 'value' }), { Safe: 'value' }),
    ]
    for (const headers of invalidHeaders) {
      expectCode(
        () => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({ bad: http({ headers }) })),
        Object.keys(headers as object).length > CODEX_MCP_CONFIG_LIMITS.maxHeaderEntries
          ? 'limit_exceeded'
          : 'invalid_headers',
      )
    }
  })

  test('Given stdio timeout 最小最大边界 When 适配 Then 按秒映射并拒绝 HTTP 或非法值', () => {
    const valid = adaptWorkspaceMcpConfigToCodexMcpServers(workspace({
      min_stdio: stdio({ timeout: CODEX_MCP_CONFIG_LIMITS.minTimeoutSeconds }),
      max_stdio: stdio({ timeout: CODEX_MCP_CONFIG_LIMITS.maxTimeoutSeconds }),
    }))
    expect((valid.min_stdio as CodexStdioMcpServerConfig).startup_timeout_sec)
      .toBe(CODEX_MCP_CONFIG_LIMITS.minTimeoutSeconds)
    expect((valid.max_stdio as CodexStdioMcpServerConfig).startup_timeout_sec)
      .toBe(CODEX_MCP_CONFIG_LIMITS.maxTimeoutSeconds)

    expectCode(
      () => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({ bad: http({ timeout: 30 }) })),
      'conflicting_fields',
    )

    for (const timeout of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      CODEX_MCP_CONFIG_LIMITS.maxTimeoutSeconds + 1,
      '30',
      null,
    ]) {
      expectCode(
        () => adaptWorkspaceMcpConfigToCodexMcpServers(workspace({ bad: stdio({ timeout }) })),
        'invalid_timeout',
      )
    }
  })

  test('Given 可变输入 When 适配后再突变 Then 输出深拷贝、深冻结且 JSON-safe', () => {
    const args = ['--token', 'arg-secret']
    const env = { API_TOKEN: 'env-secret' }
    const headers = { Authorization: 'Bearer header-secret' }
    const config = workspace({
      local: stdio({ args, env }),
      remote: http({ headers }),
    })

    const first = adaptWorkspaceMcpConfigToCodexMcpServers(config)
    const second = adaptWorkspaceMcpConfigToCodexMcpServers(config)
    const local = first.local as CodexStdioMcpServerConfig
    const remote = first.remote as CodexHttpMcpServerConfig

    args[0] = '--changed'
    env.API_TOKEN = 'changed'
    headers.Authorization = 'changed'
    ;(config.servers.local as { command?: string }).command = 'changed'

    expect(local.command).toBe('npx')
    expect(local.args).toEqual(['--token', 'arg-secret'])
    expect(local.env).toEqual({ API_TOKEN: 'env-secret' })
    expect(remote.http_headers).toEqual({ Authorization: 'Bearer header-secret' })
    expect(first).toEqual(second)
    expect(first).not.toBe(second)
    expect(first.local).not.toBe(second.local)

    for (const value of [
      first,
      local,
      local.args,
      local.env,
      remote,
      remote.http_headers,
    ]) {
      expect(Object.isFrozen(value)).toBe(true)
    }
    expect(Object.getPrototypeOf(first)).toBeNull()
    expect(Object.getPrototypeOf(local)).toBeNull()
    expect(Object.getPrototypeOf(local.env)).toBeNull()
    expect(Object.getPrototypeOf(remote.http_headers)).toBeNull()

    expect(() => {
      local.command = 'mutated'
    }).toThrow(TypeError)
    expect(() => {
      local.args![0] = 'mutated'
    }).toThrow(TypeError)
    expect(() => {
      local.env!.API_TOKEN = 'mutated'
    }).toThrow(TypeError)

    expect(JSON.parse(JSON.stringify(first))).toEqual({
      local: {
        command: 'npx',
        args: ['--token', 'arg-secret'],
        env: { API_TOKEN: 'env-secret' },
        required: false,
        default_tools_approval_mode: 'prompt',
        startup_timeout_sec: CODEX_MCP_CONFIG_LIMITS.defaultStdioTimeoutSeconds,
      },
      remote: {
        url: 'https://mcp.example.test/v1',
        http_headers: { Authorization: 'Bearer header-secret' },
        required: false,
        default_tools_approval_mode: 'prompt',
      },
    })
  })

  test('Given secret 位于 env、header、URL 或 Proxy 错误 When 其他校验失败 Then 错误消息和可序列化字段均不泄露', () => {
    const cases: Array<{ secret: string; config: WorkspaceMcpConfig }> = [
      {
        secret: 'env-secret-must-not-leak',
        config: workspace({
          bad: stdio({
            env: { API_TOKEN: 'env-secret-must-not-leak' },
            timeout: 0,
          }),
        }),
      },
      {
        secret: 'header-secret-must-not-leak',
        config: workspace({
          bad: http({
            headers: { Authorization: 'Bearer header-secret-must-not-leak' },
            enabled: 'yes',
          }),
        }),
      },
      {
        secret: 'query-secret-must-not-leak',
        config: workspace({
          bad: http({
            url: 'https://example.test/mcp?token=query-secret-must-not-leak',
            enabled: 'yes',
          }),
        }),
      },
      {
        secret: 'metadata-secret-must-not-leak',
        config: workspace({
          bad: stdio({
            lastTestResult: {
              success: false,
              message: 'metadata-secret-must-not-leak',
              timestamp: -1,
            },
          }),
        }),
      },
    ]

    for (const { secret, config } of cases) {
      const error = expectCode(
        () => adaptWorkspaceMcpConfigToCodexMcpServers(config),
        secret.startsWith('env') ? 'invalid_timeout' : 'invalid_server',
      )
      const rendered = `${error.name}:${error.code}:${error.message}:${JSON.stringify(error)}`
      expect(rendered).not.toContain(secret)
    }
  })
})
