#!/usr/bin/env bun

import { createHash } from 'node:crypto'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { resolveVerifiedActiveCodexRuntime } from '../src/main/lib/agent-runtimes/codex/artifacts'
import { createManagedCodexAppServer } from '../src/main/lib/agent-runtimes/codex/managed-app-server'
import {
  createNodeProcessAdapter,
  type NodeCodexAppServerProcess,
} from '../src/main/lib/agent-runtimes/codex/node-process-adapter'
import { CodexProfileStore } from '../src/main/lib/agent-runtimes/codex/profile-store'
import { CodexRuntimeMcpService } from '../src/main/lib/agent-runtimes/codex/runtime-mcp-service'
import type { CodexMcpServersConfig } from '../src/main/lib/agent-runtimes/codex/codex-mcp-config'
import { CODEX_APP_SERVER_PROTOCOL } from '../src/main/lib/agent-runtimes/codex/protocol-metadata'
import type {
  ListMcpServerStatusParams,
  ListMcpServerStatusResponse,
  ThreadStartParams,
  ThreadStartResponse,
} from '../src/main/lib/agent-runtimes/codex/protocol/0.139.0'

export const CODEX_RUNTIME_MCP_SMOKE_RESULT_SCHEMA_VERSION =
  'codex-runtime-mcp-smoke-result-v1' as const
export const CODEX_RUNTIME_MCP_SMOKE_SERVER_CONFIG_NAME =
  'proma_runtime_mcp_smoke' as const
export const CODEX_RUNTIME_MCP_SMOKE_SERVER_NAME =
  'proma-runtime-mcp-smoke-server' as const
export const CODEX_RUNTIME_MCP_SMOKE_SERVER_VERSION = '1.0.0' as const
export const CODEX_RUNTIME_MCP_SMOKE_TOOL_NAME = 'read_smoke_marker' as const
export const CODEX_RUNTIME_MCP_SMOKE_STARTUP_TIMEOUT_SECONDS = 5 as const

const REQUEST_TIMEOUT_MS = 15_000
const INVENTORY_TIMEOUT_MS = 20_000
const CLEANUP_TIMEOUT_MS = 15_000
const PROCESS_EXIT_TIMEOUT_MS = 8_000
const INVENTORY_RETRY_MS = 100
const MAX_STATUS_ENTRIES = 128
const MAX_TOOL_ENTRIES = 256
const MAX_SNAPSHOT_ENTRIES = 50_000
const MCP_SERVER_PID_FILE_NAME = 'mcp-smoke-server.pid'

export interface CodexRuntimeMcpSmokeCliOptions {
  readonly runtimeRoot: string
  readonly profileRoot: string
  readonly logRoot: string
}

export type CodexRuntimeMcpSmokeErrorCode =
  | 'invalid_arguments'
  | 'runtime_unavailable'
  | 'mcp_server_invalid'
  | 'mcp_status_invalid'
  | 'filesystem_changed'
  | 'process_cleanup_failed'
  | 'timeout'
  | 'internal_error'

export class CodexRuntimeMcpSmokeError extends Error {
  constructor(
    readonly code: CodexRuntimeMcpSmokeErrorCode,
    options?: ErrorOptions,
  ) {
    super(`Codex MCP smoke failed: ${code}`, options)
    this.name = 'CodexRuntimeMcpSmokeError'
  }
}

export interface CodexRuntimeMcpInventorySummary {
  readonly server: {
    readonly configName: typeof CODEX_RUNTIME_MCP_SMOKE_SERVER_CONFIG_NAME
    readonly name: typeof CODEX_RUNTIME_MCP_SMOKE_SERVER_NAME
    readonly version: typeof CODEX_RUNTIME_MCP_SMOKE_SERVER_VERSION
  }
  readonly tool: {
    readonly name: typeof CODEX_RUNTIME_MCP_SMOKE_TOOL_NAME
    readonly readOnly: true
  }
}

export interface CodexRuntimeMcpSmokeResult {
  readonly schemaVersion: typeof CODEX_RUNTIME_MCP_SMOKE_RESULT_SCHEMA_VERSION
  readonly ok: true
  readonly runtime: {
    readonly version: '0.139.0'
    readonly protocolVersion: '0.139.0-stable'
  }
  readonly mcp: CodexRuntimeMcpInventorySummary
  readonly filesystem: {
    readonly outsideTemporaryDirectoryUnchanged: true
  }
  readonly processes: {
    readonly spawned: number
    readonly orphaned: 0
  }
}

export interface CodexRuntimeMcpSmokeFailure {
  readonly schemaVersion: typeof CODEX_RUNTIME_MCP_SMOKE_RESULT_SCHEMA_VERSION
  readonly ok: false
  readonly error: CodexRuntimeMcpSmokeErrorCode
}

export interface CodexRuntimeMcpFilesystemSnapshot {
  readonly entryCount: number
  readonly treeSha256: string
}

export interface CodexRuntimeMcpThreadConfigInput {
  readonly command: string
  readonly cwd: string
  readonly serverPath: string
  readonly serverPidPath: string
}

