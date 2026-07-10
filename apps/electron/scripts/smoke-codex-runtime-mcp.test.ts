import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { CodexMcpServersConfig } from '../src/main/lib/agent-runtimes/codex/codex-mcp-config'
import type { CodexRuntimeMcpThreadResumeContext } from '../src/main/lib/agent-runtimes/codex/runtime-mcp-service'
import {
  CODEX_RUNTIME_MCP_SMOKE_RESULT_SCHEMA_VERSION,
  CODEX_RUNTIME_MCP_SMOKE_SERVER_CONFIG_NAME,
  CODEX_RUNTIME_MCP_SMOKE_SERVER_NAME,
  CODEX_RUNTIME_MCP_SMOKE_SERVER_VERSION,
  CODEX_RUNTIME_MCP_SMOKE_STARTUP_TIMEOUT_SECONDS,
  CODEX_RUNTIME_MCP_SMOKE_TOOL_NAME,
  CodexRuntimeMcpSmokeError,
  createCodexRuntimeMcpSmokeFailure,
  createCodexRuntimeMcpSmokeResult,
  createCodexRuntimeMcpThreadStartParams,
  parseCodexRuntimeMcpSmokeArgs,
  resolveCodexRuntimeMcpSmokeRoots,
  runCodexRuntimeMcpSmoke,
  runCodexRuntimeMcpStdioServer,
  snapshotCodexRuntimeMcpObservedRoots,
  validateCodexRuntimeMcpInventory,
  validateCodexRuntimeMcpObservedRootsUnchanged,
  validateCodexRuntimeMcpServiceStatus,
  type CodexRuntimeMcpSmokeErrorCode,
} from './smoke-codex-runtime-mcp'

const temporaryRoots: string[] = []

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('Codex runtime MCP smoke CLI', () => {
  test('parses exactly the three managed roots in any order', () => {
    const root = createTempRoot()
    const runtimeRoot = path.join(root, 'runtime')
    const profileRoot = path.join(root, 'profiles')
    const logRoot = path.join(root, 'logs')

    expect(parseCodexRuntimeMcpSmokeArgs([
      '--profile-root', profileRoot,
      '--log-root', logRoot,
      '--runtime-root', runtimeRoot,
    ])).toEqual({
      runtimeRoot,
      profileRoot,
      logRoot,
    })
  })

  test('rejects unknown, duplicate, missing, root, and control-character arguments', () => {
    const root = createTempRoot()
    const valid = [
      '--runtime-root', path.join(root, 'runtime'),
      '--profile-root', path.join(root, 'profiles'),
      '--log-root', path.join(root, 'logs'),
    ]
    const cases = [
      [],
      ['runtime'],
      ['--unknown', root, ...valid],
      [...valid, '--runtime-root', path.join(root, 'other')],
      ['--runtime-root', '--profile-root', root, '--log-root', root],
      ['--runtime-root', '/', '--profile-root', root, '--log-root', root],
      ['--runtime-root', `${root}\nleak`, '--profile-root', root, '--log-root', root],
      ['--runtime-root', ` ${root}`, '--profile-root', root, '--log-root', root],
    ]

    for (const args of cases) expectSmokeCode(
      () => parseCodexRuntimeMcpSmokeArgs(args),
      'invalid_arguments',
    )
  })
})

