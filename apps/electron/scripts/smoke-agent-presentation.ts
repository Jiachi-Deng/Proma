#!/usr/bin/env bun

import { createHash } from 'node:crypto'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const electronDir = resolve(import.meta.dir, '..')
const electronBinary = String(createRequire(import.meta.url)('electron'))
const loopbackHosts = ['127.0.0.1', '::1'] as const
const vitePort = await findFreePort(5173)
const keepArtifacts = process.env.PROMA_SMOKE_KEEP_ARTIFACTS === '1'
const outputTails = new Map<ChildProcessWithoutNullStreams, string>()
let viteProcess: ChildProcessWithoutNullStreams | undefined

try {
  viteProcess = startProcess('bun', ['run', 'dev:vite'], {
    ...process.env,
    PROMA_VITE_PORT: String(vitePort),
  })
  await waitForHttp(`http://localhost:${vitePort}`, viteProcess)

  await runScenario(true)
  await runScenario(false)
  console.log('[smoke:agent-presentation] ok')
} catch (error) {
  console.error(
    `[smoke:agent-presentation] failed: ${error instanceof Error ? error.message : String(error)}`,
  )
  printTail('vite', viteProcess)
  process.exitCode = 1
} finally {
  await stopProcess(viteProcess)
}

async function runScenario(enabled: boolean): Promise<void> {
  const label = enabled ? 'enabled' : 'disabled'
  const root = mkdtempSync(join(tmpdir(), `proma-presentation-smoke-${label}-`))
  const configDir = join(root, 'config')
  const sessionsDir = join(configDir, 'agent-sessions')
  const userDataDir = join(root, 'user-data')
  const sessionId = `presentation-smoke-${label}`
  const sourcePath = join(sessionsDir, `${sessionId}.jsonl`)
  const sidecarPath = join(
    configDir,
    'agent-presentations',
    sessionId,
    'presentation.jsonl',
  )
  const cdpPort = await findFreePort(enabled ? 9441 : 9442)
  let electronProcess: ChildProcessWithoutNullStreams | undefined

  mkdirSync(sessionsDir, { recursive: true, mode: 0o700 })
  chmodSync(configDir, 0o700)
  chmodSync(sessionsDir, 0o700)
  const timestamp = 1_700_000_000_000
  writeFileSync(join(configDir, 'agent-sessions.json'), JSON.stringify({
    version: 1,
    sessions: [{
      id: sessionId,
      title: `Presentation smoke ${label}`,
      createdAt: timestamp,
      updatedAt: timestamp,
    }],
  }), { mode: 0o600 })
  const sourceBytes = Buffer.from(`${JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'text', text: `Presentation ${label}` }] },
    parent_tool_use_id: null,
    session_id: `provider-${label}`,
    uuid: `message-${label}`,
    _createdAt: timestamp,
  })}\n`)
  writeFileSync(sourcePath, sourceBytes, { mode: 0o600 })
  const sourceHash = sha256(sourceBytes)

  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: root,
      PROMA_DEV: '1',
      PROMA_RENDERER_DEV_URL: `http://localhost:${vitePort}`,
      PROMA_DEV_USER_DATA: userDataDir,
      PROMA_CONFIG_DIR: configDir,
      PROMA_AGENT_RUNTIME_ROUTER: '1',
      ...(enabled ? { PROMA_AGENT_PRESENTATION_V2: '1' } : {}),
    }
    electronProcess = startProcess(electronBinary, [
      ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
      `--remote-debugging-port=${cdpPort}`,
      '.',
    ], env)

    const target = await waitForRendererTarget(cdpPort, electronProcess)
    const client = await CdpClient.connect(target.webSocketDebuggerUrl)
    try {
      await waitForPreload(client)
      const result = await client.evaluate(
        `window.electronAPI.getAgentSessionSDKMessages(${JSON.stringify(sessionId)})`,
      )
      if (!Array.isArray(result) || result.length !== 1) {
        throw new Error(`${label} scenario returned an invalid SDKMessage history`)
      }
      const presentation = await client.evaluate(
        `window.electronAPI.getAgentSessionPresentationItems(${JSON.stringify(sessionId)})`,
      )
      if (enabled) {
        if (!Array.isArray(presentation)
          || presentation.length !== 1
          || (presentation[0] as { kind?: unknown }).kind !== 'message') {
          throw new Error('enabled scenario returned invalid Presentation items')
        }
      } else if (presentation !== null) {
        throw new Error('disabled scenario exposed Presentation items')
      }
    } finally {
      client.close()
    }

    if (enabled) {
      await waitForFile(sidecarPath, electronProcess)
      assertSidecar(sidecarPath, sessionId, `Presentation ${label}`)
    } else {
      await delay(500)
      if (existsSync(sidecarPath)) {
        throw new Error('disabled scenario unexpectedly created a Presentation sidecar')
      }
    }

    if (sha256(readFileSync(sourcePath)) !== sourceHash) {
      throw new Error(`${label} scenario changed the Claude fact source`)
    }
    console.log(`[smoke:agent-presentation] ${label} ok`)
  } catch (error) {
    printTail(`electron-${label}`, electronProcess)
    throw error
  } finally {
    await stopProcess(electronProcess)
    if (keepArtifacts || process.exitCode === 1) {
      console.error(`[smoke:agent-presentation] keeping ${label} artifacts at ${root}`)
    } else {
      rmSync(root, { recursive: true, force: true })
    }
  }
}

