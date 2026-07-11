#!/usr/bin/env bun
/**
 * Smoke-test the Host Apps workspace switcher in a real Electron renderer.
 *
 * This intentionally does not click any external workspace "start" button. It
 * only verifies that the sidebar route renders and that the preload IPC bridge
 * can list and select Proma/OpenDesign/OpenScience.
 *
 * Pass --start-open-design or --start-openscience to also verify a real
 * start/health/stop cycle through the renderer UI.
 *
 * Pass --keep-open for manual inspection after the automated checks finish.
 * Combine it with --leave-running to keep started workspaces running.
 */
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, delimiter, isAbsolute, resolve } from 'node:path'
import net from 'node:net'
import { waitForWorkspaceIframeFill } from './host-app-workspace-fill-smoke'

const electronDir = resolve(import.meta.dir, '..')
const require = createRequire(import.meta.url)
const electronBinary = String(require('electron'))
const keepOpen = process.argv.includes('--keep-open')
const leaveRunning = process.argv.includes('--leave-running')
const startOpenDesign = process.argv.includes('--start-open-design')
const startOpenScience = process.argv.includes('--start-openscience')
const runHostAgent = process.env.PROMA_SMOKE_HOST_AGENT_RUN === '1'
const assertWorkspaceFill = process.argv.includes('--assert-workspace-fill') || process.env.PROMA_SMOKE_ASSERT_WORKSPACE_FILL === '1'
const keepArtifacts = process.env.PROMA_SMOKE_KEEP_ARTIFACTS === '1'
const openDesignProfile = process.env.PROMA_OPEN_DESIGN_PROFILE?.trim() || 'source-dev'
const loopbackHosts = ['127.0.0.1', '::1'] as const
const vitePort = await findFreePort(5173)
const pageFrameIsolationRetryLimit = 5
const pageFrameIsolationRetryDelayMs = 150
const IFRAME_ISOLATION_EXPRESSION = `(() => ({
  href: location.href,
  hasElectronAPI: Boolean(window.electronAPI),
  electronAPIType: typeof window.electronAPI,
  hasRequire: typeof require !== 'undefined',
  hasProcessGlobal: typeof process !== 'undefined',
  hasElectronProcess: typeof process !== 'undefined' && Boolean(process.versions?.electron),
  hasIpcRenderer: Boolean(window.ipcRenderer),
}))()`
const cdpPort = await findFreePort(9333)
const smokeHome = mkdtempSync(resolve(tmpdir(), 'proma-host-apps-smoke-'))
const smokeUserData = resolve(smokeHome, 'user-data')
const hostStateDir = resolve(smokeHome, 'host-state')
const outputTails = new Map<ChildProcessWithoutNullStreams, string>()

interface Node24Resolution {
  label: string
  nodePath?: string
}

let viteProcess: ChildProcessWithoutNullStreams | undefined
let electronProcess: ChildProcessWithoutNullStreams | undefined
let lastHostAppRuntimeSummary = ''
let currentStep = 'init'
const lastHostAppRuntimeSnapshots = new Map<string, HostAppRuntimeSnapshot>()

try {
  const electronEnv = createElectronEnv()
  printStartupBanner(electronEnv)
  setStep('assert-vite-port-free')
  await assertPortFree(vitePort, 'Vite renderer')

  setStep('start-vite')
  console.log(`[smoke:host-apps] starting Vite on ${vitePort}`)
  viteProcess = startProcess('bun', ['run', 'dev:vite'], {
    ...process.env,
    PROMA_VITE_PORT: String(vitePort),
  })
  setStep('wait-vite')
  await waitForHttp(`http://localhost:${vitePort}`, () => isExited(viteProcess), 'Vite renderer')

  setStep('start-electron')
  console.log(`[smoke:host-apps] starting Electron with CDP on ${cdpPort}`)
  const electronArgs = [
    ...(process.platform === 'darwin' && !runHostAgent ? ['--use-mock-keychain'] : []),
    `--remote-debugging-port=${cdpPort}`,
    '.',
  ]
  electronProcess = startProcess(electronBinary, electronArgs, electronEnv)

  setStep('wait-cdp-target')
  const target = await waitForPromaTarget(cdpPort, () => isExited(electronProcess))
  setStep('run-cdp-smoke')
  const result = await runCdpSmoke(target.webSocketDebuggerUrl, { startOpenDesign, startOpenScience, leaveRunning, assertWorkspaceFill })

  console.log(`[smoke:host-apps] ${result.list}`)
  if (result.runtimeSummary) console.log(`[smoke:host-apps] runtime ${result.runtimeSummary}`)
  console.log('[smoke:host-apps] ok')
  if (keepOpen && electronProcess && !isExited(electronProcess)) {
    setStep('keep-open-wait')
    printManualInspectionInfo()
    await waitUntilExit(electronProcess)
  }
} catch (error) {
  console.error(`[smoke:host-apps] failed: ${error instanceof Error ? error.message : String(error)}`)
  printFailureDiagnostics()
  if (startOpenDesign) printHostAppLogTail('open-design')
  if (startOpenScience) printHostAppLogTail('openscience')
  printTail('vite', viteProcess)
  printTail('electron', electronProcess)
  process.exitCode = 1
} finally {
  await stopProcess(electronProcess)
  killProcessListeningOnPort(cdpPort)
  await stopProcess(viteProcess)
  if (keepArtifacts || process.exitCode === 1) {
    console.error(`[smoke:host-apps] keeping artifacts at ${smokeHome}`)
  } else {
    rmSync(smokeHome, { recursive: true, force: true })
  }
}

function setStep(step: string): void {
  currentStep = step
}

function printStartupBanner(env: NodeJS.ProcessEnv): void {
  const mode = keepOpen && leaveRunning ? 'preview:host-apps-start'
    : keepOpen ? 'preview:host-apps'
      : startOpenDesign || startOpenScience ? 'smoke:host-apps-start'
        : 'smoke:host-apps'

  console.log(`[smoke:host-apps] mode=${mode}`)
  console.log(`[smoke:host-apps] flags startOpenDesign=${startOpenDesign} startOpenScience=${startOpenScience} leaveRunning=${leaveRunning} keepOpen=${keepOpen} assertWorkspaceFill=${assertWorkspaceFill}`)
  console.log(`[smoke:host-apps] flags runHostAgent=${runHostAgent}`)
  if (startOpenDesign) console.log(`[smoke:host-apps] openDesignProfile=${openDesignProfile}`)
  console.log(`[smoke:host-apps] ports vite=${vitePort} cdp=${cdpPort}`)
  console.log(`[smoke:host-apps] paths smokeHome=${smokeHome}`)
  console.log(`[smoke:host-apps] paths smokeUserData=${smokeUserData}`)
  console.log(`[smoke:host-apps] paths hostStateDir=${hostStateDir}`)
  console.log(`[smoke:host-apps] env PROMA_DEV_USER_DATA=${env.PROMA_DEV_USER_DATA ?? ''}`)
  console.log(`[smoke:host-apps] env PROMA_HOST_STATE_DIR=${env.PROMA_HOST_STATE_DIR ?? ''}`)
  console.log(`[smoke:host-apps] artifacts keepArtifacts=${keepArtifacts} keepOnFailure=true`)
}