interface SmokeFixture {
  readonly scratchRoot: string
  readonly profileRoot: string
  readonly logRoot: string
  readonly workspaceRoot: string
  readonly tempRoot: string
  readonly serverPath: string
  readonly serverPidPath: string
}

interface SmokeComposition {
  readonly supervisor: ReturnType<typeof createManagedCodexAppServer>
  readonly profileId: string
  readonly spawned: NodeCodexAppServerProcess[]
  releaseLease?: () => void
  mcpPid?: number
}

interface CleanupResult {
  readonly spawned: number
  readonly orphaned: 0
}

interface SnapshotEntry {
  readonly root: string
  readonly relativePath: string
  readonly type: 'directory' | 'file' | 'symlink'
  readonly mode: number
  readonly size: number
  readonly digest: string
}

export function parseCodexRuntimeMcpSmokeArgs(
  args: readonly string[],
): CodexRuntimeMcpSmokeCliOptions {
  const allowed = new Set(['runtime-root', 'profile-root', 'log-root'])
  const values = new Map<string, string>()

  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (typeof argument !== 'string' || !argument.startsWith('--')) {
      throw new CodexRuntimeMcpSmokeError('invalid_arguments')
    }
    const key = argument.slice(2)
    if (!allowed.has(key) || values.has(key)) {
      throw new CodexRuntimeMcpSmokeError('invalid_arguments')
    }
    const value = args[index + 1]
    if (typeof value !== 'string' || value.startsWith('--')) {
      throw new CodexRuntimeMcpSmokeError('invalid_arguments')
    }
    values.set(key, requireSafeCliPath(value))
    index += 1
  }

  if (values.size !== allowed.size) {
    throw new CodexRuntimeMcpSmokeError('invalid_arguments')
  }
  return Object.freeze({
    runtimeRoot: values.get('runtime-root')!,
    profileRoot: values.get('profile-root')!,
    logRoot: values.get('log-root')!,
  })
}

export function resolveCodexRuntimeMcpSmokeRoots(
  options: CodexRuntimeMcpSmokeCliOptions,
): CodexRuntimeMcpSmokeCliOptions {
  if (!isPlainRecord(options)) {
    throw new CodexRuntimeMcpSmokeError('invalid_arguments')
  }
  const keys = Object.keys(options).sort()
  if (keys.join('\0') !== ['logRoot', 'profileRoot', 'runtimeRoot'].join('\0')) {
    throw new CodexRuntimeMcpSmokeError('invalid_arguments')
  }

  const runtimeRoot = validateManagedDirectory(options.runtimeRoot)
  const profileRoot = validateManagedDirectory(options.profileRoot)
  const logRoot = validateManagedDirectory(options.logRoot)
  const canonicalRoots = [runtimeRoot, profileRoot, logRoot].map(root => realpathSync(root))
  if (new Set(canonicalRoots).size !== canonicalRoots.length) {
    throw new CodexRuntimeMcpSmokeError('invalid_arguments')
  }
  return Object.freeze({ runtimeRoot, profileRoot, logRoot })
}

