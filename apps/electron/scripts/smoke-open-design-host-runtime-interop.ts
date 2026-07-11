#!/usr/bin/env bun
import assert from 'node:assert/strict'
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs'
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  HOST_AGENT_API_SCHEMA_VERSION,
  isHostAgentEvent,
  type HostAgentCapabilitiesResponse,
  type HostAgentEvent,
} from '@proma/shared'

import {
  HOST_AGENT_BROKER_METHODS,
  ModuleGrantService,
} from '../src/main/lib/host-agent-broker/module-grant'
import {
  HostAgentBrokerServer,
  type HostAgentBrokerExecutor,
  type HostAgentExecutionSession,
  type HostAgentExecutionStartTurnInput,
  type HostAgentExecutorCreateSessionInput,
} from '../src/main/lib/host-agent-broker/server'

const MODEL_ID = 'gpt-5.4'
const PROMPT = 'Return the deterministic cross-repository marker.'
const MARKER = 'PROMA_OPEN_DESIGN_HOST_INTEROP_OK_V1'
const OUTPUT_LIMIT_BYTES = 2 * 1024 * 1024
const TIMEOUT_MS = 20_000

class InteropExecutionSession implements HostAgentExecutionSession {
  startInput?: HostAgentExecutionStartTurnInput
  disposed = false

  async startTurn(input: HostAgentExecutionStartTurnInput): Promise<void> {
    this.startInput = input
    await new Promise<void>(resolve => setTimeout(resolve, 10))
    for (const event of [
      { type: 'turn.started' as const },
      { type: 'message.delta' as const, delta: MARKER },
      { type: 'turn.completed' as const },
    ]) {
      if (!input.publish(event)) throw new Error('Interop publisher rejected a valid event')
    }
  }

  interrupt(): void {}

  dispose(): void {
    this.disposed = true
  }
}

class InteropExecutor implements HostAgentBrokerExecutor {
  readonly capabilitiesValue = Object.freeze({
    schemaVersion: HOST_AGENT_API_SCHEMA_VERSION,
    runtimes: Object.freeze([Object.freeze({
      runtime: 'codex-app-server' as const,
      modelIds: Object.freeze([MODEL_ID]),
      capabilities: Object.freeze({
        messageDelta: true,
        reasoningDelta: true,
        presentationItems: true,
        interrupt: true,
      }),
    })]),
  }) satisfies HostAgentCapabilitiesResponse

  createInput?: HostAgentExecutorCreateSessionInput
  execution?: InteropExecutionSession

  capabilities(): HostAgentCapabilitiesResponse {
    return this.capabilitiesValue
  }

  createSession(input: HostAgentExecutorCreateSessionInput): HostAgentExecutionSession {
    this.createInput = input
    this.execution = new InteropExecutionSession()
    return this.execution
  }
}

interface ShimResult {
  readonly code: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: string
  readonly stderr: string
}

const electronDir = path.resolve(import.meta.dir, '..')
const openDesignRoot = path.resolve(
  process.env.PROMA_OPEN_DESIGN_ROOT?.trim()
    || path.join(electronDir, '../../..', 'open-design'),
)
const shimPath = path.join(openDesignRoot, 'apps/daemon/dist/host-agent/shim.js')
const nodePath = resolveNode24Path(process.env.PROMA_OPEN_DESIGN_NODE24_PATH)

if (!existsSync(shimPath) || !statSync(shimPath).isFile()) {
  throw new Error(`OpenDesign Host Agent shim is not built: ${shimPath}`)
}

const tempRoot = await mkdtemp(path.join(tmpdir(), 'proma-open-design-host-interop-'))
const projectsRoot = path.join(tempRoot, 'projects')
const projectRoot = path.join(projectsRoot, 'project')
const grantsRoot = path.join(tempRoot, 'grants')
const isolatedHome = path.join(tempRoot, 'home')
await Promise.all([
  mkdir(projectRoot, { recursive: true, mode: 0o700 }),
  mkdir(isolatedHome, { recursive: true, mode: 0o700 }),
])

const canonicalProjectsRoot = realpathSync(projectsRoot)
const canonicalProjectRoot = realpathSync(projectRoot)
const grantService = new ModuleGrantService({ rootDir: grantsRoot })
const executor = new InteropExecutor()
const broker = new HostAgentBrokerServer({
  authenticator: grantService,
  executor,
  heartbeatIntervalMs: 1_000,
  maxHeartbeatsPerConnection: 4,
})

