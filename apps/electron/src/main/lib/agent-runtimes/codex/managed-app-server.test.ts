import { afterEach, describe, expect, test } from 'bun:test'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import {
  createManagedCodexAppServer,
  type ManagedCodexServerRequestHandlerFactory,
} from './managed-app-server'
import type {
  CodexAppServerProcess,
  CodexAppServerProfileLease,
  CodexAppServerSpawnSpec,
} from './app-server-supervisor'

const tempDirs: string[] = []
let nextFakePid = 42_000

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) rmSync(tempDir, { recursive: true, force: true })
})

describe('managed Codex app-server composition', () => {
  test('refuses to spawn when no verified active runtime is installed', async () => {
    const runtimeRoot = createTempDir('runtime')
    const logRoot = createTempDir('logs')
    let spawnCalled = false
    const supervisor = createManagedCodexAppServer({
      runtimeRoot,
      logRoot,
      clientInfo: { name: 'proma-test', title: 'Proma Test', version: '0.0.0' },
      createProcess() {
        spawnCalled = true
        throw new Error('must not spawn')
      },
    })

    await expect(supervisor.getProfileLease({
      id: 'profile-test',
      codexHome: createTempDir('home'),
    })).rejects.toMatchObject({ code: 'STATE_INVALID' })
    expect(spawnCalled).toBe(false)
    await supervisor.dispose()
  })

  test('binds one trusted server-request handler to each exact frozen profile', async () => {
    const observedProfiles: Array<Readonly<{ id: string; codexHome: string }>> = []
    const observedRequests: Array<{ profileId: string; requestId: string | number }> = []
    const harness = createManagedHarness((profile) => {
      observedProfiles.push(profile)
      return async (request, responder) => {
        observedRequests.push({ profileId: profile.id, requestId: request.id })
        await responder.result({ decision: profile.id })
      }
    })
    let leases: CodexAppServerProfileLease[] = []

    try {
      leases = await Promise.all([
        harness.supervisor.getProfileLease({
          id: 'primary',
          codexHome: createTempDir('home-primary'),
        }),
        harness.supervisor.getProfileLease({
          id: 'work',
          codexHome: createTempDir('home-work'),
        }),
      ])

      expect(observedProfiles.map((profile) => profile.id)).toEqual(['primary', 'work'])
      expect(observedProfiles.every(Object.isFrozen)).toBe(true)
      expect(observedProfiles.every((profile) => (
        Object.keys(profile).sort().join(',') === 'codexHome,id'
      ))).toBe(true)

      const primary = requireProcessForHome(harness.processes, leases[0]!.codexHome)
      const work = requireProcessForHome(harness.processes, leases[1]!.codexHome)
      primary.sendServerRequest('approval-primary')
      work.sendServerRequest('approval-work')

      expect(await primary.waitForFrame('approval-primary')).toEqual({
        id: 'approval-primary',
        result: { decision: 'primary' },
      })
      expect(await work.waitForFrame('approval-work')).toEqual({
        id: 'approval-work',
        result: { decision: 'work' },
      })
      expect(observedRequests).toEqual([
        { profileId: 'primary', requestId: 'approval-primary' },
        { profileId: 'work', requestId: 'approval-work' },
      ])
    } finally {
      for (const lease of leases) lease.release()
      await harness.supervisor.dispose()
    }
  })

  test('keeps the default unsupported response when no handler is configured', async () => {
    const harness = createManagedHarness()
    let lease: CodexAppServerProfileLease | undefined

    try {
      lease = await harness.supervisor.getProfileLease({
        id: 'without-handler',
        codexHome: createTempDir('home-without-handler'),
      })
      const process = requireProcessForHome(harness.processes, lease.codexHome)
      process.sendServerRequest('unsupported-request')

      expect(await process.waitForFrame('unsupported-request')).toEqual({
        id: 'unsupported-request',
        error: {
          code: -32601,
          message: 'App-server request is not supported',
        },
      })
    } finally {
      lease?.release()
      await harness.supervisor.dispose()
    }
  })
})