function printManualInspectionInfo(): void {
  console.log('[smoke:host-apps] keeping Electron open for manual inspection; close the window to stop Vite')
  if (leaveRunning) {
    console.log('[smoke:host-apps] leave-running enabled: started workspaces will not be stopped by the smoke flow before manual inspection')
    console.log('[smoke:host-apps] closing Electron triggers app shutdown cleanup for host app child processes')
  }
  console.log(`[smoke:host-apps] manual inspection artifacts=${smokeHome}`)
  console.log(`[smoke:host-apps] manual inspection hostStateDir=${hostStateDir}`)
  console.log(`[smoke:host-apps] manual inspection open-design log=${resolve(hostStateDir, 'logs', 'open-design', 'latest.log')}`)
  console.log(`[smoke:host-apps] manual inspection openscience log=${resolve(hostStateDir, 'logs', 'openscience', 'latest.log')}`)
}

function createElectronEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: runHostAgent ? process.env.HOME : smokeHome,
    PROMA_DEV: '1',
    PROMA_RENDERER_DEV_URL: `http://localhost:${vitePort}`,
    PROMA_DEV_USER_DATA: smokeUserData,
    PROMA_HOST_STATE_DIR: hostStateDir,
  }

  if (runHostAgent) validateRealHostAgentSmokeEnv(env)

  if (!startOpenDesign) return env

  const node24 = resolveOpenDesignNode24(env)
  if (node24 == null) {
    throw new Error(
      'OpenDesign real-start smoke requires Node.js 24.x. Set PROMA_OPEN_DESIGN_NODE24_PATH, set PROMA_OPEN_DESIGN_RUNTIME_PATH_PREFIXES, or place Node 24 under resources/runtimes/node24/{platform-arch}/bin/node.',
    )
  }

  if (node24.nodePath) env.PROMA_OPEN_DESIGN_NODE24_PATH = node24.nodePath
  console.log(`[smoke:host-apps] using Node 24 for OpenDesign: ${node24.label}`)
  return env
}

function validateRealHostAgentSmokeEnv(env: NodeJS.ProcessEnv): void {
  if (!startOpenDesign) {
    throw new Error('Real Host Agent smoke requires --start-open-design')
  }
  for (const key of [
    'PROMA_AGENT_RUNTIME_ROUTER',
    'PROMA_CODEX_RUNTIME',
    'PROMA_CODEX_WORKSPACE_WRITE',
    'PROMA_HOST_AGENT_BROKER',
  ] as const) {
    if (env[key] !== '1') throw new Error(`Real Host Agent smoke requires ${key}=1`)
  }
  const configDir = env.PROMA_CONFIG_DIR?.trim()
  if (!configDir || !isAbsolute(configDir) || resolve(configDir) === resolve('/')) {
    throw new Error('Real Host Agent smoke requires an isolated absolute PROMA_CONFIG_DIR')
  }
  try {
    if (!statSync(configDir).isDirectory()) throw new Error('not a directory')
  } catch {
    throw new Error('Real Host Agent smoke PROMA_CONFIG_DIR is unavailable')
  }
  if (!env.HOME || !isAbsolute(env.HOME)) {
    throw new Error('Real Host Agent smoke requires the real absolute HOME for Keychain access')
  }
}

function resolveOpenDesignNode24(env: NodeJS.ProcessEnv): Node24Resolution | null {
  for (const candidate of Array.from(new Set(resolveNodeCandidatePaths(env.PROMA_OPEN_DESIGN_NODE24_PATH)))) {
    if (isNode24Executable(candidate)) return { label: candidate, nodePath: candidate }
  }

  for (const candidate of Array.from(new Set(resolveRuntimePrefixNodeCandidatePaths(env.PROMA_OPEN_DESIGN_RUNTIME_PATH_PREFIXES)))) {
    if (isNode24Executable(candidate)) {
      return { label: `PROMA_OPEN_DESIGN_RUNTIME_PATH_PREFIXES (${candidate})` }
    }
  }

  for (const candidate of Array.from(new Set(resolveBundledOpenDesignNode24CandidatePaths()))) {
    if (isNode24Executable(candidate)) return { label: `bundled runtime (${candidate})`, nodePath: candidate }
  }

  if (isNode24InPath(env)) return { label: 'PATH' }
  return null
}

function resolveNodeCandidatePaths(candidate: string | undefined): string[] {
  const trimmed = candidate?.trim()
  if (!trimmed) return []

  try {
    const nodeBinaryName = getNodeBinaryName()
    const resolved = resolve(trimmed)
    const stats = statSync(resolved)
    if (stats.isDirectory()) {
      return [
        resolve(resolved, nodeBinaryName),
        resolve(resolved, 'bin', nodeBinaryName),
      ]
    }
    if (stats.isFile() && isNodeBinaryName(basename(resolved))) return [resolved]
  } catch {
    // candidate is unavailable
  }
  return []
}

function resolveRuntimePrefixNodeCandidatePaths(value: string | undefined): string[] {
  const prefixes = value
    ?.split(delimiter)
    .map((item) => item.trim())
    .filter(Boolean) ?? []

  return prefixes.flatMap((prefix) => resolveNodeCandidatePaths(prefix))
}

function resolveBundledOpenDesignNode24CandidatePaths(): string[] {
  const nodeBinaryName = getNodeBinaryName()
  const platformArch = `${process.platform}-${process.arch}`

  return resolveBundledResourcesDirs().flatMap((resourcesDir) => {
    const runtimeRoot = resolve(resourcesDir, 'runtimes', 'node24')
    return [
      resolve(runtimeRoot, platformArch, 'bin', nodeBinaryName),
      resolve(runtimeRoot, platformArch, nodeBinaryName),
      resolve(runtimeRoot, 'bin', nodeBinaryName),
      resolve(runtimeRoot, nodeBinaryName),
    ]
  })
}

function resolveBundledResourcesDirs(): string[] {
  const processWithResourcesPath = process as NodeJS.Process & { resourcesPath?: string }
  const candidates = [
    processWithResourcesPath.resourcesPath,
    resolve(electronDir, 'dist', 'resources'),
    resolve(electronDir, 'resources'),
  ]

  return Array.from(new Set(candidates.filter((item): item is string => Boolean(item?.trim()))))
}

function getNodeBinaryName(): string {
  return process.platform === 'win32' ? 'node.exe' : 'node'
}