export async function runCodexRuntimeMcpStdioServer(pidPath: string): Promise<void> {
  const safePidPath = requireNormalizedAbsolutePath(pidPath, 'mcp_server_invalid')
  const server = new McpServer({
    name: CODEX_RUNTIME_MCP_SMOKE_SERVER_NAME,
    version: CODEX_RUNTIME_MCP_SMOKE_SERVER_VERSION,
  })
  server.registerTool(CODEX_RUNTIME_MCP_SMOKE_TOOL_NAME, {
    description: 'Return a fixed local smoke marker without filesystem or network access.',
    annotations: {
      title: 'Read smoke marker',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  }, async () => ({
    content: [{ type: 'text', text: 'PROMA_MCP_SMOKE_OK_V1' }],
  }))
  const transport = new StdioServerTransport()
  process.stdin.once('end', () => {
    void server.close().finally(() => process.exit(0))
  })
  await server.connect(transport)
  writeFileSync(safePidPath, `${process.pid}\n`, { flag: 'wx', mode: 0o600 })
}

export function validateCodexRuntimeMcpInventory(
  statusValue: unknown,
  toolResultValue: unknown,
): CodexRuntimeMcpInventorySummary {
  const response = requirePlainRecord(statusValue, 'mcp_status_invalid')
  if (!Array.isArray(response.data)
    || response.data.length === 0
    || response.data.length > MAX_STATUS_ENTRIES
    || !(response.nextCursor === null || typeof response.nextCursor === 'string')) {
    throw new CodexRuntimeMcpSmokeError('mcp_status_invalid')
  }

  const status = response.data.find((candidate) => (
    isPlainRecord(candidate)
    && candidate.name === CODEX_RUNTIME_MCP_SMOKE_SERVER_CONFIG_NAME
  ))
  if (!status) throw new CodexRuntimeMcpSmokeError('mcp_status_invalid')

  if (status.serverInfo !== null) {
    const serverInfo = requirePlainRecord(status.serverInfo, 'mcp_status_invalid')
    if (serverInfo.name !== CODEX_RUNTIME_MCP_SMOKE_SERVER_NAME
      || serverInfo.version !== CODEX_RUNTIME_MCP_SMOKE_SERVER_VERSION) {
      throw new CodexRuntimeMcpSmokeError('mcp_status_invalid')
    }
  }
  if (!['unsupported', 'notLoggedIn', 'bearerToken', 'oAuth'].includes(
    String(status.authStatus),
  )) {
    throw new CodexRuntimeMcpSmokeError('mcp_status_invalid')
  }

  const tools = requirePlainRecord(status.tools, 'mcp_status_invalid')
  const toolEntries = Object.entries(tools)
  if (toolEntries.length > MAX_TOOL_ENTRIES) {
    throw new CodexRuntimeMcpSmokeError('mcp_status_invalid')
  }
  if (toolEntries.length > 0
    && !toolEntries.map(([, candidate]) => candidate).some(isExpectedReadOnlyTool)) {
    throw new CodexRuntimeMcpSmokeError('mcp_status_invalid')
  }

  const toolResult = requirePlainRecord(toolResultValue, 'mcp_status_invalid')
  if (toolResult.isError === true
    || !Array.isArray(toolResult.content)
    || toolResult.content.length === 0
    || toolResult.content.length > 16
    || !toolResult.content.some(candidate => isPlainRecord(candidate)
      && candidate.type === 'text'
      && candidate.text === 'PROMA_MCP_SMOKE_OK_V1')) {
    throw new CodexRuntimeMcpSmokeError('mcp_status_invalid')
  }

  return Object.freeze({
    server: Object.freeze({
      configName: CODEX_RUNTIME_MCP_SMOKE_SERVER_CONFIG_NAME,
      name: CODEX_RUNTIME_MCP_SMOKE_SERVER_NAME,
      version: CODEX_RUNTIME_MCP_SMOKE_SERVER_VERSION,
    }),
    tool: Object.freeze({
      name: CODEX_RUNTIME_MCP_SMOKE_TOOL_NAME,
      readOnly: true,
    }),
  })
}

export function snapshotCodexRuntimeMcpObservedRoots(
  roots: readonly string[],
): CodexRuntimeMcpFilesystemSnapshot {
  if (!Array.isArray(roots) || roots.length === 0 || roots.length > 16) {
    throw new CodexRuntimeMcpSmokeError('filesystem_changed')
  }
  const canonicalRoots = roots.map(root => canonicalRealDirectory(root, 'filesystem_changed'))
  const uniqueRoots = [...new Set(canonicalRoots)]
  const topLevelRoots = uniqueRoots.filter(candidate => !uniqueRoots.some(other => (
    other !== candidate && isPathAtOrBelow(other, candidate)
  )))
  const entries: SnapshotEntry[] = []

  for (const root of topLevelRoots.sort()) {
    const metadata = lstatSync(root)
    entries.push({
      root,
      relativePath: '.',
      type: 'directory',
      mode: metadata.mode & 0o7777,
      size: 0,
      digest: '',
    })
    snapshotDirectory(root, root, entries)
  }
  entries.sort((left, right) => (
    left.root.localeCompare(right.root)
    || left.relativePath.localeCompare(right.relativePath)
  ))
  const serialized = entries.map(entry => [
    entry.root,
    entry.relativePath,
    entry.type,
    String(entry.mode),
    String(entry.size),
    entry.digest,
  ].join('\0')).join('\n')
  return Object.freeze({
    entryCount: entries.length,
    treeSha256: sha256(serialized),
  })
}

export function validateCodexRuntimeMcpObservedRootsUnchanged(
  before: CodexRuntimeMcpFilesystemSnapshot,
  after: CodexRuntimeMcpFilesystemSnapshot,
): true {
  if (!isValidFilesystemSnapshot(before)
    || !isValidFilesystemSnapshot(after)
    || before.entryCount !== after.entryCount
    || before.treeSha256 !== after.treeSha256) {
    throw new CodexRuntimeMcpSmokeError('filesystem_changed')
  }
  return true
}

export function createCodexRuntimeMcpSmokeResult(
  runtime: unknown,
  mcp: CodexRuntimeMcpInventorySummary,
  processes: CleanupResult,
): CodexRuntimeMcpSmokeResult {
  const active = requirePlainRecord(runtime, 'runtime_unavailable')
  if (active.runtimeVersion !== CODEX_APP_SERVER_PROTOCOL.codexVersion
    || active.protocolVersion !== CODEX_APP_SERVER_PROTOCOL.protocolVersion
    || active.adapterVersion !== CODEX_APP_SERVER_PROTOCOL.adapterVersion
    || !isValidInventorySummary(mcp)
    || !Number.isSafeInteger(processes.spawned)
    || processes.spawned < 1
    || processes.orphaned !== 0) {
    throw new CodexRuntimeMcpSmokeError('internal_error')
  }
  return Object.freeze({
    schemaVersion: CODEX_RUNTIME_MCP_SMOKE_RESULT_SCHEMA_VERSION,
    ok: true,
    runtime: Object.freeze({
      version: CODEX_APP_SERVER_PROTOCOL.codexVersion,
      protocolVersion: CODEX_APP_SERVER_PROTOCOL.protocolVersion,
    }),
    mcp,
    filesystem: Object.freeze({
      outsideTemporaryDirectoryUnchanged: true,
    }),
    processes: Object.freeze({
      spawned: processes.spawned,
      orphaned: 0,
    }),
  })
}

export function createCodexRuntimeMcpSmokeFailure(
  error: unknown,
): CodexRuntimeMcpSmokeFailure {
  return Object.freeze({
    schemaVersion: CODEX_RUNTIME_MCP_SMOKE_RESULT_SCHEMA_VERSION,
    ok: false,
    error: error instanceof CodexRuntimeMcpSmokeError ? error.code : 'internal_error',
  })
}

export function createCodexRuntimeMcpThreadStartParams(
  input: CodexRuntimeMcpThreadConfigInput,
): ThreadStartParams {
  if (!isPlainRecord(input)
    || Object.keys(input).sort().join('\0')
      !== ['command', 'cwd', 'serverPath', 'serverPidPath'].join('\0')) {
    throw new CodexRuntimeMcpSmokeError('mcp_server_invalid')
  }
  const command = requireNormalizedAbsolutePath(input.command, 'mcp_server_invalid')
  const cwd = requireNormalizedAbsolutePath(input.cwd, 'mcp_server_invalid')
  const serverPath = requireNormalizedAbsolutePath(input.serverPath, 'mcp_server_invalid')
  const serverPidPath = requireNormalizedAbsolutePath(input.serverPidPath, 'mcp_server_invalid')
  if (serverPath === serverPidPath) {
    throw new CodexRuntimeMcpSmokeError('mcp_server_invalid')
  }
  return Object.freeze({
    cwd,
    ephemeral: false,
    config: Object.freeze({
      mcp_servers: Object.freeze({
        [CODEX_RUNTIME_MCP_SMOKE_SERVER_CONFIG_NAME]: Object.freeze({
          command,
          args: Object.freeze([serverPath, '--stdio-server', serverPidPath]),
          required: false,
          default_tools_approval_mode: 'prompt',
          startup_timeout_sec: CODEX_RUNTIME_MCP_SMOKE_STARTUP_TIMEOUT_SECONDS,
        }),
      }),
    }),
  })
}

export async function runCodexRuntimeMcpSmoke(
  options: CodexRuntimeMcpSmokeCliOptions,
): Promise<CodexRuntimeMcpSmokeResult> {
  const roots = resolveCodexRuntimeMcpSmokeRoots(options)
  const observedRoots = [roots.runtimeRoot, roots.profileRoot, roots.logRoot]
  const before = snapshotCodexRuntimeMcpObservedRoots(observedRoots)
  const fixture = createSmokeFixture(observedRoots)
  let composition: SmokeComposition | undefined
  let activeRuntime: unknown
  let inventory: CodexRuntimeMcpInventorySummary | undefined
  let primaryError: CodexRuntimeMcpSmokeError | undefined
  let cleanupResult: CleanupResult | undefined

  try {
    activeRuntime = await withHardTimeout(
      resolveVerifiedActiveCodexRuntime(roots.runtimeRoot),
      'runtime_unavailable',
      REQUEST_TIMEOUT_MS,
    )
    assertCompatibleRuntime(activeRuntime)

    // The supplied profile root remains immutable. A throwaway profile gives the
    // real app-server a private CODEX_HOME and prevents persistent thread state.
    await withHardTimeout(
      new CodexProfileStore({ rootDir: roots.profileRoot }).list(),
      'runtime_unavailable',
      REQUEST_TIMEOUT_MS,
    )
    const profileStore = new CodexProfileStore({ rootDir: fixture.profileRoot })
    const profile = await withHardTimeout(
      profileStore.getOrCreateDefault(),
      'runtime_unavailable',
      REQUEST_TIMEOUT_MS,
    )
    const runtimeProfile = await withHardTimeout(
      profileStore.getRuntimeProfile(profile.id),
      'runtime_unavailable',
      REQUEST_TIMEOUT_MS,
    )
    const spawned: NodeCodexAppServerProcess[] = []
    const spawnProcess = createNodeProcessAdapter()
    const supervisor = createManagedCodexAppServer({
      runtimeRoot: roots.runtimeRoot,
      logRoot: fixture.logRoot,
      environment: {
        ...process.env,
        HOME: fixture.scratchRoot,
        TMPDIR: fixture.tempRoot,
        TMP: fixture.tempRoot,
        TEMP: fixture.tempRoot,
      },
      clientInfo: {
        name: 'proma-runtime-mcp-smoke',
        title: 'Proma Runtime MCP Smoke',
        version: '0.0.0',
      },
      createProcess(spec) {
        const processHandle = spawnProcess(spec)
        spawned.push(processHandle)
        return processHandle
      },
    })
    composition = { supervisor, profileId: profile.id, spawned }

    const lease = await withHardTimeout(
      supervisor.getProfileLease(runtimeProfile),
      'runtime_unavailable',
      REQUEST_TIMEOUT_MS,
    )
    composition.releaseLease = lease.release
    const threadStartParams = createCodexRuntimeMcpThreadStartParams({
      command: process.execPath,
      cwd: fixture.workspaceRoot,
      serverPath: fixture.serverPath,
      serverPidPath: fixture.serverPidPath,
    })
    const thread = await withHardTimeout(
      lease.transport.request<ThreadStartResponse>(
        'thread/start',
        threadStartParams,
        { timeoutMs: REQUEST_TIMEOUT_MS },
      ),
      'mcp_server_invalid',
      REQUEST_TIMEOUT_MS,
    )
    const threadId = readThreadId(thread)
    inventory = await pollMcpInventory(lease.transport, threadId)
    const injected = await withHardTimeout(
      lease.transport.request<unknown>(
        'thread/inject_items',
        {
          threadId,
          items: [{
            type: 'message',
            role: 'user',
            content: [{
              type: 'input_text',
              text: 'PROMA_MCP_RESUME_SMOKE_V1',
            }],
          }],
        },
        { timeoutMs: REQUEST_TIMEOUT_MS },
      ),
      'mcp_status_invalid',
      REQUEST_TIMEOUT_MS,
    )
    if (!isPlainRecord(injected) || Object.keys(injected).length !== 0) {
      throw new CodexRuntimeMcpSmokeError('mcp_status_invalid')
    }

    // Reproduce the packaged-app restart boundary: the status service must load
    // a persisted thread into a fresh app-server generation before querying MCP.
    const initialMcpPid = readMcpPid(fixture.serverPidPath)
    composition.releaseLease?.()
    composition.releaseLease = undefined
    await withHardTimeout(
      supervisor.terminateProfile(profile.id),
      'process_cleanup_failed',
      CLEANUP_TIMEOUT_MS,
    )
    if (!await waitForProcessExit(initialMcpPid, PROCESS_EXIT_TIMEOUT_MS)) {
      throw new CodexRuntimeMcpSmokeError('process_cleanup_failed')
    }
    rmSync(fixture.serverPidPath, { force: true })

    const runtimeMcpService = new CodexRuntimeMcpService({
      profileStore,
      supervisor,
    })
    try {
      const statuses = await withHardTimeout(
        runtimeMcpService.listStatus(profile.id, threadId, Object.freeze({
          cwd: fixture.workspaceRoot,
          mcpServers: threadStartParams.config!.mcp_servers as CodexMcpServersConfig,
        })),
        'mcp_status_invalid',
        REQUEST_TIMEOUT_MS,
      )
      validateCodexRuntimeMcpServiceStatus(statuses)
    } finally {
      runtimeMcpService.dispose()
    }
    composition.mcpPid = readMcpPid(fixture.serverPidPath)
    if (composition.spawned.length !== 2) {
      throw new CodexRuntimeMcpSmokeError('mcp_status_invalid')
    }
    if (!isProcessAlive(composition.mcpPid)) {
      throw new CodexRuntimeMcpSmokeError('mcp_server_invalid')
    }
  } catch (error) {
    primaryError = normalizeSmokeError(error)
  } finally {
    try {
      cleanupResult = await cleanupComposition(composition, fixture.serverPidPath)
    } catch (error) {
      primaryError = normalizeSmokeError(error, 'process_cleanup_failed')
    }

    try {
      const after = snapshotCodexRuntimeMcpObservedRoots(observedRoots)
      validateCodexRuntimeMcpObservedRootsUnchanged(before, after)
    } catch (error) {
      primaryError = normalizeSmokeError(error, 'filesystem_changed')
    }

    try {
      rmSync(fixture.scratchRoot, { recursive: true, force: true })
    } catch (error) {
      primaryError = normalizeSmokeError(error, 'process_cleanup_failed')
    }
  }

  if (primaryError) throw primaryError
  if (!activeRuntime || !inventory || !cleanupResult) {
    throw new CodexRuntimeMcpSmokeError('internal_error')
  }
  return createCodexRuntimeMcpSmokeResult(activeRuntime, inventory, cleanupResult)
}

export function validateCodexRuntimeMcpServiceStatus(value: unknown): void {
  if (!Array.isArray(value) || value.length > MAX_STATUS_ENTRIES) {
    throw new CodexRuntimeMcpSmokeError('mcp_status_invalid')
  }
  const matches = value.filter((entry) => (
    isPlainRecord(entry)
    && entry.name === CODEX_RUNTIME_MCP_SMOKE_SERVER_CONFIG_NAME
  ))
  if (matches.length !== 1) {
    throw new CodexRuntimeMcpSmokeError('mcp_status_invalid')
  }
  const match = matches[0]!
  if (Object.keys(match).sort().join('\0')
      !== ['authStatus', 'connected', 'name', 'toolNames'].join('\0')
    || typeof match.connected !== 'boolean'
    || !['unsupported', 'notLoggedIn', 'bearerToken', 'oAuth'].includes(
      String(match.authStatus),
    )
    || !Array.isArray(match.toolNames)
    || match.toolNames.length > MAX_TOOL_ENTRIES
    || match.toolNames.some(toolName => (
      typeof toolName !== 'string'
      || toolName.length === 0
      || toolName.length > 256
      || /[\u0000-\u001f\u007f]/u.test(toolName)
    ))) {
    throw new CodexRuntimeMcpSmokeError('mcp_status_invalid')
  }
}

async function pollMcpInventory(
  transport: {
    request<TResult = unknown>(
      method: string,
      params?: unknown,
      options?: { timeoutMs?: number },
    ): Promise<TResult>
  },
  threadId: string,
): Promise<CodexRuntimeMcpInventorySummary> {
  const deadline = Date.now() + INVENTORY_TIMEOUT_MS
  const params: ListMcpServerStatusParams = {
    threadId,
    detail: 'full',
    limit: MAX_STATUS_ENTRIES,
  }
  while (Date.now() < deadline) {
    const remaining = Math.max(1, deadline - Date.now())
    try {
      const status = await transport.request<ListMcpServerStatusResponse>(
        'mcpServerStatus/list',
        params,
        { timeoutMs: Math.min(3_000, remaining) },
      )
      const toolResult = await transport.request<unknown>(
        'mcpServer/tool/call',
        {
          threadId,
          server: CODEX_RUNTIME_MCP_SMOKE_SERVER_CONFIG_NAME,
          tool: CODEX_RUNTIME_MCP_SMOKE_TOOL_NAME,
          arguments: {},
        },
        { timeoutMs: Math.min(3_000, remaining) },
      )
      return validateCodexRuntimeMcpInventory(status, toolResult)
    } catch {
      await delay(Math.min(INVENTORY_RETRY_MS, remaining))
    }
  }
  throw new CodexRuntimeMcpSmokeError('timeout')
}

function createSmokeFixture(observedRoots: readonly string[]): SmokeFixture {
  const scratchRoot = realpathSync(mkdtempSync(
    path.join(realpathSync(tmpdir()), 'proma-codex-runtime-mcp-smoke-'),
  ))
  try {
    chmodSync(scratchRoot, 0o700)
    if (observedRoots.some(root => isPathAtOrBelow(realpathSync(root), scratchRoot))) {
      throw new CodexRuntimeMcpSmokeError('invalid_arguments')
    }
    const profileRoot = createPrivateDirectory(path.join(scratchRoot, 'profiles'))
    const logRoot = createPrivateDirectory(path.join(scratchRoot, 'logs'))
    const workspaceRoot = createPrivateDirectory(path.join(scratchRoot, 'workspace'))
    const tempRoot = createPrivateDirectory(path.join(scratchRoot, 'tmp'))
    return Object.freeze({
      scratchRoot,
      profileRoot,
      logRoot,
      workspaceRoot,
      tempRoot,
      serverPath: requireNormalizedAbsolutePath(
        fileURLToPath(import.meta.url),
        'mcp_server_invalid',
      ),
      serverPidPath: path.join(scratchRoot, MCP_SERVER_PID_FILE_NAME),
    })
  } catch (error) {
    rmSync(scratchRoot, { recursive: true, force: true })
    throw normalizeSmokeError(error, 'internal_error')
  }
}

async function cleanupComposition(
  composition: SmokeComposition | undefined,
  pidPath: string,
): Promise<CleanupResult> {
  if (!composition) return Object.freeze({ spawned: 0, orphaned: 0 })

  let cleanupFailed = false
  composition.releaseLease?.()
  composition.releaseLease = undefined
  try {
    await withHardTimeout(
      composition.supervisor.terminateProfile(composition.profileId),
      'process_cleanup_failed',
      CLEANUP_TIMEOUT_MS,
    )
  } catch {
    cleanupFailed = true
  }
  try {
    await withHardTimeout(
      composition.supervisor.dispose(),
      'process_cleanup_failed',
      CLEANUP_TIMEOUT_MS,
    )
  } catch {
    cleanupFailed = true
  }

  for (const processHandle of composition.spawned) {
    try {
      await withHardTimeout(
        processHandle.exited.catch(() => undefined),
        'process_cleanup_failed',
        PROCESS_EXIT_TIMEOUT_MS,
      )
    } catch {
      cleanupFailed = true
    }
  }
  composition.mcpPid ??= tryReadMcpPid(pidPath)
  if (composition.mcpPid !== undefined) {
    const exited = await waitForProcessExit(composition.mcpPid, PROCESS_EXIT_TIMEOUT_MS)
    if (!exited) cleanupFailed = true
  }

  const orphanedAppServers = composition.spawned.filter(processHandle => (
    processHandle.pid !== undefined && isProcessAlive(processHandle.pid)
  ))
  const orphanedMcpPid = composition.mcpPid !== undefined
    && isProcessAlive(composition.mcpPid)
    ? composition.mcpPid
    : undefined

  if (cleanupFailed || orphanedAppServers.length > 0 || orphanedMcpPid !== undefined) {
    for (const processHandle of orphanedAppServers) {
      try {
        await processHandle.killTree('SIGKILL')
      } catch {
        // The smoke still fails with a fixed code after best-effort cleanup.
      }
    }
    if (orphanedMcpPid !== undefined) {
      try {
        process.kill(orphanedMcpPid, 'SIGKILL')
      } catch {
        // The smoke still fails with a fixed code after best-effort cleanup.
      }
    }
    await Promise.all([
      ...orphanedAppServers.map(processHandle => (
        processHandle.exited.catch(() => undefined)
      )),
      ...(orphanedMcpPid === undefined
        ? []
        : [waitForProcessExit(orphanedMcpPid, PROCESS_EXIT_TIMEOUT_MS)]),
    ]).catch(() => undefined)
    throw new CodexRuntimeMcpSmokeError('process_cleanup_failed')
  }
  return Object.freeze({
    spawned: composition.spawned.length,
    orphaned: 0,
  })
}

function readThreadId(value: unknown): string {
  const response = requirePlainRecord(value, 'mcp_server_invalid')
  const thread = requirePlainRecord(response.thread, 'mcp_server_invalid')
  if (typeof thread.id !== 'string'
    || thread.id.length === 0
    || thread.id.length > 256
    || /[\u0000-\u001f\u007f]/.test(thread.id)) {
    throw new CodexRuntimeMcpSmokeError('mcp_server_invalid')
  }
  return thread.id
}

function readMcpPid(pidPath: string): number {
  const pid = tryReadMcpPid(pidPath)
  if (pid === undefined) throw new CodexRuntimeMcpSmokeError('mcp_server_invalid')
  return pid
}

function tryReadMcpPid(pidPath: string): number | undefined {
  try {
    const metadata = lstatSync(pidPath)
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 32) return undefined
    const value = readFileSync(pidPath, 'utf8')
    if (!/^[1-9][0-9]{0,9}\n$/.test(value)) return undefined
    const pid = Number(value.trim())
    return Number.isSafeInteger(pid) && pid > 1 ? pid : undefined
  } catch (error) {
    return undefined
  }
}