function assertSidecar(filePath: string, sessionId: string, expectedText: string): void {
  const lines = readFileSync(filePath, 'utf8').split('\n').filter(Boolean)
  if (lines.length !== 2) throw new Error('Presentation sidecar has an unexpected line count')
  const header = JSON.parse(lines[0]!) as Record<string, unknown>
  const item = JSON.parse(lines[1]!) as Record<string, unknown>
  const source = item.source as Record<string, unknown> | undefined
  if (header.schemaVersion !== 1
    || header.sourceKind !== 'claude-sdk-message'
    || header.sourceRecordCount !== 1
    || header.projectionVersion !== 1
    || item.kind !== 'message'
    || item.text !== expectedText
    || source?.sessionId !== sessionId
    || source.runtime !== 'claude-sdk') {
    throw new Error('Presentation sidecar content is invalid')
  }

  if (process.platform !== 'win32') {
    const rootMode = statSync(resolve(filePath, '../..')).mode & 0o777
    const sessionMode = statSync(resolve(filePath, '..')).mode & 0o777
    const fileMode = statSync(filePath).mode & 0o777
    if (rootMode !== 0o700 || sessionMode !== 0o700 || fileMode !== 0o600) {
      throw new Error('Presentation sidecar permissions are not private')
    }
  }
}

interface CdpTarget {
  readonly type: string
  readonly url: string
  readonly webSocketDebuggerUrl: string
}

class CdpClient {
  private nextId = 1
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', event => {
      const payload = JSON.parse(String(event.data)) as {
        id?: number
        result?: unknown
        error?: { message?: string }
      }
      if (payload.id === undefined) return
      const pending = this.pending.get(payload.id)
      if (!pending) return
      this.pending.delete(payload.id)
      if (payload.error) pending.reject(new Error(payload.error.message ?? 'CDP command failed'))
      else pending.resolve(payload.result)
    })
    socket.addEventListener('close', () => {
      for (const pending of this.pending.values()) {
        pending.reject(new Error('CDP socket closed'))
      }
      this.pending.clear()
    })
  }

  static async connect(url: string): Promise<CdpClient> {
    const socket = new WebSocket(url)
    await new Promise<void>((resolvePromise, reject) => {
      const timeout = setTimeout(() => reject(new Error('CDP socket connection timed out')), 10_000)
      socket.addEventListener('open', () => {
        clearTimeout(timeout)
        resolvePromise()
      }, { once: true })
      socket.addEventListener('error', () => {
        clearTimeout(timeout)
        reject(new Error('CDP socket connection failed'))
      }, { once: true })
    })
    const client = new CdpClient(socket)
    await client.send('Runtime.enable')
    return client
  }

  async evaluate(expression: string): Promise<unknown> {
    const response = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    }) as {
      result?: { value?: unknown }
      exceptionDetails?: { text?: string }
    }
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.text ?? 'Renderer evaluation failed')
    }
    return response.result?.value
  }

  close(): void {
    this.socket.close()
  }

  private send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolvePromise, reject) => {
      this.pending.set(id, { resolve: resolvePromise, reject })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }
}