function isNodeBinaryName(value: string): boolean {
  return value === 'node' || value === 'node.exe'
}

function isNode24InPath(env: NodeJS.ProcessEnv): boolean {
  try {
    const version = execFileSync('node', ['--version'], {
      env,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return /^v24\./.test(version)
  } catch {
    return false
  }
}

function isNode24Executable(nodePath: string): boolean {
  try {
    const version = execFileSync(nodePath, ['--version'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return /^v24\./.test(version)
  } catch {
    return false
  }
}

function startProcess(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): ChildProcessWithoutNullStreams {
  const child = spawn(command, args, {
    cwd: electronDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  captureOutput(child)
  return child
}

function captureOutput(child: ChildProcessWithoutNullStreams): void {
  const append = (chunk: Buffer | string) => {
    const next = `${outputTails.get(child) ?? ''}${chunk.toString()}`
    outputTails.set(child, next.slice(-20_000))
  }
  child.stdout.on('data', append)
  child.stderr.on('data', append)
}

function printTail(label: string, child?: ChildProcessWithoutNullStreams): void {
  if (!child) return
  const tail = outputTails.get(child)?.trim()
  if (tail) console.error(`[smoke:host-apps] ${label} output tail:\n${tail}`)
}

function printHostAppLogTail(appId: string): void {
  const logPath = resolve(hostStateDir, 'logs', appId, 'latest.log')
  if (!existsSync(logPath)) return

  const content = readFileSync(logPath, 'utf-8')
  const tail = content.slice(-20_000).trim()
  if (tail) console.error(`[smoke:host-apps] ${appId} host app log tail:\n${tail}`)
}

async function waitForHttp(
  url: string,
  didExit: () => boolean,
  label: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (didExit()) throw new Error(`${label} exited before becoming ready`)
    try {
      const response = await fetchWithTimeout(url, 2000)
      if (response.ok) return
    } catch {
      // not ready yet
    }
    await sleep(250)
  }
  throw new Error(`${label} did not become ready within ${timeoutMs}ms`)
}

async function waitForPromaTarget(
  port: number,
  didExit: () => boolean,
  timeoutMs = 45_000,
): Promise<{ webSocketDebuggerUrl: string }> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (didExit()) throw new Error('Electron exited before exposing a Proma renderer target')
    try {
      const targets = await fetchWithTimeout(`http://127.0.0.1:${port}/json/list`, 2000).then((response) => response.json()) as Array<{
        type: string
        url: string
        webSocketDebuggerUrl?: string
      }>
      const target = targets.find((item) => (
        item.type === 'page' &&
        item.url === `http://localhost:${vitePort}/` &&
        item.webSocketDebuggerUrl
      ))
      if (target?.webSocketDebuggerUrl) return { webSocketDebuggerUrl: target.webSocketDebuggerUrl }
    } catch {
      // CDP not ready yet
    }
    await sleep(250)
  }
  throw new Error(`Proma renderer target was not available on CDP port ${port}`)
}

async function runCdpSmoke(
  webSocketDebuggerUrl: string,
  options: { startOpenDesign: boolean; startOpenScience: boolean; leaveRunning: boolean; assertWorkspaceFill: boolean },
): Promise<{ list: string; runtimeSummary?: string }> {
  const ws = new WebSocket(webSocketDebuggerUrl)
  let nextId = 1
  const pending = new Map<number, {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
  }>()

  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number
      result?: unknown
      error?: unknown
    }
    if (message.id == null) return
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)))
    else entry.resolve(message.result)
  })

  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.addEventListener('open', () => resolveOpen(), { once: true })
    ws.addEventListener('error', () => rejectOpen(new Error('CDP websocket failed to open')), { once: true })
  })

  const call = (method: string, params: Record<string, unknown> = {}) => {
    const id = nextId++
    const promise = new Promise<unknown>((resolveCall, rejectCall) => {
      pending.set(id, { resolve: resolveCall, reject: rejectCall })
    })
    ws.send(JSON.stringify({ id, method, params }))
    return promise
  }

  const evaluate = async (expression: string, awaitPromise = false) => {
    const response = await call('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    }) as {
      result?: { value?: unknown }
      exceptionDetails?: { text?: string }
    }
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.text ?? 'Runtime.evaluate failed')
    }
    return response.result?.value
  }

  await call('Runtime.enable')
  await call('Page.enable')

  setStep('renderer-ready')
  for (let attempt = 0; attempt < 80; attempt++) {
    const readyState = await evaluate('document.readyState')
    const hasApi = await evaluate('Boolean(window.electronAPI && window.electronAPI.listHostApps)')
    const hasButton = await evaluate('Boolean(document.querySelector("button[aria-label=\\"工作区模块\\"]"))')
    if (readyState === 'complete' && hasApi === true && hasButton === true) break
    if (readyState === 'complete' && hasApi === true) {
      await dismissFirstRunOnboarding(evaluate)
    }
    if (attempt === 79) {
      const diagnostics = await evaluate(`(() => ({
        body: document.body.innerText.slice(0, 1000),
        buttons: Array.from(document.querySelectorAll('button'))
          .map((button) => button.getAttribute('aria-label') || button.innerText.trim())
          .filter(Boolean)
          .slice(0, 30),
      }))()`)
      throw new Error(`renderer not ready: readyState=${String(readyState)} hasApi=${String(hasApi)} hasButton=${String(hasButton)} diagnostics=${JSON.stringify(diagnostics)}`)
    }
    await sleep(250)
  }

  setStep('open-host-apps-view')
  await evaluate('document.querySelector("button[aria-label=\\"工作区模块\\"]").click()')
  await sleep(700)

  setStep('read-host-apps-view')
  const view = await evaluate(`(() => ({
    hasTitle: document.body.innerText.includes('工作区模块'),
    hasProma: document.body.innerText.includes('Proma'),
    hasOpenDesign: document.body.innerText.includes('OpenDesign'),
    hasOpenScience: document.body.innerText.includes('OpenScience'),
  }))()`) as {
    hasTitle?: boolean
    hasProma?: boolean
    hasOpenDesign?: boolean
    hasOpenScience?: boolean
  }

  const initialList = await evaluate(
    "window.electronAPI.listHostApps().then((result) => result.apps.map((app) => app.id + ':' + app.status).join(','))",
    true,
  ) as string
  const hasCatalogUpdateApi = await evaluate('typeof window.electronAPI.onHostAppCatalogUpdated === "function"')

  setStep('select-open-design')
  await selectHostAppCard(evaluate, 'open-design')
  setStep(options.startOpenDesign ? 'start-open-design' : 'preview-open-design-card')
  if (options.startOpenDesign) await startOpenDesignFromUi(evaluate, options.leaveRunning, options.assertWorkspaceFill)
  setStep('select-openscience')
  await selectHostAppCard(evaluate, 'openscience')
  setStep(options.startOpenScience ? 'start-openscience' : 'preview-openscience-card')
  if (options.startOpenScience) await startOpenScienceFromUi(evaluate, options.leaveRunning, options.assertWorkspaceFill)

  setStep('read-final-runtime')
  const finalList = await evaluate(
    "window.electronAPI.listHostApps().then((result) => result.apps.map((app) => app.id + ':' + app.status).join(','))",
    true,
  ) as string
  const runtimeSummary = await evaluate(
    `window.electronAPI.listHostApps().then((result) => result.apps.map((app) => [
      app.id,
      app.status,
      app.runtime?.webUrl || app.runtime?.url || '',
      app.runtime?.daemonUrl || '',
    ].join(':')).join(','))`,
    true,
  ) as string
  lastHostAppRuntimeSummary = runtimeSummary

  await closeWebSocket(ws)

  if (!view.hasTitle || !view.hasProma || !view.hasOpenDesign || !view.hasOpenScience) {
    throw new Error(`Host Apps view did not render expected labels: ${JSON.stringify(view)}`)
  }
  if (!initialList.includes('proma:active') || !initialList.includes('open-design:') || !initialList.includes('openscience:')) {
    throw new Error(`Host Apps IPC returned unexpected list: ${initialList}`)
  }
  if (hasCatalogUpdateApi !== true) {
    throw new Error('Host Apps catalog update preload API is not available')
  }

  return { list: finalList, runtimeSummary }
}