function assertCompatibleRuntime(value: unknown): void {
  const active = requirePlainRecord(value, 'runtime_unavailable')
  if (active.runtimeVersion !== CODEX_APP_SERVER_PROTOCOL.codexVersion
    || active.protocolVersion !== CODEX_APP_SERVER_PROTOCOL.protocolVersion
    || active.adapterVersion !== CODEX_APP_SERVER_PROTOCOL.adapterVersion) {
    throw new CodexRuntimeMcpSmokeError('runtime_unavailable')
  }
}

function snapshotDirectory(
  root: string,
  current: string,
  entries: SnapshotEntry[],
): void {
  for (const name of readdirSync(current).sort()) {
    if (entries.length >= MAX_SNAPSHOT_ENTRIES) {
      throw new CodexRuntimeMcpSmokeError('filesystem_changed')
    }
    const childPath = path.join(current, name)
    const relativePath = path.relative(root, childPath).split(path.sep).join('/')
    if (!relativePath || relativePath === '..' || relativePath.startsWith('../')) {
      throw new CodexRuntimeMcpSmokeError('filesystem_changed')
    }
    const metadata = lstatSync(childPath)
    const mode = metadata.mode & 0o7777
    if (metadata.isSymbolicLink()) {
      const target = readlinkSync(childPath)
      entries.push({
        root,
        relativePath,
        type: 'symlink',
        mode,
        size: Buffer.byteLength(target),
        digest: sha256(target),
      })
      continue
    }
    if (metadata.isDirectory()) {
      entries.push({ root, relativePath, type: 'directory', mode, size: 0, digest: '' })
      snapshotDirectory(root, childPath, entries)
      continue
    }
    if (!metadata.isFile()) throw new CodexRuntimeMcpSmokeError('filesystem_changed')
    const content = readFileSync(childPath)
    if (content.byteLength !== metadata.size) {
      throw new CodexRuntimeMcpSmokeError('filesystem_changed')
    }
    entries.push({
      root,
      relativePath,
      type: 'file',
      mode,
      size: content.byteLength,
      digest: sha256(content),
    })
  }
}