async function waitForPreload(client: CdpClient): Promise<void> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (await client.evaluate(
      `typeof window.electronAPI?.getAgentSessionSDKMessages === 'function'`,
    ) === true) return
    await delay(100)
  }
  throw new Error('Electron preload API did not become ready')
}

async function waitForRendererTarget(
  port: number,
  process: ChildProcessWithoutNullStreams,
): Promise<CdpTarget> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    assertRunning(process, 'Electron')
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`)
      if (response.ok) {
        const targets = await response.json() as CdpTarget[]
        const target = targets.find(item => (
          item.type === 'page'
          && item.url.startsWith(`http://localhost:${vitePort}`)
          && typeof item.webSocketDebuggerUrl === 'string'
        ))
        if (target) return target
      }
    } catch {
      // CDP is still starting.
    }
    await delay(100)
  }
  throw new Error('Electron renderer CDP target did not become ready')
}

async function waitForHttp(
  url: string,
  process: ChildProcessWithoutNullStreams,
): Promise<void> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    assertRunning(process, 'Vite')
    try {
      const response = await fetch(url)
      if (response.ok) return
    } catch {
      // Vite is still starting.
    }
    await delay(100)
  }
  throw new Error('Vite renderer did not become ready')
}

async function waitForFile(
  filePath: string,
  process: ChildProcessWithoutNullStreams,
): Promise<void> {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    assertRunning(process, 'Electron')
    if (existsSync(filePath)) return
    await delay(50)
  }
  throw new Error('Presentation sidecar was not created')
}

async function findFreePort(start: number): Promise<number> {
  for (let port = start; port < start + 100; port += 1) {
    if (await canListen(port)) return port
  }
  throw new Error(`No free port near ${start}`)
}

async function canListen(port: number): Promise<boolean> {
  for (const host of loopbackHosts) {
    if (!await canListenOnHost(port, host)) return false
  }
  return true
}

function canListenOnHost(port: number, host: typeof loopbackHosts[number]): Promise<boolean> {
  return new Promise(resolvePromise => {
    const server = net.createServer()
    server.once('error', (error: NodeJS.ErrnoException) => {
      const optionalIpv6Failure = host === '::1'
        && (error.code === 'EADDRNOTAVAIL' || error.code === 'EAFNOSUPPORT')
      resolvePromise(optionalIpv6Failure)
    })
    server.listen(port, host, () => {
      server.close(() => resolvePromise(true))
    })
  })
}

function startProcess(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): ChildProcessWithoutNullStreams {
  const child = spawn(command, args, {
    cwd: electronDir,
    env,
    detached: process.platform !== 'win32',
    stdio: 'pipe',
  })
  child.stdout.on('data', chunk => appendTail(child, String(chunk)))
  child.stderr.on('data', chunk => appendTail(child, String(chunk)))
  return child
}

function appendTail(process: ChildProcessWithoutNullStreams, text: string): void {
  outputTails.set(process, `${outputTails.get(process) ?? ''}${text}`.slice(-12_000))
}

function printTail(label: string, process: ChildProcessWithoutNullStreams | undefined): void {
  if (!process) return
  const tail = outputTails.get(process)?.trim()
  if (tail) console.error(`[smoke:agent-presentation] ${label} tail:\n${tail}`)
}

async function stopProcess(child: ChildProcessWithoutNullStreams | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.pid === undefined) return
  signalProcess(child.pid, 'SIGTERM')
  if (await waitForExit(child, 5_000)) return
  signalProcess(child.pid, 'SIGKILL')
  await waitForExit(child, 2_000)
}

function signalProcess(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(process.platform === 'win32' ? pid : -pid, signal)
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
  }
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null) return Promise.resolve(true)
  return new Promise(resolvePromise => {
    const timeout = setTimeout(() => resolvePromise(false), timeoutMs)
    child.once('exit', () => {
      clearTimeout(timeout)
      resolvePromise(true)
    })
  })
}

function assertRunning(process: ChildProcessWithoutNullStreams, label: string): void {
  if (process.exitCode !== null) throw new Error(`${label} exited with code ${process.exitCode}`)
}

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function delay(milliseconds: number): Promise<void> {
  return new Promise(resolvePromise => setTimeout(resolvePromise, milliseconds))
}
