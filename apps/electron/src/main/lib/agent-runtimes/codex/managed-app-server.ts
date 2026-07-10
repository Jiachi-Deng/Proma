import {
  AppServerTransport,
  type AppServerRequestHandler,
} from './app-server-transport'
import {
  CodexAppServerSupervisor,
  type CodexAppServerBinaryResolver,
  type CodexAppServerClock,
  type CodexAppServerProcessFactory,
  type CodexAppServerProfile,
  type CodexAppServerTransportFactory,
  type CodexRedactingRotatingLoggerFactory,
} from './app-server-supervisor'
import { resolveVerifiedActiveCodexRuntime } from './artifacts'
import {
  createNodeProcessAdapter,
  requireNodeChildProcess,
} from './node-process-adapter'
import { createCodexRedactingRotatingLoggerFactory } from './redacting-log-sink'
import type { ClientInfo } from './protocol/0.139.0'

/** Main-process-only factory; renderer contracts never receive the profile or handler. */
export type ManagedCodexServerRequestHandlerFactory = (
  profile: Readonly<CodexAppServerProfile>,
) => AppServerRequestHandler | undefined

export interface ManagedCodexAppServerOptions {
  runtimeRoot?: string
  logRoot: string
  clientInfo: Readonly<ClientInfo>
  environment?: Readonly<NodeJS.ProcessEnv>
  resolveBinary?: CodexAppServerBinaryResolver
  createProcess?: CodexAppServerProcessFactory
  createTransport?: CodexAppServerTransportFactory
  createServerRequestHandler?: ManagedCodexServerRequestHandlerFactory
  createStderrLogger?: CodexRedactingRotatingLoggerFactory
  clock?: CodexAppServerClock
  idleTimeoutMs?: number
  gracefulTerminateMs?: number
  forceKillTimeoutMs?: number
  maxCrashes?: number
  crashWindowMs?: number
}

/** Production composition root for the managed Codex app-server process. */
export function createManagedCodexAppServer(
  options: ManagedCodexAppServerOptions,
): CodexAppServerSupervisor {
  if (!options.logRoot?.trim()) throw new TypeError('Codex app-server logRoot is required')
  const resolveBinary = options.resolveBinary ?? (async () => {
    const active = await resolveVerifiedActiveCodexRuntime(options.runtimeRoot)
    return active.entrypointPath
  })
  const createProcess = options.createProcess ?? createNodeProcessAdapter()
  const createTransport = options.createTransport
    ?? createNodeTransportFactory(options.createServerRequestHandler)
  const createStderrLogger = options.createStderrLogger
    ?? createCodexRedactingRotatingLoggerFactory({ rootDir: options.logRoot })

  return new CodexAppServerSupervisor({
    resolveBinary,
    createProcess,
    createTransport,
    createStderrLogger,
    clientInfo: options.clientInfo,
    environment: options.environment,
    clock: options.clock,
    idleTimeoutMs: options.idleTimeoutMs,
    gracefulTerminateMs: options.gracefulTerminateMs,
    forceKillTimeoutMs: options.forceKillTimeoutMs,
    maxCrashes: options.maxCrashes,
    crashWindowMs: options.crashWindowMs,
  })
}

function createNodeTransportFactory(
  createServerRequestHandler?: ManagedCodexServerRequestHandlerFactory,
): CodexAppServerTransportFactory {
  return ({ process, profile }) => new AppServerTransport({
    process: requireNodeChildProcess(process),
    onServerRequest: createServerRequestHandler?.(profile),
  })
}