function isExpectedReadOnlyTool(value: unknown): boolean {
  if (!isPlainRecord(value)
    || value.name !== CODEX_RUNTIME_MCP_SMOKE_TOOL_NAME
    || !isPlainRecord(value.annotations)) return false
  return value.annotations.readOnlyHint === true
    && value.annotations.destructiveHint === false
    && value.annotations.openWorldHint === false
}

function isValidInventorySummary(value: unknown): value is CodexRuntimeMcpInventorySummary {
  return isPlainRecord(value)
    && isPlainRecord(value.server)
    && value.server.configName === CODEX_RUNTIME_MCP_SMOKE_SERVER_CONFIG_NAME
    && value.server.name === CODEX_RUNTIME_MCP_SMOKE_SERVER_NAME
    && value.server.version === CODEX_RUNTIME_MCP_SMOKE_SERVER_VERSION
    && isPlainRecord(value.tool)
    && value.tool.name === CODEX_RUNTIME_MCP_SMOKE_TOOL_NAME
    && value.tool.readOnly === true
}

function isValidFilesystemSnapshot(value: unknown): value is CodexRuntimeMcpFilesystemSnapshot {
  return isPlainRecord(value)
    && Number.isSafeInteger(value.entryCount)
    && (value.entryCount as number) >= 0
    && typeof value.treeSha256 === 'string'
    && /^[a-f0-9]{64}$/.test(value.treeSha256)
}

