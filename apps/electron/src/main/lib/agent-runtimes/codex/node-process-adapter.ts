import {
  spawn as nodeSpawn,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process'
import type {
  CodexAppServerProcess,
  CodexAppServerProcessExit,
  CodexAppServerProcessFactory,
} from './app-server-supervisor'

export interface NodeCodexAppServerProcess extends CodexAppServerProcess {
  readonly childProcess: ChildProcessWithoutNullStreams
}

export type NodeProcessAdapter = (
  spec: Parameters<CodexAppServerProcessFactory>[0],
) => NodeCodexAppServerProcess

export interface NodeProcessSpawnOptions {
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly shell: false
  readonly stdio: readonly ['pipe', 'pipe', 'pipe']
  readonly detached: true
}

export type NodeProcessSpawn = (
  command: string,
  args: readonly string[],
  options: Readonly<NodeProcessSpawnOptions>,
) => ChildProcessWithoutNullStreams

export type NodeProcessKill = (
  pid: number,
  signal: NodeJS.Signals,
) => boolean

export interface NodeProcessAdapterDependencies {
  spawn?: NodeProcessSpawn
  kill?: NodeProcessKill
}

const defaultSpawn: NodeProcessSpawn = (command, args, options) => nodeSpawn(
  command,
  args,
  {
    cwd: options.cwd,
    env: options.env,
    shell: options.shell,
    stdio: [...options.stdio],
    detached: options.detached,
  },
)

const defaultKill: NodeProcessKill = (pid, signal) => process.kill(pid, signal)

/** Creates macOS-first Node process handles for the Codex app-server supervisor. */
export function createNodeProcessAdapter(
  dependencies: Readonly<NodeProcessAdapterDependencies> = {},
): NodeProcessAdapter {
  const spawnProcess = dependencies.spawn ?? defaultSpawn
  const killProcess = dependencies.kill ?? defaultKill

  return (spec) => {
    const child = spawnProcess(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      shell: spec.shell,
      stdio: spec.stdio,
      detached: true,
    })

    let processSettled = false
    let terminateRequested = false
    let treeKillRequested = false
    const exited = observeExit(child, () => {
      processSettled = true
    })

    const processHandle: NodeCodexAppServerProcess = {
      childProcess: child,
      pid: child.pid,
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      exited,
      terminate(signal) {
        if (processSettled || terminateRequested || treeKillRequested) return
        terminateRequested = true

        try {
          child.kill(signal)
        } catch (error) {
          if (isNoSuchProcessError(error)) return
          terminateRequested = false
          throw error
        }
      },
      killTree(signal) {
        if (treeKillRequested) return
        treeKillRequested = true

        try {
          if (isPositivePid(child.pid)) {
            // detached makes the child the process-group leader on macOS/POSIX.
            killProcess(-child.pid, signal)
          } else if (!processSettled) {
            child.kill(signal)
          }
        } catch (error) {
          if (isNoSuchProcessError(error)) return
          treeKillRequested = false
          throw error
        }
      },
    }

    return Object.freeze(processHandle)
  }
}

export function requireNodeChildProcess(
  processHandle: CodexAppServerProcess,
): ChildProcessWithoutNullStreams {
  const candidate = processHandle as Partial<NodeCodexAppServerProcess>
  if (!candidate.childProcess
    || candidate.childProcess.stdin !== processHandle.stdin
    || candidate.childProcess.stdout !== processHandle.stdout
    || candidate.childProcess.stderr !== processHandle.stderr) {
    throw new TypeError('Codex process handle is not backed by a Node child process')
  }
  return candidate.childProcess
}

function observeExit(
  child: ChildProcessWithoutNullStreams,
  onSettled: () => void,
): Promise<CodexAppServerProcessExit> {
  return new Promise((resolve, reject) => {
    let settled = false

    const cleanup = () => {
      child.off('exit', onExit)
      child.off('error', onError)
    }
    const settle = (complete: () => void) => {
      if (settled) return
      settled = true
      cleanup()
      onSettled()
      complete()
    }
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      settle(() => resolve(Object.freeze({ code, signal })))
    }
    const onError = (error: Error) => {
      settle(() => reject(error))
    }

    child.once('exit', onExit)
    child.once('error', onError)
  })
}

function isPositivePid(pid: number | undefined): pid is number {
  return Number.isSafeInteger(pid) && pid !== undefined && pid > 0
}

function isNoSuchProcessError(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'code' in error
    && error.code === 'ESRCH'
}