describe('Codex runtime MCP smoke root validation', () => {
  test('accepts real, distinct roots and permits the production nested layout', () => {
    const root = createTempRoot()
    const runtimeRoot = createDirectory(path.join(root, 'codex'))
    const profileRoot = createDirectory(path.join(runtimeRoot, 'profiles'))
    const logRoot = createDirectory(path.join(runtimeRoot, 'logs'))

    expect(resolveCodexRuntimeMcpSmokeRoots({
      runtimeRoot,
      profileRoot,
      logRoot,
    })).toEqual({ runtimeRoot, profileRoot, logRoot })
  })

  test('rejects missing roots, symlink roots, duplicate roots, and extra fields', () => {
    const root = createTempRoot()
    const runtimeRoot = createDirectory(path.join(root, 'runtime'))
    const profileRoot = createDirectory(path.join(root, 'profiles'))
    const logRoot = createDirectory(path.join(root, 'logs'))
    const linkedRuntime = path.join(root, 'runtime-link')
    symlinkSync(runtimeRoot, linkedRuntime, 'dir')

    expectSmokeCode(() => resolveCodexRuntimeMcpSmokeRoots({
      runtimeRoot: path.join(root, 'missing'),
      profileRoot,
      logRoot,
    }), 'invalid_arguments')
    expectSmokeCode(() => resolveCodexRuntimeMcpSmokeRoots({
      runtimeRoot: linkedRuntime,
      profileRoot,
      logRoot,
    }), 'invalid_arguments')
    expectSmokeCode(() => resolveCodexRuntimeMcpSmokeRoots({
      runtimeRoot,
      profileRoot: runtimeRoot,
      logRoot,
    }), 'invalid_arguments')
    expectSmokeCode(() => resolveCodexRuntimeMcpSmokeRoots({
      runtimeRoot,
      profileRoot,
      logRoot,
      leakedSecret: 'must-not-appear',
    } as never), 'invalid_arguments')
  })
})

