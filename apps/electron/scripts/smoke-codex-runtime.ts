#!/usr/bin/env bun

import { resolveVerifiedActiveCodexRuntime } from '../src/main/lib/agent-runtimes/codex/artifacts'
import { CodexAuthCoordinator } from '../src/main/lib/agent-runtimes/codex/auth-coordinator'
import { createManagedCodexAppServer } from '../src/main/lib/agent-runtimes/codex/managed-app-server'
import {
  createNodeProcessAdapter,
  type NodeCodexAppServerProcess,
} from '../src/main/lib/agent-runtimes/codex/node-process-adapter'
import { CodexProfileStore } from '../src/main/lib/agent-runtimes/codex/profile-store'

interface CliOptions {
  runtimeRoot: string
  profileRoot: string
  logRoot: string
  iterations: number
  oauthStartCancel: boolean
}

interface OAuthSmokeResult {
  authProtocol: string
  authHost: string
  cancelStatus: string
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  const active = await resolveVerifiedActiveCodexRuntime(options.runtimeRoot)
  const profileStore = new CodexProfileStore({ rootDir: options.profileRoot })
  const profile = await profileStore.getOrCreateDefault()
  const runtimeProfile = await profileStore.getRuntimeProfile(profile.id)
  const spawned: NodeCodexAppServerProcess[] = []
  const spawnProcess = createNodeProcessAdapter()
  const supervisor = createManagedCodexAppServer({
    runtimeRoot: options.runtimeRoot,
    logRoot: options.logRoot,
    clientInfo: {
      name: 'proma-runtime-smoke',
      title: 'Proma Runtime Smoke',
      version: '0.0.0',
    },
    createProcess(spec) {
      const processHandle = spawnProcess(spec)
      spawned.push(processHandle)
      return processHandle
    },
  })
  let oauthResult: OAuthSmokeResult | null = null

  try {
    for (let iteration = 1; iteration <= options.iterations; iteration += 1) {
      const lease = await supervisor.getProfileLease(runtimeProfile)
      try {
        const account = await lease.transport.request<unknown>('account/read', {
          refreshToken: false,
        })
        if (typeof account !== 'object' || account === null) {
          throw new Error(`Codex account/read returned an invalid response at iteration ${iteration}`)
        }
        if (options.oauthStartCancel && iteration === 1) {
          const coordinator = new CodexAuthCoordinator(lease.transport)
          try {
            const login = await coordinator.startChatgptLogin()
            const authUrl = new URL(login.authUrl)
            oauthResult = {
              authProtocol: authUrl.protocol,
              authHost: authUrl.host,
              cancelStatus: await coordinator.cancelLogin(login.loginId),
            }
          } finally {
            coordinator.dispose()
          }
        }
      } finally {
        lease.release()
      }
      await supervisor.terminateProfile(profile.id)
      const processHandle = spawned.at(-1)
      if (!processHandle) throw new Error(`No Codex process was recorded at iteration ${iteration}`)
      await processHandle.exited.catch(() => undefined)
      if (processHandle.pid && isProcessAlive(processHandle.pid)) {
        throw new Error(`Codex process ${processHandle.pid} survived iteration ${iteration}`)
      }
    }
  } finally {
    await supervisor.dispose()
  }

  const survivingPids = spawned
    .map((processHandle) => processHandle.pid)
    .filter((pid): pid is number => pid !== undefined && isProcessAlive(pid))
  if (survivingPids.length > 0) {
    throw new Error(`Codex smoke left orphan processes: ${survivingPids.join(', ')}`)
  }
  console.log(JSON.stringify({
    schemaVersion: 'codex-runtime-smoke-result-v1',
    runtimeVersion: active.runtimeVersion,
    protocolVersion: active.protocolVersion,
    profileId: profile.id,
    iterations: options.iterations,
    spawnedProcesses: spawned.length,
    orphanProcesses: 0,
    oauthStartCancel: oauthResult,
  }, null, 2))
}

function parseArgs(args: string[]): CliOptions {
  const values = new Map<string, string>()
  const valueOptions = new Set(['runtime-root', 'profile-root', 'log-root', 'iterations'])
  const flagOptions = new Set(['oauth-start-cancel'])
  let oauthStartCancel = false
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (!argument?.startsWith('--')) throw new Error(`Unknown argument: ${String(argument)}`)
    const key = argument.slice(2)
    if (flagOptions.has(key)) {
      if (oauthStartCancel) throw new Error(`--${key} must be provided once`)
      oauthStartCancel = true
      continue
    }
    if (!valueOptions.has(key)) throw new Error(`Unknown argument: --${key}`)
    if (values.has(key)) throw new Error(`--${key} must be provided once`)
    const value = args[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`Missing value for --${key}`)
    values.set(key, value)
    index += 1
  }
  const iterations = Number(values.get('iterations') ?? '20')
  if (!Number.isSafeInteger(iterations) || iterations < 1 || iterations > 100) {
    throw new Error('--iterations must be an integer between 1 and 100')
  }
  return {
    runtimeRoot: requireOption(values, 'runtime-root'),
    profileRoot: requireOption(values, 'profile-root'),
    logRoot: requireOption(values, 'log-root'),
    iterations,
    oauthStartCancel,
  }
}

function requireOption(values: Map<string, string>, key: string): string {
  const value = values.get(key)?.trim()
  if (!value) throw new Error(`--${key} is required`)
  return value
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return !(typeof error === 'object'
      && error !== null
      && 'code' in error
      && error.code === 'ESRCH')
  }
}

await main()