function validateManagedDirectory(value: unknown): string {
  if (typeof value !== 'string') throw new CodexRuntimeMcpSmokeError('invalid_arguments')
  const resolved = requireSafeCliPath(value)
  canonicalRealDirectory(resolved, 'invalid_arguments')
  // Keep the lexical installer root because macOS may canonicalize /tmp to /private/tmp.
  return resolved
}

function canonicalRealDirectory(
  directoryPath: string,
  errorCode: CodexRuntimeMcpSmokeErrorCode,
): string {
  try {
    const metadata = lstatSync(directoryPath)
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      throw new CodexRuntimeMcpSmokeError(errorCode)
    }
    const canonical = realpathSync(directoryPath)
    if (canonical === path.parse(canonical).root) {
      throw new CodexRuntimeMcpSmokeError(errorCode)
    }
    return canonical
  } catch (error) {
    if (error instanceof CodexRuntimeMcpSmokeError) throw error
    throw new CodexRuntimeMcpSmokeError(errorCode, {
      cause: error instanceof Error ? error : undefined,
    })
  }
}

function createPrivateDirectory(directoryPath: string): string {
  mkdirSync(directoryPath, { recursive: false, mode: 0o700 })
  chmodSync(directoryPath, 0o700)
  return realpathSync(directoryPath)
}