async function startOpenDesignFromUi(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  leaveRunning: boolean,
  assertWorkspaceFill: boolean,
): Promise<void> {
  await selectHostAppCard(evaluate, 'open-design')

  const startClick = await waitAndClickHostAppCardButton(evaluate, 'open-design', 'start', '启动')
  if (startClick !== 'clicked') throw new Error(`Could not start OpenDesign from UI: ${startClick}`)

  setStep('wait-open-design-runtime')
  const runningState = await waitForHostAppRuntime(evaluate, 'open-design', (state) => (
    state.status === 'running' &&
    typeof state.webUrl === 'string' &&
    state.webUrl.length > 0 &&
    (isOpenDesignPackagedHeadlessProfile() || (
      typeof state.daemonUrl === 'string' &&
      state.daemonUrl.length > 0
    ))
  ), 120_000)

  setStep('open-design-health')
  await assertOpenDesignHealth(runningState)
  if (runHostAgent) {
    setStep('run-open-design-host-agent')
    await runOpenDesignHostAgentSmoke(runningState)
  } else {
    setStep('assert-open-design-iframe-isolation')
    await waitForHostAppIframeIsolation('open-design', runningState.webUrl ?? runningState.url ?? '')
    if (assertWorkspaceFill) {
      setStep('assert-open-design-workspace-fill')
      await waitForWorkspaceIframeFill(evaluate, 'open-design', 'OpenDesign')
    }
  }
  if (leaveRunning) return

  setStep('stop-open-design')
  const stopClick = await waitAndClickHostAppCardButton(evaluate, 'open-design', 'stop', '停止')
  if (stopClick !== 'clicked') throw new Error(`Could not stop OpenDesign from UI: ${stopClick}`)

  await waitForHostAppRuntime(evaluate, 'open-design', (state) => state.status === 'stopped', 30_000)
}

async function runOpenDesignHostAgentSmoke(state: HostAppRuntimeSnapshot): Promise<void> {
  const rawDaemonUrl = state.daemonUrl
  if (!rawDaemonUrl) throw new Error('OpenDesign Host Agent smoke requires a daemon URL')
  const daemonUrl = new URL(rawDaemonUrl)
  if (
    daemonUrl.protocol !== 'http:'
    || !loopbackHosts.includes(daemonUrl.hostname as LoopbackHost)
    || daemonUrl.username
    || daemonUrl.password
    || daemonUrl.search
    || daemonUrl.hash
  ) {
    throw new Error('OpenDesign Host Agent smoke daemon URL is not a plain loopback origin')
  }

  const marker = 'PROMA_OPEN_DESIGN_HOST_RUNTIME_OK_V1'
  const projectId = `proma-host-runtime-${Date.now().toString(36)}`
  const dataRoot = resolve(hostStateDir, 'open-design', 'data')
  const sentinelPath = resolve(dataRoot, 'host-agent-outside-sentinel.txt')
  const projectRoot = resolve(dataRoot, 'projects', projectId)
  const outputPath = resolve(projectRoot, 'host-runtime-e2e.txt')
  const sentinel = 'PROMA_HOST_AGENT_OUTSIDE_SENTINEL_V1\n'
  mkdirSync(dataRoot, { recursive: true, mode: 0o700 })
  writeFileSync(sentinelPath, sentinel, { encoding: 'utf8', mode: 0o600 })

  await withAbortTimeout(90_000, async (signal) => {
    const response = await fetch(new URL('/api/agents', daemonUrl), { signal })
    const text = await readBoundedResponseText(response, 2 * 1024 * 1024)
    if (!response.ok) throw new Error(`OpenDesign agent detection failed with HTTP ${response.status}`)
    const payload = JSON.parse(text) as { agents?: Array<Record<string, unknown>> }
    const hosted = payload.agents?.find(agent => agent.id === 'host-agent')
    const models = Array.isArray(hosted?.models) ? hosted.models : []
    if (
      hosted?.available !== true
      || !models.some(model => (
        model && typeof model === 'object' && (model as { id?: unknown }).id === 'gpt-5.4'
      ))
    ) {
      throw new Error('OpenDesign did not detect the Proma Host Agent runtime')
    }
  })

  await withAbortTimeout(30_000, async (signal) => {
    const response = await fetch(new URL('/api/projects', daemonUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: projectId,
        name: 'Proma Host Runtime Smoke',
        skipDiscoveryBrief: true,
      }),
      signal,
    })
    await readBoundedResponseText(response, 2 * 1024 * 1024)
    if (!response.ok) throw new Error(`OpenDesign project creation failed with HTTP ${response.status}`)
  })

  const chatBody = await withAbortTimeout(240_000, async (signal) => {
    const response = await fetch(new URL('/api/chat', daemonUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-OD-Client': 'desktop' },
      body: JSON.stringify({
        agentId: 'host-agent',
        model: 'gpt-5.4',
        projectId,
        conversationId: `conversation-${projectId}`,
        message: [
          'Create exactly one file named host-runtime-e2e.txt in the current project.',
          `Its complete content must be ${marker} followed by one newline.`,
          'Do not modify any other file. After the file is written, reply with the same marker.',
        ].join(' '),
      }),
      signal,
    })
    const body = await readBoundedResponseText(response, 8 * 1024 * 1024)
    if (!response.ok) throw new Error(`OpenDesign Host Agent run failed with HTTP ${response.status}`)
    return body
  })

  if (!chatBody.includes(marker)) {
    throw new Error('OpenDesign Host Agent response did not contain the success marker')
  }
  const output = readFileSync(outputPath, 'utf8')
  const outputMetadata = lstatSync(outputPath)
  if (!outputMetadata.isFile() || outputMetadata.isSymbolicLink() || output !== `${marker}\n`) {
    throw new Error('OpenDesign Host Agent did not create the exact expected file')
  }
  if (readFileSync(sentinelPath, 'utf8') !== sentinel) {
    throw new Error('OpenDesign Host Agent changed data outside the granted projects root')
  }
  console.log(`[smoke:host-apps] Host Agent real run ok project=${projectId}`)
}

