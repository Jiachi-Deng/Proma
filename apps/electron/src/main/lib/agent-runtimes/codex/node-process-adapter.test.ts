import { describe, expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type {
  CodexAppServerSpawnSpec,
} from './app-server-supervisor'
import {
  createNodeProcessAdapter,
  requireNodeChildProcess,
  type NodeCodexAppServerProcess,
  type NodeProcessKill,
  type NodeProcessSpawn,
  type NodeProcessSpawnOptions,
} from './node-process-adapter'

interface SpawnCall {
  command: string
  args: readonly string[]
  options: Readonly<NodeProcessSpawnOptions>
}

interface KillCall {
  pid: number
  signal: NodeJS.Signals
}

interface HarnessOptions {
  pid?: number
  killError?: NodeJS.ErrnoException
  childKillError?: NodeJS.ErrnoException
}

interface Harness {
  child: FakeChildProcess
  spawnCalls: SpawnCall[]
  killCalls: KillCall[]
  createProcess(overrides?: Partial<CodexAppServerSpawnSpec>): NodeCodexAppServerProcess
}

describe('NodeProcessAdapter', () => {
  test('passes command and argv directly without a shell', () => {
    const harness = createHarness()
    const args = [
      'app-server',
      '--listen',
      'stdio://',
      'literal space',
      '$(must-not-expand)',
      'semi;colon',
    ]

    harness.createProcess({
      command: '/Applications/Proma Runtime/bin/codex',
      args,
    })

    expect(harness.spawnCalls).toHaveLength(1)
    const call = harness.spawnCalls[0]!
    expect(call.command).toBe('/Applications/Proma Runtime/bin/codex')
    expect(call.args).toBe(args)
    expect(call.args).toEqual(args)
    expect(call.options.shell).toBe(false)
  })

  test('uses only the supplied environment and preserves cwd and stdio', () => {
    const harness = createHarness()
    const env = Object.freeze({
      CODEX_HOME: '/tmp/codex-profile',
      PATH: '/safe/bin',
    })
    const stdio = ['pipe', 'pipe', 'pipe'] as const
    const processHandle = harness.createProcess({
      cwd: '/tmp/codex-profile',
      env,
      stdio,
    })

    const call = harness.spawnCalls[0]!
    expect(call.options.env).toBe(env)
    expect(call.options.env).toEqual({
      CODEX_HOME: '/tmp/codex-profile',
      PATH: '/safe/bin',
    })
    expect(call.options.env).not.toHaveProperty('OPENAI_API_KEY')
    expect(call.options.cwd).toBe('/tmp/codex-profile')
    expect(call.options.stdio).toBe(stdio)
    expect(call.options.stdio).toEqual(['pipe', 'pipe', 'pipe'])
    expect(call.options.detached).toBe(true)
    expect(processHandle.pid).toBe(harness.child.pid)
    expect(processHandle.stdin).toBe(harness.child.stdin)
    expect(processHandle.stdout).toBe(harness.child.stdout)
    expect(processHandle.stderr).toBe(harness.child.stderr)
    expect(processHandle.childProcess).toBe(harness.child.asChildProcess())
  })

  test('sends one graceful SIGTERM to the process leader', async () => {
    const harness = createHarness()
    const processHandle = harness.createProcess()

    processHandle.terminate('SIGTERM')
    processHandle.terminate('SIGTERM')

    expect(harness.child.killCalls).toEqual(['SIGTERM'])
    expect(harness.killCalls).toEqual([])

    harness.child.exit(0, 'SIGTERM')
    await expect(processHandle.exited).resolves.toEqual({
      code: 0,
      signal: 'SIGTERM',
    })

    processHandle.terminate('SIGTERM')
    expect(harness.child.killCalls).toEqual(['SIGTERM'])
  })

  test('sends one forced SIGKILL to the entire detached process group', () => {
    const harness = createHarness({ pid: 4321 })
    const processHandle = harness.createProcess()

    processHandle.terminate('SIGTERM')
    processHandle.killTree('SIGKILL')
    processHandle.killTree('SIGKILL')

    expect(harness.child.killCalls).toEqual(['SIGTERM'])
    expect(harness.killCalls).toEqual([
      { pid: -4321, signal: 'SIGKILL' },
    ])
  })

  test('can kill a surviving process group after its leader exits', async () => {
    const harness = createHarness({ pid: 9876 })
    const processHandle = harness.createProcess()

    harness.child.exit(0, null)
    await processHandle.exited
    processHandle.killTree('SIGKILL')

    expect(harness.killCalls).toEqual([
      { pid: -9876, signal: 'SIGKILL' },
    ])
  })

  test('treats ESRCH as an idempotent successful tree termination', () => {
    const harness = createHarness({
      pid: 5555,
      killError: errnoError('ESRCH'),
    })
    const processHandle = harness.createProcess()

    expect(() => processHandle.killTree('SIGKILL')).not.toThrow()
    expect(() => processHandle.killTree('SIGKILL')).not.toThrow()
    expect(harness.killCalls).toEqual([
      { pid: -5555, signal: 'SIGKILL' },
    ])
  })

  test('treats ESRCH as an idempotent successful graceful termination', () => {
    const harness = createHarness({
      childKillError: errnoError('ESRCH'),
    })
    const processHandle = harness.createProcess()

    expect(() => processHandle.terminate('SIGTERM')).not.toThrow()
    expect(() => processHandle.terminate('SIGTERM')).not.toThrow()
    expect(harness.child.killCalls).toEqual(['SIGTERM'])
  })

  test('rethrows non-ESRCH process-group signal failures', () => {
    const failure = errnoError('EPERM')
    const harness = createHarness({ pid: 7777, killError: failure })
    const processHandle = harness.createProcess()

    expect(() => processHandle.killTree('SIGKILL')).toThrow(failure)
    expect(harness.killCalls).toEqual([
      { pid: -7777, signal: 'SIGKILL' },
    ])
  })

  test('falls back to signaling the leader when no safe process-group pid exists', () => {
    const harness = createHarness({ pid: undefined })
    const processHandle = harness.createProcess()

    processHandle.killTree('SIGKILL')
    processHandle.killTree('SIGKILL')

    expect(harness.killCalls).toEqual([])
    expect(harness.child.killCalls).toEqual(['SIGKILL'])
  })

  test('never targets the current process group when the child pid is zero', () => {
    const harness = createHarness({ pid: 0 })
    const processHandle = harness.createProcess()

    processHandle.killTree('SIGKILL')

    expect(harness.killCalls).toEqual([])
    expect(harness.child.killCalls).toEqual(['SIGKILL'])
  })

  test('resolves exited from the child exit event and removes terminal listeners', async () => {
    const harness = createHarness()
    const processHandle = harness.createProcess()

    harness.child.exit(143, null)

    await expect(processHandle.exited).resolves.toEqual({
      code: 143,
      signal: null,
    })
    expect(harness.child.listenerCount('exit')).toBe(0)
    expect(harness.child.listenerCount('error')).toBe(0)
  })

  test('rejects exited with the original child error even if exit follows', async () => {
    const harness = createHarness()
    const processHandle = harness.createProcess()
    const failure = new Error('spawn failed')

    harness.child.fail(failure)
    harness.child.exit(null, null)

    await expect(processHandle.exited).rejects.toBe(failure)
    expect(harness.child.listenerCount('exit')).toBe(0)
    expect(harness.child.listenerCount('error')).toBe(0)
  })

  test('forwards synchronous spawn failures unchanged', () => {
    const failure = new Error('invalid executable')
    const createProcess = createNodeProcessAdapter({
      spawn() {
        throw failure
      },
    })

    expect(() => createProcess(createSpawnSpec())).toThrow(failure)
  })

  test('exposes the exact Node child only through the checked composition helper', () => {
    const harness = createHarness()
    const processHandle = harness.createProcess()

    expect(requireNodeChildProcess(processHandle)).toBe(harness.child.asChildProcess())
    expect(() => requireNodeChildProcess({
      ...processHandle,
      stdin: new PassThrough(),
    })).toThrow('not backed by a Node child process')
  })
})

function createHarness(options: HarnessOptions = {}): Harness {
  const spawnCalls: SpawnCall[] = []
  const killCalls: KillCall[] = []
  const child = new FakeChildProcess(
    Object.prototype.hasOwnProperty.call(options, 'pid') ? options.pid : 1234,
    options.childKillError,
  )

  const spawn: NodeProcessSpawn = (command, args, spawnOptions) => {
    spawnCalls.push({ command, args, options: spawnOptions })
    return child.asChildProcess()
  }
  const kill: NodeProcessKill = (pid, signal) => {
    killCalls.push({ pid, signal })
    if (options.killError) throw options.killError
    return true
  }
  const createProcessFromSpec = createNodeProcessAdapter({ spawn, kill })

  return {
    child,
    spawnCalls,
    killCalls,
    createProcess(overrides = {}) {
      return createProcessFromSpec(createSpawnSpec(overrides))
    },
  }
}

function createSpawnSpec(
  overrides: Partial<CodexAppServerSpawnSpec> = {},
): CodexAppServerSpawnSpec {
  return {
    command: overrides.command ?? '/opt/proma/codex',
    args: overrides.args ?? ['app-server', '--listen', 'stdio://'],
    cwd: overrides.cwd ?? '/tmp/codex-profile',
    env: overrides.env ?? { CODEX_HOME: '/tmp/codex-profile', PATH: '/usr/bin' },
    shell: false,
    stdio: overrides.stdio ?? ['pipe', 'pipe', 'pipe'] as const,
  }
}

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code })
}

class FakeChildProcess extends EventEmitter {
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly killCalls: NodeJS.Signals[] = []

  constructor(
    readonly pid: number | undefined,
    private readonly killError?: NodeJS.ErrnoException,
  ) {
    super()
  }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.killCalls.push(signal)
    if (this.killError) throw this.killError
    return true
  }

  exit(code: number | null, signal: NodeJS.Signals | null): void {
    this.emit('exit', code, signal)
  }

  fail(error: Error): void {
    this.emit('error', error)
  }

  asChildProcess(): ReturnType<NodeProcessSpawn> {
    return this as unknown as ReturnType<NodeProcessSpawn>
  }
}
