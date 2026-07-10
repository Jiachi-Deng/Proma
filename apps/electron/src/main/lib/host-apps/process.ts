import { spawn, type ChildProcessByStdio } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { Readable } from 'node:stream'
import { redactHostAppLogText } from './security'

export interface HostAppProcessSpec {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  logPath: string
  onStdoutLine?: (line: string) => void
  onStderrLine?: (line: string) => void
}

export interface HostAppProcessHandle {
  child: HostAppChildProcess
  logPath: string
  startedAt: string
  stop: (timeoutMs?: number) => Promise<{ exitCode?: number }>
}

type HostAppChildProcess = ChildProcessByStdio<null, Readable, Readable>

export async function startHostAppProcess(spec: HostAppProcessSpec): Promise<HostAppProcessHandle> {
  fs.mkdirSync(path.dirname(spec.logPath), { recursive: true })
  if (fs.existsSync(spec.logPath) && fs.lstatSync(spec.logPath).isSymbolicLink()) {
    throw new Error(`Host App 日志路径不能是符号链接: ${spec.logPath}`)
  }

  const logStream = fs.createWriteStream(spec.logPath, { flags: 'a' })
  const startedAt = new Date().toISOString()

  logStream.write(redactHostAppLogText(`[${startedAt}] 启动命令: ${spec.command} ${spec.args.join(' ')}\n`))

  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

  pipeProcessOutput(child.stdout, logStream, spec.onStdoutLine)
  pipeProcessOutput(child.stderr, logStream, spec.onStderrLine)
  child.once('exit', (code, signal) => {
    logStream.write(`[${new Date().toISOString()}] 进程退出: code=${code ?? 'null'} signal=${signal ?? 'null'}\n`)
    logStream.end()
  })

  return {
    child,
    logPath: spec.logPath,
    startedAt,
    stop: async (timeoutMs = 5000) => stopChildProcess(child, timeoutMs),
  }
}

function pipeProcessOutput(
  stream: NodeJS.ReadableStream,
  logStream: fs.WriteStream,
  onLine?: (line: string) => void,
): void {
  let buffer = ''

  stream.on('data', (chunk: Buffer | string) => {
    const text = chunk.toString()
    logStream.write(redactHostAppLogText(text))

    if (!onLine) return
    buffer += text
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''

    for (const line of lines) {
      if (line.trim().length > 0) onLine(line)
    }
  })

  stream.once('end', () => {
    if (onLine && buffer.trim().length > 0) onLine(buffer)
  })
}

async function stopChildProcess(
  child: HostAppChildProcess,
  timeoutMs: number,
): Promise<{ exitCode?: number }> {
  if (child.exitCode !== null) {
    return { exitCode: child.exitCode }
  }

  return await new Promise((resolve) => {
    let settled = false
    const finish = (exitCode?: number) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ exitCode })
    }

    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      finish(child.exitCode ?? undefined)
    }, timeoutMs)

    child.once('exit', (code) => finish(code ?? undefined))
    child.kill('SIGTERM')
  })
}