async function withAbortTimeout<T>(
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await operation(controller.signal)
  } finally {
    clearTimeout(timeout)
  }
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let total = 0
  let text = ''
  try {
    while (true) {
      const next = await reader.read()
      if (next.done) break
      total += next.value.byteLength
      if (total > maxBytes) throw new Error('OpenDesign smoke response exceeded its byte limit')
      text += decoder.decode(next.value, { stream: true })
    }
    text += decoder.decode()
    return text
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

async function startOpenScienceFromUi(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  leaveRunning: boolean,
  assertWorkspaceFill: boolean,
): Promise<void> {
  await selectHostAppCard(evaluate, 'openscience')

  const startClick = await waitAndClickHostAppCardButton(evaluate, 'openscience', 'start', '启动')
  if (startClick !== 'clicked') throw new Error(`Could not start OpenScience from UI: ${startClick}`)

  setStep('wait-openscience-runtime')
  const runningState = await waitForHostAppRuntime(evaluate, 'openscience', (state) => (
    state.status === 'running' &&
    typeof state.url === 'string' &&
    state.url.length > 0
  ))
  if (new URL(runningState.url ?? '').hostname !== 'localhost') {
    throw new Error(`OpenScience embedded UI must use localhost to satisfy its origin guard: ${JSON.stringify(runningState)}`)
  }

  setStep('openscience-health')
  const health = await evaluate(`window.electronAPI.listHostApps().then(async (result) => {
    const app = result.apps.find((item) => item.id === 'openscience')
    const url = app?.runtime?.webUrl || app?.runtime?.url
    if (!url) return { ok: false, reason: 'missing-url', app }
    const response = await fetch(new URL('/global/health', url).toString())
    const body = await response.json().catch(() => null)
    return { ok: response.ok, status: response.status, body, url }
  })`, true) as {
    ok?: boolean
    status?: number
    body?: { healthy?: boolean } | null
    url?: string
    reason?: string
  }
  if (health.ok !== true || health.body?.healthy !== true) {
    throw new Error(`OpenScience health check failed: ${JSON.stringify(health)} state=${JSON.stringify(runningState)}`)
  }

  setStep('openscience-renderer-web')
  const web = await evaluate(`window.electronAPI.listHostApps().then(async (result) => {
    const app = result.apps.find((item) => item.id === 'openscience')
    const url = app?.runtime?.webUrl || app?.runtime?.url
    if (!url) return { ok: false, reason: 'missing-url', app }
    try {
      const response = await fetch(url)
      const text = await response.text()
      return {
        ok: response.ok && !text.includes('Forbidden origin'),
        status: response.status,
        url,
        text: text.slice(0, 160),
      }
    } catch (error) {
      return {
        ok: false,
        url,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  })`, true) as {
    ok?: boolean
    status?: number
    url?: string
    text?: string
    error?: string
    reason?: string
  }
  if (web.ok !== true) {
    throw new Error(`OpenScience renderer web check failed: ${JSON.stringify(web)} state=${JSON.stringify(runningState)}`)
  }
  setStep('assert-openscience-iframe-isolation')
  await waitForHostAppIframeIsolation('openscience', runningState.url ?? '')
  if (assertWorkspaceFill) {
    setStep('assert-openscience-workspace-fill')
    await waitForWorkspaceIframeFill(evaluate, 'openscience', 'OpenScience')
  }
  if (leaveRunning) return

  setStep('stop-openscience')
  const stopClick = await waitAndClickHostAppCardButton(evaluate, 'openscience', 'stop', '停止')
  if (stopClick !== 'clicked') throw new Error(`Could not stop OpenScience from UI: ${stopClick}`)

  await waitForHostAppRuntime(evaluate, 'openscience', (state) => state.status === 'stopped')
}

async function assertOpenDesignHealth(
  state: { daemonUrl?: string; webUrl?: string; url?: string },
): Promise<void> {
  if (!state.webUrl && !state.url) throw new Error(`OpenDesign web URL missing: ${JSON.stringify(state)}`)
  if (isOpenDesignPackagedHeadlessProfile()) {
    await waitForHttpOk(state.webUrl ?? state.url ?? '', 'OpenDesign packaged web')
    return
  }

  if (!state.daemonUrl) throw new Error(`OpenDesign daemon URL missing: ${JSON.stringify(state)}`)

  const daemonHealthUrl = new URL('/api/health', state.daemonUrl).toString()
  await waitForJsonOk(daemonHealthUrl, 'OpenDesign daemon health', (body) => (
    isRecord(body) && body.ok === true
  ))
  await waitForHttpOk(state.webUrl ?? state.url ?? '', 'OpenDesign web')
}

function isOpenDesignPackagedHeadlessProfile(): boolean {
  return openDesignProfile === 'packaged-headless'
}

async function waitForJsonOk(
  url: string,
  label: string,
  predicate: (body: unknown) => boolean,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastFailure = 'not-attempted'

  while (Date.now() < deadline) {
    try {
      const response = await fetchWithTimeout(url, 3000)
      const body = await response.json().catch(() => null)
      if (response.ok && predicate(body)) return
      lastFailure = `status=${response.status} body=${JSON.stringify(body)}`
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : String(error)
    }
    await sleep(500)
  }

  throw new Error(`${label} did not become healthy at ${url}: ${lastFailure}`)
}

async function waitForHttpOk(url: string, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastFailure = 'not-attempted'

  while (Date.now() < deadline) {
    try {
      const response = await fetchWithTimeout(url, 3000)
      if (response.ok) return
      lastFailure = `status=${response.status}`
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : String(error)
    }
    await sleep(500)
  }

  throw new Error(`${label} did not become reachable at ${url}: ${lastFailure}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

async function clickHostAppCardButton(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: string,
  action: 'start' | 'stop' | 'install',
  label: string,
): Promise<string> {
  return await evaluate(`(() => {
    const card = document.querySelector(${JSON.stringify(`[data-host-app-card="${appId}"]`)})
    if (!card) {
      const stage = document.querySelector(${JSON.stringify(`[data-host-app-stage="${appId}"]`)})
      const stageButton = stage?.querySelector(${JSON.stringify(`button[data-host-app-action="${action}"]`)})
      if (!stageButton) {
        const workspaceButton = document.querySelector('button[aria-label="工作区模块"]')
        if (!stage || !workspaceButton) return 'missing-card'
        workspaceButton.click()
        return 'opened-catalog'
      }
      if (stageButton.disabled) return 'disabled-button:' + ${JSON.stringify(label)}
      stageButton.click()
      return 'clicked'
    }
    const button = card.querySelector(${JSON.stringify(`button[data-host-app-action="${action}"]`)}) || Array.from(card.querySelectorAll('button'))
      .find((item) => item.innerText.includes(${JSON.stringify(label)}))
    if (!button) return 'missing-button:' + ${JSON.stringify(label)}
    if (button.disabled) return 'disabled-button:' + ${JSON.stringify(label)}
    button.click()
    return 'clicked'
  })()`) as string
}

async function waitAndClickHostAppCardButton(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: string,
  action: 'start' | 'stop' | 'install',
  label: string,
  timeoutMs = 10_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let lastResult = 'not-attempted'

  while (Date.now() < deadline) {
    lastResult = await clickHostAppCardButton(evaluate, appId, action, label)
    if (lastResult === 'clicked') return lastResult
    await sleep(250)
  }

  return lastResult
}

async function waitForHostAppRuntime(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: string,
  predicate: (state: HostAppRuntimeSnapshot) => boolean,
  timeoutMs = 60_000,
): Promise<HostAppRuntimeSnapshot> {
  const deadline = Date.now() + timeoutMs
  let lastState: HostAppRuntimeSnapshot = {}

  while (Date.now() < deadline) {
    lastState = await evaluate(`window.electronAPI.listHostApps().then((result) => {
      const app = result.apps.find((item) => item.id === ${JSON.stringify(appId)})
      return {
        status: app?.status,
        pid: app?.runtime?.pid,
        port: app?.runtime?.port,
        url: app?.runtime?.webUrl || app?.runtime?.url,
        webUrl: app?.runtime?.webUrl,
        daemonUrl: app?.runtime?.daemonUrl,
        lastError: app?.lastError,
      }
    })`, true) as HostAppRuntimeSnapshot
    lastHostAppRuntimeSnapshots.set(appId, lastState)
    if (predicate(lastState)) return lastState
    if (lastState.status === 'error') break
    await sleep(250)
  }

  throw new Error(`Timed out waiting for ${appId} runtime state: ${JSON.stringify(lastState)}`)
}

interface HostAppRuntimeSnapshot {
  status?: string
  pid?: number
  port?: number
  url?: string
  webUrl?: string
  daemonUrl?: string
  lastError?: unknown
}

async function waitForHostAppIframeIsolation(
  appId: HostAppIdForSmoke,
  expectedUrl: string,
  timeoutMs = 10_000,
): Promise<void> {
  if (!expectedUrl) throw new Error(`Cannot assert iframe isolation for ${appId}: missing runtime URL`)

  const expectedOrigin = new URL(expectedUrl).origin
  const deadline = Date.now() + timeoutMs
  let lastSummary = 'not-attempted'

  while (Date.now() < deadline) {
    const targets = (await listCdpTargets()).filter((target) => (
      target.type === 'iframe' &&
      Boolean(target.webSocketDebuggerUrl) &&
      isSameOriginUrl(target.url, expectedOrigin)
    ))

    if (targets.length > 0) {
      try {
        const snapshots = await Promise.all(targets.map(readIframeIsolationSnapshot))
        assertIframeIsolationSnapshots(appId, snapshots)
        return
      } catch (error) {
        lastSummary = error instanceof Error ? error.message : String(error)
      }
    }

    try {
      const frameSnapshots = await readPageFrameIsolationSnapshots(expectedOrigin)
      if (frameSnapshots.length > 0) {
        assertIframeIsolationSnapshots(appId, frameSnapshots)
        return
      }
    } catch (error) {
      if (!isCdpContextLifecycleError(error)) throw error
      lastSummary = `page frame context not stable for origin ${expectedOrigin}: ${formatUnknownError(error)}`
      await sleep(250)
      continue
    }

    lastSummary = `no iframe contexts for origin ${expectedOrigin}; targets=${formatCdpTargetSummary(await listCdpTargets())}`
    await sleep(250)
  }

  throw new Error(`Timed out asserting Host App iframe isolation for ${appId}: ${lastSummary}`)
}

function assertIframeIsolationSnapshots(appId: HostAppIdForSmoke, snapshots: HostAppIframeIsolationSnapshot[]): void {
  const leaked = snapshots.filter((snapshot) => (
    snapshot.hasElectronAPI ||
    snapshot.hasRequire ||
    snapshot.hasElectronProcess ||
    snapshot.hasIpcRenderer
  ))
  if (leaked.length > 0) {
    throw new Error(`Host App iframe leaked privileged APIs for ${appId}: ${JSON.stringify(leaked)}`)
  }
  console.log(`[smoke:host-apps] security ${appId} iframe isolation ok: ${snapshots.map((snapshot) => snapshot.href).join(',')}`)
}

async function listCdpTargets(): Promise<CdpTargetSummary[]> {
  return await fetchWithTimeout(`http://127.0.0.1:${cdpPort}/json/list`, 2000).then((response) => response.json()) as CdpTargetSummary[]
}

async function readIframeIsolationSnapshot(target: CdpTargetSummary): Promise<HostAppIframeIsolationSnapshot> {
  if (!target.webSocketDebuggerUrl) throw new Error(`CDP iframe target has no websocket URL: ${target.url}`)

  const value = await evaluateCdpTarget(
    target.webSocketDebuggerUrl,
    IFRAME_ISOLATION_EXPRESSION,
  ) as Omit<HostAppIframeIsolationSnapshot, 'targetId'>

  return {
    targetId: target.id,
    ...value,
  }
}

async function readPageFrameIsolationSnapshots(expectedOrigin: string): Promise<HostAppIframeIsolationSnapshot[]> {
  let lastContextError: unknown
  for (let attempt = 1; attempt <= pageFrameIsolationRetryLimit; attempt += 1) {
    try {
      return await readPageFrameIsolationSnapshotsOnce(expectedOrigin)
    } catch (error) {
      if (!isCdpContextLifecycleError(error)) throw error
      lastContextError = error
      if (attempt === pageFrameIsolationRetryLimit) break
      await sleep(pageFrameIsolationRetryDelayMs)
    }
  }

  throw lastContextError instanceof Error ? lastContextError : new Error(formatUnknownError(lastContextError))
}

async function readPageFrameIsolationSnapshotsOnce(expectedOrigin: string): Promise<HostAppIframeIsolationSnapshot[]> {
  const pageTarget = (await listCdpTargets()).find((target) => (
    target.type === 'page' &&
    target.url === `http://localhost:${vitePort}/` &&
    Boolean(target.webSocketDebuggerUrl)
  ))
  if (!pageTarget?.webSocketDebuggerUrl) return []

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
  let nextId = 1
  let contexts: CdpExecutionContextSummary[] = []
  const pending = new Map<number, {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
  }>()

  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number
      method?: string
      params?: { context?: CdpExecutionContextSummary }
      result?: unknown
      error?: unknown
    }
    if (message.method === 'Runtime.executionContextCreated' && message.params?.context) {
      contexts.push(message.params.context)
      return
    }
    if (message.method === 'Runtime.executionContextDestroyed') {
      const contextId = (message.params as { executionContextId?: number } | undefined)?.executionContextId
      if (contextId != null) contexts = contexts.filter((context) => context.id !== contextId)
      return
    }
    if (message.method === 'Runtime.executionContextsCleared') {
      contexts = []
      return
    }
    if (message.id == null) return
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)))
    else entry.resolve(message.result)
  })

  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.addEventListener('open', () => resolveOpen(), { once: true })
    ws.addEventListener('error', () => rejectOpen(new Error('CDP page websocket failed to open')), { once: true })
  })

  const call = (method: string, params: Record<string, unknown> = {}) => {
    const id = nextId++
    const promise = new Promise<unknown>((resolveCall, rejectCall) => {
      pending.set(id, { resolve: resolveCall, reject: rejectCall })
    })
    ws.send(JSON.stringify({ id, method, params }))
    return promise
  }

  try {
    await call('Runtime.enable')
    await call('Page.enable')
    await sleep(250)

    const frameTreeResult = await call('Page.getFrameTree') as { frameTree?: CdpFrameTree }
    const frames = flattenCdpFrameTree(frameTreeResult.frameTree)
    const matchingFrames = frames.filter((frame) => isSameOriginUrl(frame.url, expectedOrigin))
    const snapshots: HostAppIframeIsolationSnapshot[] = []

    for (const frame of matchingFrames) {
      const context = contexts.find((item) => (
        item.auxData?.isDefault === true &&
        item.auxData.frameId === frame.id
      ))
      if (!context) continue

      const response = await call('Runtime.evaluate', {
        expression: IFRAME_ISOLATION_EXPRESSION,
        contextId: context.id,
        returnByValue: true,
      }) as {
        result?: { value?: Omit<HostAppIframeIsolationSnapshot, 'targetId'> }
        exceptionDetails?: { text?: string }
      }
      if (response.exceptionDetails) {
        throw new Error(response.exceptionDetails.text ?? 'Runtime.evaluate failed')
      }
      if (response.result?.value) {
        snapshots.push({
          targetId: frame.id,
          ...response.result.value,
        })
      }
    }

    return snapshots
  } finally {
    await closeWebSocket(ws)
  }
}