function requireSafeCliPath(value: string): string {
  if (!value
    || value !== value.trim()
    || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new CodexRuntimeMcpSmokeError('invalid_arguments')
  }
  const resolved = path.resolve(value)
  if (resolved === path.parse(resolved).root) {
    throw new CodexRuntimeMcpSmokeError('invalid_arguments')
  }
  return resolved
}

function requireNormalizedAbsolutePath(
  value: unknown,
  errorCode: CodexRuntimeMcpSmokeErrorCode,
): string {
  if (typeof value !== 'string'
    || !value
    || value.length > 8_192
    || !path.isAbsolute(value)
    || path.normalize(value) !== value
    || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new CodexRuntimeMcpSmokeError(errorCode)
  }
  return value
}

function requirePlainRecord(
  value: unknown,
  errorCode: CodexRuntimeMcpSmokeErrorCode,
): Record<string, unknown> {
  if (!isPlainRecord(value)) throw new CodexRuntimeMcpSmokeError(errorCode)
  return value
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function isPathAtOrBelow(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === ''
    || (relative !== '..'
      && !relative.startsWith(`..${path.sep}`)
      && !path.isAbsolute(relative))
}

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(isNodeError(error) && error.code === 'ESRCH')
  }
}

async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true
    await delay(50)
  }
  return !isProcessAlive(pid)
}