describe('Codex runtime MCP thread configuration', () => {
  test('builds a persistent, approval-gated stdio server config without env or headers', () => {
    const root = createTempRoot()
    const input = {
      command: '/usr/bin/bun',
      cwd: path.join(root, 'workspace'),
      serverPath: path.join(root, 'server.mjs'),
      serverPidPath: path.join(root, 'server.pid'),
    }
    const params = createCodexRuntimeMcpThreadStartParams(input)

    expect(params).toEqual({
      cwd: input.cwd,
      ephemeral: false,
      config: {
        mcp_servers: {
          [CODEX_RUNTIME_MCP_SMOKE_SERVER_CONFIG_NAME]: {
            command: input.command,
            args: [input.serverPath, '--stdio-server', input.serverPidPath],
            required: false,
            default_tools_approval_mode: 'prompt',
            startup_timeout_sec: CODEX_RUNTIME_MCP_SMOKE_STARTUP_TIMEOUT_SECONDS,
          },
        },
      },
    })
    expect(Object.isFrozen(params)).toBe(true)
    expect(JSON.stringify(params)).not.toMatch(/env|header|secret|token|authorization/i)
  })

  test('restarts the app-server before listing status with the exact thread/start context', () => {
    const root = createTempRoot()
    const input = {
      command: '/usr/bin/bun',
      cwd: path.join(root, 'workspace'),
      serverPath: path.join(root, 'server.mjs'),
      serverPidPath: path.join(root, 'server.pid'),
    }
    const params = createCodexRuntimeMcpThreadStartParams(input)
    const resumeContext = Object.freeze({
      cwd: params.cwd!,
      mcpServers: params.config!.mcp_servers as CodexMcpServersConfig,
    }) satisfies CodexRuntimeMcpThreadResumeContext

    expect(resumeContext.cwd).toBe(input.cwd)
    expect(resumeContext.mcpServers).toBe(params.config!.mcp_servers)
    expect(Object.isFrozen(resumeContext)).toBe(true)

    const source = runCodexRuntimeMcpSmoke.toString()
    expect(source).toMatch(
      /const threadStartParams = createCodexRuntimeMcpThreadStartParams\(\{\s*command: process\.execPath,\s*cwd: fixture\.workspaceRoot,\s*serverPath: fixture\.serverPath,\s*serverPidPath: fixture\.serverPidPath\s*\}\)/,
    )
    expect(source).toMatch(
      /request\(\s*["']thread\/start["'],\s*threadStartParams,\s*\{\s*timeoutMs: REQUEST_TIMEOUT_MS\s*\}\s*\)/,
    )
    expect(source).toMatch(
      /listStatus\(\s*profile\.id,\s*threadId,\s*Object\.freeze\(\{\s*cwd: fixture\.workspaceRoot,\s*mcpServers: threadStartParams\.config\.mcp_servers\s*\}\)\s*\)/,
    )

    const threadStartIndex = source.indexOf('request("thread/start", threadStartParams')
    const inventoryIndex = source.indexOf('pollMcpInventory(lease.transport, threadId)')
    const persistenceIndex = source.indexOf('thread/inject_items', inventoryIndex)
    const firstMcpPidIndex = source.indexOf('readMcpPid(fixture.serverPidPath)', persistenceIndex)
    const terminateProfileIndex = source.indexOf('terminateProfile(', firstMcpPidIndex)
    const firstMcpExitIndex = source.indexOf('waitForProcessExit(', terminateProfileIndex)
    const pidFileRemovalIndex = source.search(
      /rmSync\(fixture\.serverPidPath,\s*\{\s*force:\s*(?:true|!0)\s*\}\)/,
    )
    const listStatusIndex = source.indexOf('runtimeMcpService.listStatus(', pidFileRemovalIndex)
    const secondMcpPidIndex = source.indexOf(
      'readMcpPid(fixture.serverPidPath)',
      firstMcpPidIndex + 1,
    )
    expect(source).toContain('composition.spawned.length !== 2')

    const restartSequence = [
      threadStartIndex,
      inventoryIndex,
      persistenceIndex,
      firstMcpPidIndex,
      terminateProfileIndex,
      firstMcpExitIndex,
      pidFileRemovalIndex,
      listStatusIndex,
      secondMcpPidIndex,
    ]
    expect(restartSequence.every(index => index >= 0)).toBe(true)
    expect(restartSequence).toEqual([...restartSequence].sort((left, right) => left - right))
  })

  test('rejects relative, malformed, aliased, and augmented config paths', () => {
    const root = createTempRoot()
    const valid = {
      command: '/usr/bin/bun',
      cwd: path.join(root, 'workspace'),
      serverPath: path.join(root, 'server.mjs'),
      serverPidPath: path.join(root, 'server.pid'),
    }
    expectSmokeCode(() => createCodexRuntimeMcpThreadStartParams({
      ...valid,
      command: 'bun',
    }), 'mcp_server_invalid')
    expectSmokeCode(() => createCodexRuntimeMcpThreadStartParams({
      ...valid,
      serverPath: `${root}${path.sep}nested${path.sep}..${path.sep}server.mjs`,
    }), 'mcp_server_invalid')
    expectSmokeCode(() => createCodexRuntimeMcpThreadStartParams({
      ...valid,
      serverPidPath: valid.serverPath,
    }), 'mcp_server_invalid')
    expectSmokeCode(() => createCodexRuntimeMcpThreadStartParams({
      ...valid,
      secret: 'must-not-be-forwarded',
    } as never), 'mcp_server_invalid')
  })
})

describe('stdio MCP server', () => {
  test('uses the real SDK and advertises one read-only tool', () => {
    expect(runCodexRuntimeMcpStdioServer.toString()).toContain('new McpServer')
    expect(runCodexRuntimeMcpStdioServer.toString()).toContain('new StdioServerTransport')
    expect(runCodexRuntimeMcpStdioServer.toString())
      .toContain('CODEX_RUNTIME_MCP_SMOKE_TOOL_NAME')
    expect(runCodexRuntimeMcpStdioServer.toString()).toContain('readOnlyHint')
  })
})

describe('Codex MCP inventory validation', () => {
  test('extracts only the fixed server identity and read-only tool summary', () => {
    const response = validInventory({
      ignoredHeader: 'Bearer must-not-appear',
      ignoredEnvironment: { PRIVATE_SECRET: 'must-not-appear' },
    })
    const summary = validateCodexRuntimeMcpInventory(response, validToolResult())

    expect(summary).toEqual({
      server: {
        configName: CODEX_RUNTIME_MCP_SMOKE_SERVER_CONFIG_NAME,
        name: CODEX_RUNTIME_MCP_SMOKE_SERVER_NAME,
        version: CODEX_RUNTIME_MCP_SMOKE_SERVER_VERSION,
      },
      tool: {
        name: CODEX_RUNTIME_MCP_SMOKE_TOOL_NAME,
        readOnly: true,
      },
    })
    expect(Object.isFrozen(summary)).toBe(true)
    expect(Object.isFrozen(summary.server)).toBe(true)
    expect(Object.isFrozen(summary.tool)).toBe(true)
    expect(JSON.stringify(summary)).not.toContain('must-not-appear')
  })

  test('accepts Codex 0.139 empty status details when a direct read-only tool call succeeds', () => {
    const response = validInventory()
    response.data[0]!.serverInfo = null
    response.data[0]!.tools = {}

    expect(validateCodexRuntimeMcpInventory(response, validToolResult()).tool)
      .toEqual({ name: CODEX_RUNTIME_MCP_SMOKE_TOOL_NAME, readOnly: true })
  })

  test('fails closed for missing identity, non-read-only tools, malformed pages, and wrong tool output', () => {
    const missingServer = validInventory()
    missingServer.data[0]!.name = 'different_server'
    const writableTool = validInventory()
    writableTool.data[0]!.tools[CODEX_RUNTIME_MCP_SMOKE_TOOL_NAME]!.annotations.readOnlyHint = false
    const malformed = { data: 'not-an-array', nextCursor: null }

    for (const value of [missingServer, writableTool, malformed]) {
      expectSmokeCode(
        () => validateCodexRuntimeMcpInventory(value, validToolResult()),
        'mcp_status_invalid',
      )
    }
    expectSmokeCode(
      () => validateCodexRuntimeMcpInventory(validInventory(), {
        content: [{ type: 'text', text: 'WRONG_MARKER' }],
      }),
      'mcp_status_invalid',
    )
  })

  test('bounds server and tool inventory sizes', () => {
    const tooManyServers = validInventory()
    tooManyServers.data = Array.from({ length: 129 }, () => validInventory().data[0]!)
    const tooManyTools = validInventory()
    tooManyTools.data[0]!.tools = Object.fromEntries(Array.from(
      { length: 257 },
      (_, index) => [`tool-${index}`, validTool(`tool-${index}`)],
    ))

    expectSmokeCode(
      () => validateCodexRuntimeMcpInventory(tooManyServers, validToolResult()),
      'mcp_status_invalid',
    )
    expectSmokeCode(
      () => validateCodexRuntimeMcpInventory(tooManyTools, validToolResult()),
      'mcp_status_invalid',
    )
  })
})

describe('Codex MCP runtime service validation', () => {
  test('accepts the renderer-safe fixed-version status summary', () => {
    expect(validateCodexRuntimeMcpServiceStatus([{
      name: CODEX_RUNTIME_MCP_SMOKE_SERVER_CONFIG_NAME,
      connected: false,
      authStatus: 'unsupported',
      toolNames: [],
    }])).toBeUndefined()
  })

  test('fails closed for missing, duplicate, augmented, or malformed summaries', () => {
    const valid = {
      name: CODEX_RUNTIME_MCP_SMOKE_SERVER_CONFIG_NAME,
      connected: true,
      authStatus: 'oAuth',
      toolNames: [CODEX_RUNTIME_MCP_SMOKE_TOOL_NAME],
    }
    for (const value of [
      [],
      [valid, { ...valid }],
      [{ ...valid, authorizationUrl: 'https://secret.example.test' }],
      [{ ...valid, connected: 'yes' }],
      [{ ...valid, authStatus: 'provider-secret-status' }],
      [{ ...valid, toolNames: [`bad\nname`] }],
    ]) {
      expectSmokeCode(
        () => validateCodexRuntimeMcpServiceStatus(value),
        'mcp_status_invalid',
      )
    }
  })
})

describe('Codex MCP filesystem containment validation', () => {
  test('accepts an unchanged nested root set and detects file mutations', () => {
    const root = createTempRoot()
    const nested = createDirectory(path.join(root, 'nested'))
    const filePath = path.join(nested, 'state.json')
    writeFileSync(filePath, '{"state":"before"}\n', { mode: 0o600 })
    const before = snapshotCodexRuntimeMcpObservedRoots([root, nested])
    const unchanged = snapshotCodexRuntimeMcpObservedRoots([root, nested])

    expect(validateCodexRuntimeMcpObservedRootsUnchanged(before, unchanged)).toBe(true)
    writeFileSync(filePath, '{"state":"after"}\n', { mode: 0o600 })
    const after = snapshotCodexRuntimeMcpObservedRoots([root, nested])
    expectSmokeCode(
      () => validateCodexRuntimeMcpObservedRootsUnchanged(before, after),
      'filesystem_changed',
    )
  })

  test('detects additions, deletions, permission changes, and unsafe roots', () => {
    const root = createTempRoot()
    const stablePath = path.join(root, 'stable.txt')
    writeFileSync(stablePath, 'stable', { mode: 0o600 })
    const before = snapshotCodexRuntimeMcpObservedRoots([root])
    const filePath = path.join(root, 'new.txt')
    writeFileSync(filePath, 'new', { mode: 0o600 })
    const added = snapshotCodexRuntimeMcpObservedRoots([root])
    expectSmokeCode(
      () => validateCodexRuntimeMcpObservedRootsUnchanged(before, added),
      'filesystem_changed',
    )

    rmSync(filePath)
    const restored = snapshotCodexRuntimeMcpObservedRoots([root])
    expect(validateCodexRuntimeMcpObservedRootsUnchanged(before, restored)).toBe(true)

    chmodSync(stablePath, 0o644)
    const permissionChanged = snapshotCodexRuntimeMcpObservedRoots([root])
    expectSmokeCode(
      () => validateCodexRuntimeMcpObservedRootsUnchanged(before, permissionChanged),
      'filesystem_changed',
    )
    chmodSync(stablePath, 0o600)

    const link = path.join(path.dirname(root), `${path.basename(root)}-link`)
    temporaryRoots.push(link)
    symlinkSync(root, link, 'dir')
    expectSmokeCode(
      () => snapshotCodexRuntimeMcpObservedRoots([link]),
      'filesystem_changed',
    )
  })
})

describe('Codex MCP smoke result redaction', () => {
  test('emits a fixed success schema without runtime provenance or secrets', () => {
    const mcp = validateCodexRuntimeMcpInventory(validInventory(), validToolResult())
    const result = createCodexRuntimeMcpSmokeResult({
      runtimeVersion: '0.139.0',
      protocolVersion: '0.139.0-stable',
      adapterVersion: '1',
      sourceUrl: 'https://user:secret@example.test/runtime',
      requestHeaders: { authorization: 'Bearer private-token' },
    }, mcp, { spawned: 1, orphaned: 0 })

    expect(result).toEqual({
      schemaVersion: CODEX_RUNTIME_MCP_SMOKE_RESULT_SCHEMA_VERSION,
      ok: true,
      runtime: {
        version: '0.139.0',
        protocolVersion: '0.139.0-stable',
      },
      mcp,
      filesystem: { outsideTemporaryDirectoryUnchanged: true },
      processes: { spawned: 1, orphaned: 0 },
    })
    expect(JSON.stringify(result)).not.toMatch(/secret|authorization|bearer|private-token|sourceUrl/i)
  })

  test('emits only fixed error codes and never reflects causes or unknown values', () => {
    const known = createCodexRuntimeMcpSmokeFailure(new CodexRuntimeMcpSmokeError(
      'mcp_status_invalid',
      { cause: new Error('Bearer private-secret') },
    ))
    const unknown = createCodexRuntimeMcpSmokeFailure(new Error('sk-private-secret'))

    expect(known).toEqual({
      schemaVersion: CODEX_RUNTIME_MCP_SMOKE_RESULT_SCHEMA_VERSION,
      ok: false,
      error: 'mcp_status_invalid',
    })
    expect(unknown).toEqual({
      schemaVersion: CODEX_RUNTIME_MCP_SMOKE_RESULT_SCHEMA_VERSION,
      ok: false,
      error: 'internal_error',
    })
    expect(JSON.stringify([known, unknown])).not.toMatch(/bearer|private|secret|sk-/i)
  })

  test('rejects incompatible runtimes and non-zero or empty process reports', () => {
    const mcp = validateCodexRuntimeMcpInventory(validInventory(), validToolResult())
    const runtime = {
      runtimeVersion: '0.139.0',
      protocolVersion: '0.139.0-stable',
      adapterVersion: '1',
    }
    expectSmokeCode(() => createCodexRuntimeMcpSmokeResult(
      { ...runtime, runtimeVersion: '0.140.0' },
      mcp,
      { spawned: 1, orphaned: 0 },
    ), 'internal_error')
    expectSmokeCode(() => createCodexRuntimeMcpSmokeResult(
      runtime,
      mcp,
      { spawned: 0, orphaned: 0 },
    ), 'internal_error')
  })
})

function createTempRoot(): string {
  const root = realpathSync(mkdtempSync(path.join(realpathSync(tmpdir()), 'proma-mcp-smoke-test-')))
  temporaryRoots.push(root)
  return root
}

function createDirectory(directoryPath: string): string {
  mkdirSync(directoryPath, { recursive: false, mode: 0o700 })
  return realpathSync(directoryPath)
}

function expectSmokeCode(
  operation: () => unknown,
  code: CodexRuntimeMcpSmokeErrorCode,
): void {
  try {
    operation()
    throw new Error(`Expected CodexRuntimeMcpSmokeError(${code})`)
  } catch (error) {
    expect(error).toBeInstanceOf(CodexRuntimeMcpSmokeError)
    expect((error as CodexRuntimeMcpSmokeError).code).toBe(code)
    expect((error as Error).message).toBe(`Codex MCP smoke failed: ${code}`)
  }
}

function validInventory(extra: Record<string, unknown> = {}): {
  data: Array<{
    name: string
    serverInfo: Record<string, unknown> | null
    tools: Record<string, ReturnType<typeof validTool>>
    resources: never[]
    resourceTemplates: never[]
    authStatus: string
    [key: string]: unknown
  }>
  nextCursor: null
} {
  return {
    data: [{
      name: CODEX_RUNTIME_MCP_SMOKE_SERVER_CONFIG_NAME,
      serverInfo: {
        name: CODEX_RUNTIME_MCP_SMOKE_SERVER_NAME,
        title: null,
        version: CODEX_RUNTIME_MCP_SMOKE_SERVER_VERSION,
        description: null,
        icons: null,
        websiteUrl: null,
      },
      tools: {
        [CODEX_RUNTIME_MCP_SMOKE_TOOL_NAME]: validTool(
          CODEX_RUNTIME_MCP_SMOKE_TOOL_NAME,
        ),
      },
      resources: [],
      resourceTemplates: [],
      authStatus: 'unsupported',
      ...extra,
    }],
    nextCursor: null,
  }
}

function validToolResult(): { content: Array<{ type: string; text: string }> } {
  return {
    content: [{ type: 'text', text: 'PROMA_MCP_SMOKE_OK_V1' }],
  }
}

function validTool(name: string): {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations: {
    readOnlyHint: boolean
    destructiveHint: boolean
    idempotentHint: boolean
    openWorldHint: boolean
  }
} {
  return {
    name,
    description: 'Read-only smoke tool',
    inputSchema: { type: 'object', properties: {} },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }
}