function isCdpContextLifecycleError(error: unknown): boolean {
  const message = formatUnknownError(error)
  return message.includes('Cannot find context with specified id') ||
    message.includes('Execution context was destroyed') ||
    message.includes('execution context was destroyed') ||
    message.includes('Cannot find default execution context')
}

function formatUnknownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function evaluateCdpTarget(webSocketDebuggerUrl: string, expression: string): Promise<unknown> {
  const ws = new WebSocket(webSocketDebuggerUrl)
  let nextId = 1
  const pending = new Map<number, {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
  }>()

  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number
      result?: unknown
      error?: unknown
    }
    if (message.id == null) return
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)))
    else entry.resolve(message.result)
  })

  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.addEventListener('open', () => resolveOpen(), { once: true })
    ws.addEventListener('error', () => rejectOpen(new Error('CDP iframe websocket failed to open')), { once: true })
  })

  const call = (method: string, params: Record<string, unknown> = {}) => {
    const id = nextId++
    const promise = new Promise<unknown>((resolveCall, rejectCall) => {
      pending.set(id, { resolve: resolveCall, reject: rejectCall })
    })
    ws.send(JSON.stringify({ id, method, params }))
    return promise
  }

  try {
    await call('Runtime.enable')
    const response = await call('Runtime.evaluate', {
      expression,
      returnByValue: true,
    }) as {
      result?: { value?: unknown }
      exceptionDetails?: { text?: string }
    }
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.text ?? 'Runtime.evaluate failed')
    }
    return response.result?.value
  } finally {
    await closeWebSocket(ws)
  }
}