function delay(durationMs: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, durationMs))
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error
}

async function withHardTimeout<T>(
  operation: Promise<T>,
  errorCode: CodexRuntimeMcpSmokeErrorCode,
  timeoutMs: number,
): Promise<T> {
  let handle: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    handle = setTimeout(() => reject(new CodexRuntimeMcpSmokeError(
      errorCode === 'process_cleanup_failed' ? errorCode : 'timeout',
    )), timeoutMs)
  })
  try {
    return await Promise.race([operation, timeout])
  } catch (error) {
    if (error instanceof CodexRuntimeMcpSmokeError) throw error
    throw new CodexRuntimeMcpSmokeError(errorCode, {
      cause: error instanceof Error ? error : undefined,
    })
  } finally {
    if (handle) clearTimeout(handle)
  }
}

function normalizeSmokeError(
  error: unknown,
  fallback: CodexRuntimeMcpSmokeErrorCode = 'internal_error',
): CodexRuntimeMcpSmokeError {
  return error instanceof CodexRuntimeMcpSmokeError
    ? error
    : new CodexRuntimeMcpSmokeError(fallback, {
        cause: error instanceof Error ? error : undefined,
      })
}

async function main(): Promise<void> {
  try {
    const result = await runCodexRuntimeMcpSmoke(
      parseCodexRuntimeMcpSmokeArgs(process.argv.slice(2)),
    )
    console.log(JSON.stringify(result, null, 2))
  } catch (error) {
    console.error(JSON.stringify(createCodexRuntimeMcpSmokeFailure(error), null, 2))
    process.exitCode = 1
  }
}

if (import.meta.main) {
  if (process.argv[2] === '--stdio-server') {
    if (process.argv.length !== 4) {
      process.exitCode = 1
    } else {
      await runCodexRuntimeMcpStdioServer(process.argv[3]!)
    }
  } else {
    await main()
  }
}
