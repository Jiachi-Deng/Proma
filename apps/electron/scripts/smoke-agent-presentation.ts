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
import type { SDKMessage } from '@proma/shared'

const electronDir = resolve(import.meta.dir, '..')
const electronBinary = String(createRequire(import.meta.url)('electron'))
const loopbackHosts = ['127.0.0.1', '::1'] as const
const vitePort = await findFreePort(5173)
const keepArtifacts = process.env.PROMA_SMOKE_KEEP_ARTIFACTS === '1'
const outputTails = new Map<ChildProcessWithoutNullStreams, string>()
const SMOKE_USER_TEXT = 'Presentation renderer smoke user'
const SMOKE_ASSISTANT_TEXT = 'Presentation renderer smoke assistant'
const SMOKE_DURATION_TEXT = '1.3s'
const UI_TIMEOUT_MS = 20_000
let viteProcess: ChildProcessWithoutNullStreams | undefined

try {
  viteProcess = startProcess('bun', ['run', 'dev:vite'], {
    ...process.env,
    PROMA_VITE_PORT: String(vitePort),
  })
  await waitForHttp(`http://localhost:${vitePort}`, viteProcess)

  const scenarioFailures: string[] = []
  for (const enabled of [true, false]) {
    try {
      await runScenario(enabled)
    } catch (error) {
      scenarioFailures.push(error instanceof Error ? error.message : String(error))
    }
  }
  if (scenarioFailures.length > 0) {
    throw new Error(scenarioFailures.join(' | '))
  }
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
  // Keep the fixture recent so the production auto-archive job does not move
  // the target session while the real renderer is restoring its persisted tab.
  const timestamp = Date.now() - 1_000
  const providerSessionId = `presentation-smoke-provider-${label}`
  const sdkMessages = createSDKMessages(providerSessionId, timestamp)
  writeFileSync(join(configDir, 'agent-sessions.json'), JSON.stringify({
    version: 1,
    sessions: [{
      id: sessionId,
      title: `Presentation smoke ${label}`,
      runtimeBinding: {
        schemaVersion: 1,
        kind: 'claude-sdk',
        profileId: 'default',
        providerSessionId,
        adapterVersion: '1',
        capabilitySetVersion: '1',
        boundAt: timestamp,
      },
      createdAt: timestamp,
      updatedAt: timestamp,
    }],
  }), { mode: 0o600 })
  writeFileSync(join(configDir, 'settings.json'), JSON.stringify({
    themeMode: 'dark',
    interfaceVariant: 'modern',
    // Stage behind onboarding so CDP can install error capture before the
    // first real AgentView mount. The isolated setting is flipped immediately
    // before reload; no onboarding interaction is automated.
    onboardingCompleted: false,
    environmentCheckSkipped: true,
    notificationsEnabled: false,
    tutorialBannerDismissed: true,
    tabState: {
      tabs: [{
        id: sessionId,
        type: 'agent',
        sessionId,
        title: `Presentation smoke ${label}`,
      }],
      activeTabId: sessionId,
    },
  }), { mode: 0o600 })
  const sourceBytes = Buffer.from(
    `${sdkMessages.map(message => JSON.stringify(message)).join('\n')}\n`,
  )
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
      // TabStatePersistenceInitializer is mounted outside App, including while
      // onboarding is visible. Let it restore the seeded Agent tab before the
      // controlled reload so beforeunload persists the same target.
      await delay(500)
      const preparedSettings = await client.evaluate(`window.electronAPI.updateSettings({
        onboardingCompleted: true,
        environmentCheckSkipped: true,
      })`)
      if (!preparedSettings
        || typeof preparedSettings !== 'object'
        || (preparedSettings as { onboardingCompleted?: unknown }).onboardingCompleted !== true) {
        throw new Error(`${label} scenario could not prepare isolated Agent navigation`)
      }
      await client.reloadWithErrorCapture()
      await waitForPreload(client)
      if (enabled) {
        // AgentView owns the first Presentation read. Waiting for its durable
        // sidecar prevents the explicit preload gate from racing that request.
        await waitForFile(sidecarPath, electronProcess)
        await delay(100)
      }
      const result = await client.evaluate(
        `window.electronAPI.getAgentSessionSDKMessages(${JSON.stringify(sessionId)})`,
      )
      if (!hasSdkTextRound(result, SMOKE_USER_TEXT, SMOKE_ASSISTANT_TEXT)) {
        throw new Error(`${label} scenario returned an invalid SDKMessage history`)
      }
      const presentation = await client.evaluate(
        `window.electronAPI.getAgentSessionPresentationItems(${JSON.stringify(sessionId)})`,
      )
      if (enabled) {
        if (!Array.isArray(presentation)
          || !hasPresentationTextRound(
            presentation,
            SMOKE_USER_TEXT,
            SMOKE_ASSISTANT_TEXT,
          )
          || !hasPresentationCompletedRound(presentation)) {
          throw new Error('enabled scenario returned invalid Presentation items')
        }
      } else if (presentation !== null) {
        throw new Error('disabled scenario exposed Presentation items')
      }
      if (enabled) {
        assertSidecar(sidecarPath, sessionId)
      } else {
        await delay(500)
        if (existsSync(sidecarPath)) {
          throw new Error('disabled scenario unexpectedly created a Presentation sidecar')
        }
      }
      if (sha256(readFileSync(sourcePath)) !== sourceHash) {
        throw new Error(`${label} scenario changed the Claude fact source`)
      }
      await delay(250)
      await assertNoRendererErrors(client, label)
      await waitForAgentHistoryUi(client, enabled, electronProcess)
      await delay(250)
      await assertAgentHistoryUiMode(client, enabled)
      await assertNoRendererErrors(client, label)
    } finally {
      client.close()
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

function createSDKMessages(
  providerSessionId: string,
  timestamp: number,
): SDKMessage[] {
  return [
    {
      type: 'user',
      message: { content: [{ type: 'text', text: SMOKE_USER_TEXT }] },
      parent_tool_use_id: null,
      session_id: providerSessionId,
      uuid: 'presentation-smoke-user-message',
      _createdAt: timestamp + 1,
    },
    {
      type: 'assistant',
      message: {
        content: [{ type: 'text', text: SMOKE_ASSISTANT_TEXT }],
      },
      parent_tool_use_id: null,
      session_id: providerSessionId,
      uuid: 'presentation-smoke-assistant-message',
      _createdAt: timestamp + 2,
    },
    {
      type: 'result',
      subtype: 'success',
      session_id: providerSessionId,
      usage: {
        input_tokens: 10,
        output_tokens: 4,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: 1,
      },
      _durationMs: 1_250,
      total_cost_usd: 0.0125,
      modelUsage: {
        'claude-sonnet-4-5': {
          contextWindow: 200_000,
        },
      },
      _createdAt: timestamp + 3,
    },
  ]
}

function hasSdkTextRound(value: unknown, userText: string, assistantText: string): boolean {
  if (!Array.isArray(value)) return false
  const messages = value as SDKMessage[]
  return messages.some(message => message.type === 'user'
      && JSON.stringify(message).includes(userText))
    && messages.some(message => message.type === 'assistant'
      && JSON.stringify(message).includes(assistantText))
}

function hasPresentationTextRound(
  value: unknown[],
  userText: string,
  assistantText: string,
): boolean {
  return value.some(item => {
    const record = item as { kind?: unknown; role?: unknown; text?: unknown }
    return record.kind === 'message' && record.role === 'user' && record.text === userText
  }) && value.some(item => {
    const record = item as { kind?: unknown; role?: unknown; text?: unknown }
    return record.kind === 'message'
      && record.role === 'assistant'
      && record.text === assistantText
  })
}

function hasPresentationCompletedRound(value: unknown[]): boolean {
  const kinds = value.map(item => (item as { kind?: unknown }).kind)
  return kinds.filter(kind => kind === 'message').length === 2
    && kinds.filter(kind => kind === 'usage').length === 1
    && kinds.filter(kind => kind === 'status').length === 1
    && value.some(item => {
      const record = item as { kind?: unknown; state?: unknown }
      return record.kind === 'status' && record.state === 'completed'
    })
}

function assertSidecar(filePath: string, sessionId: string): void {
  const lines = readFileSync(filePath, 'utf8').split('\n').filter(Boolean)
  if (lines.length !== 5) throw new Error('Presentation sidecar has an unexpected line count')
  const header = JSON.parse(lines[0]!) as Record<string, unknown>
  const items = lines.slice(1).map(line => JSON.parse(line) as Record<string, unknown>)
  const sources = items.map(item => item.source as Record<string, unknown> | undefined)
  if (header.schemaVersion !== 1
    || header.sourceKind !== 'claude-sdk-message'
    || header.sourceRecordCount !== 3
    || header.projectionVersion !== 1
    || !hasPresentationTextRound(items, SMOKE_USER_TEXT, SMOKE_ASSISTANT_TEXT)
    || !hasPresentationCompletedRound(items)
    || sources.some(source => source?.sessionId !== sessionId)
    || sources.some(source => source?.runtime !== 'claude-sdk')) {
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
  private readonly uncaughtRendererErrors: string[] = []
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >()

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', event => {
      const payload = JSON.parse(String(event.data)) as {
        id?: number
        method?: string
        params?: {
          exceptionDetails?: {
            text?: string
            exception?: { description?: string; value?: unknown }
          }
        }
        result?: unknown
        error?: { message?: string }
      }
      if (payload.method === 'Runtime.exceptionThrown') {
        const details = payload.params?.exceptionDetails
        const description = details?.exception?.description
          ?? details?.exception?.value
          ?? details?.text
          ?? 'Uncaught renderer exception'
        this.uncaughtRendererErrors.push(
          redactDiagnosticText(String(description)).slice(0, 1_000),
        )
        return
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

  async reloadWithErrorCapture(): Promise<void> {
    this.uncaughtRendererErrors.length = 0
    await this.send('Page.enable')
    await this.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `(() => {
        const errors = [];
        Object.defineProperty(window, '__promaPresentationSmokeErrors', {
          value: errors,
          configurable: false,
          enumerable: false,
          writable: false,
        });
        const summarize = (value) => {
          if (typeof value === 'string') return value.slice(0, 1000);
          if (value && typeof value.message === 'string') return value.message.slice(0, 1000);
          try { return String(value).slice(0, 1000); } catch { return 'unknown renderer error'; }
        };
        window.addEventListener('error', (event) => {
          errors.push(summarize(event.error || event.message));
        });
        window.addEventListener('unhandledrejection', (event) => {
          errors.push(summarize(event.reason));
        });
      })();`,
    })
    await this.send('Page.reload', { ignoreCache: true })
  }

  getUncaughtRendererErrors(): readonly string[] {
    return [...this.uncaughtRendererErrors]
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

interface AgentHistoryUiSnapshot {
  readonly userVisible: boolean
  readonly assistantVisible: boolean
  readonly durationVisible: boolean
  readonly presentationGroupIds: string[]
  readonly presentationKinds: string[]
  readonly presentationGroupTexts: string[]
}

async function readAgentHistoryUiSnapshot(client: CdpClient): Promise<AgentHistoryUiSnapshot> {
  const value = await client.evaluate(`(() => {
    const bodyText = document.body?.innerText || '';
    const groups = Array.from(document.querySelectorAll('[data-presentation-group-id]'));
    const kinds = Array.from(document.querySelectorAll('[data-presentation-kind]'));
    return {
      userVisible: bodyText.includes(${JSON.stringify(SMOKE_USER_TEXT)}),
      assistantVisible: bodyText.includes(${JSON.stringify(SMOKE_ASSISTANT_TEXT)}),
      durationVisible: bodyText.includes(${JSON.stringify(SMOKE_DURATION_TEXT)}),
      presentationGroupIds: groups
        .map((node) => node.getAttribute('data-presentation-group-id') || '')
        .filter(Boolean)
        .slice(0, 20),
      presentationKinds: kinds
        .map((node) => node.getAttribute('data-presentation-kind') || '')
        .filter(Boolean)
        .slice(0, 20),
      presentationGroupTexts: groups
        .map((node) => (node.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 500))
        .slice(0, 20),
    };
  })()`)
  if (!value || typeof value !== 'object') {
    throw new Error('Renderer returned an invalid Agent history snapshot')
  }
  return value as AgentHistoryUiSnapshot
}

function matchesAgentHistoryUiMode(
  snapshot: AgentHistoryUiSnapshot,
  enabled: boolean,
): boolean {
  if (!snapshot.userVisible || !snapshot.assistantVisible || !snapshot.durationVisible) return false
  if (!enabled) {
    return snapshot.presentationGroupIds.length === 0
      && snapshot.presentationKinds.length === 0
  }
  return snapshot.presentationGroupIds.length >= 2
    && snapshot.presentationKinds.includes('message')
    && snapshot.presentationGroupTexts.some(text => text.includes(SMOKE_USER_TEXT))
    && snapshot.presentationGroupTexts.some(text => text.includes(SMOKE_ASSISTANT_TEXT))
}

async function waitForAgentHistoryUi(
  client: CdpClient,
  enabled: boolean,
  process: ChildProcessWithoutNullStreams,
): Promise<void> {
  const deadline = Date.now() + UI_TIMEOUT_MS
  let latest: AgentHistoryUiSnapshot | null = null
  while (Date.now() < deadline) {
    assertRunning(process, 'Electron')
    try {
      latest = await readAgentHistoryUiSnapshot(client)
      if (matchesAgentHistoryUiMode(latest, enabled)) return
    } catch {
      // The reloaded document or React tree is still starting.
    }
    await delay(100)
  }

  const diagnostics = await readRendererDiagnostics(client)
  throw new Error(
    `${enabled ? 'enabled' : 'disabled'} Agent UI did not reach the expected renderer mode`
    + `; snapshot=${JSON.stringify(latest)}; dom=${JSON.stringify(diagnostics)}`,
  )
}

async function assertAgentHistoryUiMode(
  client: CdpClient,
  enabled: boolean,
): Promise<void> {
  const snapshot = await readAgentHistoryUiSnapshot(client)
  if (!matchesAgentHistoryUiMode(snapshot, enabled)) {
    throw new Error(
      `${enabled ? 'enabled' : 'disabled'} Agent UI changed renderer mode after settling`
      + `; snapshot=${JSON.stringify(snapshot)}`,
    )
  }
}

async function assertNoRendererErrors(client: CdpClient, label: string): Promise<void> {
  const pageErrors = await client.evaluate(`(() => {
    const value = window.__promaPresentationSmokeErrors;
    return Array.isArray(value) ? value.slice(0, 10) : [];
  })()`)
  const errors = [
    ...client.getUncaughtRendererErrors(),
    ...(Array.isArray(pageErrors) ? pageErrors.map(error => String(error)) : []),
  ]
    .map(error => redactDiagnosticText(error).slice(0, 1_000))
    .filter(Boolean)
  if (errors.length > 0) {
    throw new Error(`${label} scenario had uncaught renderer errors: ${JSON.stringify(errors)}`)
  }
}

async function readRendererDiagnostics(client: CdpClient): Promise<unknown> {
  try {
    return await client.evaluate(`(() => ({
      readyState: document.readyState,
      title: document.title.slice(0, 200),
      bodyText: (document.body?.innerText || '')
        .replace(/\\s+/g, ' ')
        .trim()
        .slice(0, 2500),
      presentationGroupCount: document.querySelectorAll('[data-presentation-group-id]').length,
      presentationKindCount: document.querySelectorAll('[data-presentation-kind]').length,
    }))()`)
  } catch (error) {
    return { diagnosticError: error instanceof Error ? error.message.slice(0, 500) : String(error) }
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
  if (tail) {
    console.error(
      `[smoke:agent-presentation] ${label} tail:\n${redactDiagnosticText(tail).slice(-6_000)}`,
    )
  }
}

function redactDiagnosticText(value: string): string {
  return value.replace(
    /(authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|cookie)(\s*[=:]\s*|\s+)[^\s,;]+/giu,
    '$1$2[REDACTED]',
  )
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