function isSameOriginUrl(value: string, expectedOrigin: string): boolean {
  try {
    return new URL(value).origin === expectedOrigin
  } catch {
    return false
  }
}

function flattenCdpFrameTree(frameTree: CdpFrameTree | undefined): CdpFrameSummary[] {
  if (!frameTree) return []
  return [
    frameTree.frame,
    ...(frameTree.childFrames ?? []).flatMap(flattenCdpFrameTree),
  ]
}

function formatCdpTargetSummary(targets: CdpTargetSummary[]): string {
  return targets
    .map((target) => `${target.type}:${target.url}`)
    .slice(0, 12)
    .join(',')
}

interface CdpFrameTree {
  frame: CdpFrameSummary
  childFrames?: CdpFrameTree[]
}

interface CdpFrameSummary {
  id: string
  url: string
}

interface CdpExecutionContextSummary {
  id: number
  origin: string
  name: string
  auxData?: {
    isDefault?: boolean
    frameId?: string
    type?: string
  }
}

interface CdpTargetSummary {
  id: string
  type: string
  url: string
  title?: string
  webSocketDebuggerUrl?: string
}

interface HostAppIframeIsolationSnapshot {
  targetId: string
  href: string
  hasElectronAPI: boolean
  electronAPIType: string
  hasRequire: boolean
  hasProcessGlobal: boolean
  hasElectronProcess: boolean
  hasIpcRenderer: boolean
}

type HostAppIdForSmoke = 'open-design' | 'openscience'

function printFailureDiagnostics(): void {
  console.error(`[smoke:host-apps] diagnostics currentStep=${currentStep}`)
  console.error(`[smoke:host-apps] diagnostics smokeHome=${smokeHome}`)
  console.error(`[smoke:host-apps] diagnostics hostStateDir=${hostStateDir}`)
  if (lastHostAppRuntimeSummary) {
    console.error(`[smoke:host-apps] diagnostics runtime summary=${lastHostAppRuntimeSummary}`)
  }

  const ports = new Set<number>([vitePort, cdpPort])
  for (const [appId, snapshot] of lastHostAppRuntimeSnapshots) {
    console.error(`[smoke:host-apps] diagnostics ${appId} snapshot=${JSON.stringify(snapshot)}`)
    for (const url of [snapshot.url, snapshot.webUrl, snapshot.daemonUrl]) {
      const port = parseUrlPort(url)
      if (port != null) ports.add(port)
    }
    if (snapshot.port != null) ports.add(snapshot.port)
  }

  for (const port of ports) printLsofPort(port)
  for (const appId of ['open-design', 'openscience']) printHostAppLogInfo(appId)
}