function createManagedHarness(
  createServerRequestHandler?: ManagedCodexServerRequestHandlerFactory,
): {
  supervisor: ReturnType<typeof createManagedCodexAppServer>
  processes: FakeManagedProcess[]
} {
  const processes: FakeManagedProcess[] = []
  const supervisor = createManagedCodexAppServer({
    logRoot: createTempDir('logs'),
    clientInfo: { name: 'proma-test', title: 'Proma Test', version: '0.0.0' },
    resolveBinary: () => '/opt/proma/codex',
    createProcess(spec) {
      const process = new FakeManagedProcess(spec)
      processes.push(process)
      return process
    },
    createServerRequestHandler,
    createStderrLogger: () => ({
      write() {},
      close() {},
    }),
  })
  return { supervisor, processes }
}

function requireProcessForHome(
  processes: readonly FakeManagedProcess[],
  codexHome: string,
): FakeManagedProcess {
  const process = processes.find((candidate) => candidate.codexHome === codexHome)
  if (!process) throw new Error(`Missing fake process for CODEX_HOME ${codexHome}`)
  return process
}

class FakeManagedProcess implements CodexAppServerProcess {
  readonly pid: number
  readonly stdin: PassThrough
  readonly stdout: PassThrough
  readonly stderr: PassThrough
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  readonly childProcess: ChildProcessWithoutNullStreams
  readonly codexHome: string
  readonly frames: Array<Record<string, unknown>> = []
  private readonly child: FakeNodeChildProcess
  private inputBuffer = ''

  constructor(spec: Readonly<CodexAppServerSpawnSpec>) {
    this.codexHome = spec.cwd
    this.child = new FakeNodeChildProcess()
    this.childProcess = this.child.asChildProcess()
    this.pid = this.child.pid
    this.stdin = this.child.stdin
    this.stdout = this.child.stdout
    this.stderr = this.child.stderr
    this.exited = new Promise((resolve) => {
      this.child.once('exit', (code: number | null, signal: NodeJS.Signals | null) => {
        resolve({ code, signal })
      })
    })
    this.stdin.on('data', (chunk: Buffer | string) => this.consumeInput(chunk, spec.cwd))
  }

  terminate(signal: 'SIGTERM'): void {
    this.child.kill(signal)
  }

  killTree(signal: 'SIGKILL'): void {
    this.child.kill(signal)
  }

  sendServerRequest(id: string): void {
    this.stdout.write(`${JSON.stringify({
      id,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'thread-1', turnId: 'turn-1', itemId: 'item-1' },
    })}\n`)
  }

  async waitForFrame(id: string): Promise<Record<string, unknown>> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const frame = this.frames.find((candidate) => candidate.id === id)
      if (frame) return frame
      await new Promise<void>((resolve) => setTimeout(resolve, 1))
    }
    throw new Error(`Timed out waiting for frame ${id}`)
  }

  private consumeInput(chunk: Buffer | string, codexHome: string): void {
    this.inputBuffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk
    while (true) {
      const newline = this.inputBuffer.indexOf('\n')
      if (newline === -1) return
      const line = this.inputBuffer.slice(0, newline)
      this.inputBuffer = this.inputBuffer.slice(newline + 1)
      if (!line) continue
      const frame = JSON.parse(line) as Record<string, unknown>
      this.frames.push(frame)
      if (frame.method === 'initialize' && typeof frame.id === 'number') {
        this.stdout.write(`${JSON.stringify({
          id: frame.id,
          result: {
            userAgent: 'codex-test',
            codexHome,
            platformFamily: 'unix',
            platformOs: 'macos',
          },
        })}\n`)
      }
    }
  }
}

class FakeNodeChildProcess extends EventEmitter {
  readonly pid = nextFakePid++
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  killed = false

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.killed) return false
    this.killed = true
    queueMicrotask(() => this.emit('exit', 0, signal))
    return true
  }

  asChildProcess(): ChildProcessWithoutNullStreams {
    return this as unknown as ChildProcessWithoutNullStreams
  }
}

function createTempDir(label: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), `proma-codex-${label}-`))
  tempDirs.push(directory)
  return directory
}