let child: ChildProcessWithoutNullStreams | undefined
let grantId: string | undefined
try {
  const address = await broker.start()
  const grant = await grantService.issue({
    moduleId: 'open-design',
    lifecycleId: 'open-design-interop-smoke',
    allowedMethods: HOST_AGENT_BROKER_METHODS,
    workspaceRoots: [canonicalProjectsRoot],
  })
  grantId = grant.grantId

  const tokenMetadata = lstatSync(grant.tokenFilePath)
  assert.equal(tokenMetadata.isFile(), true)
  assert.equal(tokenMetadata.isSymbolicLink(), false)
  if (process.platform !== 'win32') assert.equal(tokenMetadata.mode & 0o7777, 0o600)

  const run = await runShim({
    nodePath,
    shimPath,
    cwd: canonicalProjectRoot,
    home: isolatedHome,
    baseUrl: address.baseUrl,
    tokenFilePath: grant.tokenFilePath,
    onSpawn: value => { child = value },
  })
  child = undefined

  assert.equal(run.code, 0, run.stderr || `shim exited from signal ${String(run.signal)}`)
  assert.equal(run.signal, null)
  assert.equal(run.stderr, '')

  const events = parseEvents(run.stdout)
  assert.deepEqual(events.map(event => event.sequence), events.map((_, index) => index + 1))
  assert.deepEqual(events.map(event => event.type), [
    'session.created',
    'turn.started',
    'message.delta',
    'turn.completed',
  ])
  const message = events.find(event => event.type === 'message.delta')
  assert(message?.type === 'message.delta')
  assert.equal(message.data.delta, MARKER)

  assert.equal(executor.createInput?.session.workspaceRoot, canonicalProjectRoot)
  assert.equal(executor.createInput?.session.modelId, MODEL_ID)
  assert.equal(executor.execution?.startInput?.message, PROMPT)

  await grantService.revoke(grant.grantId)
  await broker.revokeGrant(grant.grantId)
  await assert.rejects(stat(grant.tokenFilePath), (error: unknown) => (
    error instanceof Error && 'code' in error && error.code === 'ENOENT'
  ))
  grantId = undefined

  console.log('[smoke:open-design-host-runtime-interop] ok')
} finally {
  if (child && child.exitCode === null) child.kill('SIGKILL')
  if (grantId) {
    await grantService.revoke(grantId).catch(() => undefined)
    await broker.revokeGrant(grantId).catch(() => undefined)
  }
  await broker.close().catch(() => undefined)
  await grantService.dispose().catch(() => undefined)
  await rm(tempRoot, { recursive: true, force: true })
}

function resolveNode24Path(configured: string | undefined): string {
  if (!configured?.trim()) {
    throw new Error('PROMA_OPEN_DESIGN_NODE24_PATH is required for the interop smoke')
  }
  const initial = path.resolve(configured.trim())
  const candidates = statSync(initial).isDirectory()
    ? [path.join(initial, 'node'), path.join(initial, 'bin', 'node')]
    : [initial]
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) continue
      const canonical = realpathSync(candidate)
      const version = execFileSync(canonical, ['--version'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()
      if (/^v24\./.test(version)) return canonical
    } catch {
      // Continue to the next fixed candidate.
    }
  }
  throw new Error('PROMA_OPEN_DESIGN_NODE24_PATH does not resolve to Node.js 24')
}

async function runShim(input: {
  readonly nodePath: string
  readonly shimPath: string
  readonly cwd: string
  readonly home: string
  readonly baseUrl: string
  readonly tokenFilePath: string
  readonly onSpawn: (child: ChildProcessWithoutNullStreams) => void
}): Promise<ShimResult> {
  const child = spawn(input.nodePath, [
    input.shimPath,
    '--runtime',
    'codex-app-server',
    '--model',
    MODEL_ID,
  ], {
    cwd: input.cwd,
    env: {
      HOME: input.home,
      PATH: process.env.PATH,
      PROMA_HOST_AGENT_BASE_URL: input.baseUrl,
      PROMA_HOST_AGENT_TOKEN_FILE: input.tokenFilePath,
    },
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  input.onSpawn(child)

  let stdout = ''
  let stderr = ''
  let outputBytes = 0
  let outputFailure: Error | undefined
  const capture = (target: 'stdout' | 'stderr', chunk: Buffer): void => {
    outputBytes += chunk.byteLength
    if (outputBytes > OUTPUT_LIMIT_BYTES) {
      outputFailure ??= new Error('OpenDesign Host Agent interop output exceeded its byte limit')
      child.kill('SIGKILL')
      return
    }
    if (target === 'stdout') stdout += chunk.toString('utf8')
    else stderr += chunk.toString('utf8')
  }
  child.stdout.on('data', chunk => capture('stdout', chunk as Buffer))
  child.stderr.on('data', chunk => capture('stderr', chunk as Buffer))

  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, signal) => resolve({ code, signal }))
    },
  )
  child.stdin.end(PROMPT)

  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    const result = await Promise.race([
      exitPromise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          child.kill('SIGKILL')
          reject(new Error('OpenDesign Host Agent interop smoke timed out'))
        }, TIMEOUT_MS)
      }),
    ])
    if (outputFailure) throw outputFailure
    return { ...result, stdout, stderr }
  } finally {
    if (timeout) clearTimeout(timeout)
    if (child.exitCode === null) child.kill('SIGKILL')
    await exitPromise.catch(() => undefined)
  }
}

function parseEvents(stdout: string): HostAgentEvent[] {
  const lines = stdout.trim().split('\n').filter(Boolean)
  assert(lines.length > 0, 'OpenDesign Host Agent shim emitted no events')
  return lines.map((line) => {
    const value: unknown = JSON.parse(line)
    assert.equal(isHostAgentEvent(value), true)
    return value as HostAgentEvent
  })
}