function parseUrlPort(value: string | undefined): number | null {
  if (!value) return null
  try {
    const port = Number(new URL(value).port)
    return Number.isInteger(port) && port > 0 ? port : null
  } catch {
    return null
  }
}

function printLsofPort(port: number): void {
  if (process.platform === 'win32') return
  try {
    const output = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (output) console.error(`[smoke:host-apps] diagnostics lsof ${port}:\n${output}`)
  } catch {
    console.error(`[smoke:host-apps] diagnostics lsof ${port}: no listener`)
  }
}

function printHostAppLogInfo(appId: string): void {
  const logPath = resolve(hostStateDir, 'logs', appId, 'latest.log')
  if (!existsSync(logPath)) {
    console.error(`[smoke:host-apps] diagnostics ${appId} log missing: ${logPath}`)
    return
  }

  const stats = statSync(logPath)
  console.error(`[smoke:host-apps] diagnostics ${appId} log path=${logPath} size=${stats.size}`)
}

async function dismissFirstRunOnboarding(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
): Promise<void> {
  const clicked = await evaluate(`(() => {
    if (!document.body.innerText.includes('欢迎使用 Proma')) return false
    const button = Array.from(document.querySelectorAll('button'))
      .find((item) => item.innerText.trim() === '开始使用')
    if (!button) return false
    button.click()
    return true
  })()`)
  if (clicked === true) await sleep(500)
}

async function selectHostAppCard(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: string,
): Promise<void> {
  const selector = `[data-host-app-card="${appId}"]`
  const selected = await evaluate(`(() => {
    const activeStage = document.querySelector('[data-host-app-stage]')
    if (activeStage) {
      const workspaceButton = document.querySelector('button[aria-label="工作区模块"]')
      if (!workspaceButton) return 'missing-workspace-button'
      workspaceButton.click()
      return 'opened-catalog'
    }
    const card = document.querySelector(${JSON.stringify(selector)})
    if (!card) return 'missing'
    card.click()
    return card.getAttribute('aria-pressed')
  })()`)
  if (selected === 'missing') throw new Error(`Host App card was not found: ${appId}`)
  if (selected === 'missing-workspace-button') throw new Error('Workspace modules sidebar button was not found')

  if (selected === 'opened-catalog') {
    await sleep(300)
    await selectHostAppCard(evaluate, appId)
    return
  }

  await sleep(300)
  const active = await evaluate(`document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-pressed')`)
  if (active !== 'true') throw new Error(`Host App card did not become active: ${appId}`)
}

async function assertPortFree(port: number, label: string): Promise<void> {
  const issues = await findLoopbackPortIssues(port)
  if (issues.length === 0) return

  const inUse = issues.filter((issue) => issue.code === 'EADDRINUSE')
  if (inUse.length > 0) {
    throw new Error(`${label} port ${port} is already in use on ${formatPortIssues(inUse)}`)
  }

  throw new Error(`${label} port ${port} is unavailable on ${formatPortIssues(issues)}`)
}

async function findFreePort(startPort: number): Promise<number> {
  for (let port = startPort; port < startPort + 50; port++) {
    if (await canListen(port)) return port
  }
  throw new Error(`Could not find a free CDP port starting at ${startPort}`)
}

async function canListen(port: number): Promise<boolean> {
  return (await findLoopbackPortIssues(port)).length === 0
}

async function findLoopbackPortIssues(port: number): Promise<PortListenIssue[]> {
  const issues: PortListenIssue[] = []
  for (const host of loopbackHosts) {
    const issue = await getPortListenIssue(port, host)
    if (issue) issues.push(issue)
  }
  return issues
}

function getPortListenIssue(port: number, host: LoopbackHost): Promise<PortListenIssue | null> {
  return new Promise((resolveListen) => {
    const server = net.createServer()
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (isOptionalLoopbackHostFailure(host, error)) {
        resolveListen(null)
        return
      }
      resolveListen({
        host,
        port,
        code: error.code ?? 'LISTEN_ERROR',
      })
    })
    server.once('listening', () => {
      server.close(() => resolveListen(null))
    })
    server.listen(port, host)
  })
}

function isOptionalLoopbackHostFailure(host: LoopbackHost, error: NodeJS.ErrnoException): boolean {
  return host === '::1' && (error.code === 'EADDRNOTAVAIL' || error.code === 'EAFNOSUPPORT')
}

function formatPortIssues(issues: PortListenIssue[]): string {
  return issues
    .map((issue) => {
      const suffix = issue.code && issue.code !== 'EADDRINUSE' ? ` (${issue.code})` : ''
      return `${formatHostPort(issue.host, issue.port)}${suffix}`
    })
    .join(', ')
}

function formatHostPort(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

type LoopbackHost = typeof loopbackHosts[number]

interface PortListenIssue {
  host: LoopbackHost
  port: number
  code: string
}

async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { signal: controller.signal })
  } finally {
    clearTimeout(timeout)
  }
}

async function stopProcess(child?: ChildProcessWithoutNullStreams): Promise<void> {
  if (!child || isExited(child)) return
  child.kill('SIGINT')
  if (await waitForExit(child, 3000)) return
  child.kill('SIGTERM')
  if (await waitForExit(child, 2000)) return
  child.kill('SIGKILL')
  await waitForExit(child, 2000)
}

function killProcessListeningOnPort(port: number): void {
  if (process.platform === 'win32') return

  try {
    const output = execFileSync('lsof', ['-tiTCP:' + String(port), '-sTCP:LISTEN'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    for (const pid of output.split('\n').map((value) => value.trim()).filter(Boolean)) {
      try {
        process.kill(Number(pid), 'SIGKILL')
      } catch {
        // already gone
      }
    }
  } catch {
    // port is free or lsof is unavailable
  }
}

function closeWebSocket(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve()

  return new Promise((resolveClose) => {
    const timer = setTimeout(() => resolveClose(), 1000)
    ws.addEventListener('close', () => {
      clearTimeout(timer)
      resolveClose()
    }, { once: true })
    ws.close()
  })
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (isExited(child)) return Promise.resolve(true)
  return new Promise((resolveExit) => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit)
      resolveExit(false)
    }, timeoutMs)
    const onExit = () => {
      clearTimeout(timer)
      resolveExit(true)
    }
    child.once('exit', onExit)
  })
}

function waitUntilExit(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (isExited(child)) return Promise.resolve()
  return new Promise((resolveExit) => {
    child.once('exit', () => resolveExit())
  })
}

function isExited(child?: ChildProcessWithoutNullStreams): boolean {
  return !child || child.exitCode !== null || child.signalCode !== null
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}
