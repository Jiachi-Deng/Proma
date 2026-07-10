import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'

import {
  isAgentRuntimeBinding,
  isHostAgentPathId,
  type AgentRuntimeBinding,
  type AgentSendInput,
} from '@proma/shared'

export const HOST_RUNTIME_SESSION_LIMITS = Object.freeze({
  maxSessions: 128,
  maxModelIdLength: 256,
  maxPathBytes: 4_096,
})

export interface RegisterHostRuntimeSessionInput {
  readonly sessionId: string
  readonly grantId: string
  readonly moduleId: string
  readonly lifecycleId: string
  readonly workspaceRoot: string
  readonly modelId: string
  readonly binding: AgentRuntimeBinding
}

export interface HostRuntimeSessionRecord {
  readonly sessionId: string
  readonly grantId: string
  readonly moduleId: string
  readonly lifecycleId: string
  readonly workspaceRoot: string
  readonly modelId: string
  readonly binding: AgentRuntimeBinding
}

export interface HostRuntimeRunConfig {
  readonly cwd: string
  readonly model: string
  readonly mcpServers: Readonly<Record<string, never>>
}

/** Main-process-only ownership for ephemeral module Runtime sessions. */
export class HostRuntimeSessionRegistry {
  private readonly sessions = new Map<string, HostRuntimeSessionRecord>()
  private disposed = false

  async register(input: RegisterHostRuntimeSessionInput): Promise<HostRuntimeSessionRecord> {
    this.assertActive()
    const snapshot = snapshotRegistration(input)
    if (this.sessions.has(snapshot.sessionId)) {
      throw new Error('Host Runtime session already exists')
    }
    if (this.sessions.size >= HOST_RUNTIME_SESSION_LIMITS.maxSessions) {
      throw new Error('Host Runtime session limit exceeded')
    }

    const workspaceRoot = await canonicalizeWorkspaceRoot(snapshot.workspaceRoot)
    this.assertActive()
    if (this.sessions.has(snapshot.sessionId)) {
      throw new Error('Host Runtime session already exists')
    }
    if (this.sessions.size >= HOST_RUNTIME_SESSION_LIMITS.maxSessions) {
      throw new Error('Host Runtime session limit exceeded')
    }

    const record = freezeRecord({ ...snapshot, workspaceRoot })
    this.sessions.set(record.sessionId, record)
    return record
  }

  get(sessionId: string): HostRuntimeSessionRecord | undefined {
    this.assertActive()
    return this.sessions.get(validateId(sessionId, 'session ID'))
  }

  require(sessionId: string): HostRuntimeSessionRecord {
    const record = this.get(sessionId)
    if (!record) throw new Error('Host Runtime session does not exist')
    return record
  }

  bindingFor(sessionId: string): AgentRuntimeBinding {
    return this.require(sessionId).binding
  }

  attachProviderSessionBinding(
    sessionId: string,
    candidate: AgentRuntimeBinding,
  ): AgentRuntimeBinding {
    const record = this.require(sessionId)
    const binding = snapshotBinding(candidate, true)
    if (!sameRuntimeIdentity(record.binding, binding)) {
      throw new Error('Host Runtime binding identity changed')
    }

    const existingProviderSessionId = record.binding.providerSessionId
    if (existingProviderSessionId !== undefined) {
      if (existingProviderSessionId !== binding.providerSessionId) {
        throw new Error('Host Runtime provider session is already bound')
      }
      return record.binding
    }

    const updated = freezeRecord({ ...record, binding })
    this.sessions.set(sessionId, updated)
    return updated.binding
  }

  resolveRunConfig(input: AgentSendInput): HostRuntimeRunConfig {
    const record = this.require(input.sessionId)
    if (input.modelId !== undefined && input.modelId !== record.modelId) {
      throw new Error('Host Runtime model does not match its session binding')
    }
    if (
      input.workspaceId !== undefined
      || input.additionalDirectories !== undefined
      || input.customMcpServers !== undefined
      || input.permissionModeOverride !== undefined
      || input.mentionedSkills !== undefined
      || input.mentionedMcpServers !== undefined
      || input.mentionedSessionIds !== undefined
      || input.automationContext !== undefined
      || (input.triggeredBy !== undefined && input.triggeredBy !== 'user')
    ) {
      throw new Error('Host Runtime input contains unsupported privileged fields')
    }

    return Object.freeze({
      cwd: record.workspaceRoot,
      model: record.modelId,
      // Host modules do not inherit Proma workspace MCP configuration.
      mcpServers: Object.freeze({}),
    })
  }

  remove(sessionId: string): HostRuntimeSessionRecord | undefined {
    this.assertActive()
    const id = validateId(sessionId, 'session ID')
    const record = this.sessions.get(id)
    if (record) this.sessions.delete(id)
    return record
  }

  removeLifecycle(lifecycleId: string): readonly HostRuntimeSessionRecord[] {
    this.assertActive()
    const owner = validateId(lifecycleId, 'lifecycle ID')
    const removed: HostRuntimeSessionRecord[] = []
    for (const [sessionId, record] of this.sessions) {
      if (record.lifecycleId !== owner) continue
      this.sessions.delete(sessionId)
      removed.push(record)
    }
    return Object.freeze(removed)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.sessions.clear()
  }

  private assertActive(): void {
    if (this.disposed) throw new Error('Host Runtime session registry is disposed')
  }
}

function snapshotRegistration(
  input: RegisterHostRuntimeSessionInput,
): RegisterHostRuntimeSessionInput {
  if (!input || typeof input !== 'object') {
    throw new Error('Invalid Host Runtime session registration')
  }
  const binding = snapshotBinding(input.binding, false)
  return Object.freeze({
    sessionId: validateId(input.sessionId, 'session ID'),
    grantId: validateId(input.grantId, 'grant ID'),
    moduleId: validateId(input.moduleId, 'module ID'),
    lifecycleId: validateId(input.lifecycleId, 'lifecycle ID'),
    workspaceRoot: validateWorkspacePath(input.workspaceRoot),
    modelId: validateModelId(input.modelId),
    binding,
  })
}

function snapshotBinding(
  candidate: AgentRuntimeBinding,
  requireProviderSessionId: boolean,
): AgentRuntimeBinding {
  if (!isAgentRuntimeBinding(candidate) || candidate.kind !== 'codex-app-server') {
    throw new Error('Host Runtime requires a valid Codex binding')
  }
  if (requireProviderSessionId !== (candidate.providerSessionId !== undefined)) {
    throw new Error(requireProviderSessionId
      ? 'Host Runtime provider session binding is missing'
      : 'New Host Runtime sessions cannot reuse a provider session')
  }
  return Object.freeze({ ...candidate })
}

function freezeRecord(input: HostRuntimeSessionRecord): HostRuntimeSessionRecord {
  return Object.freeze({
    ...input,
    binding: Object.freeze({ ...input.binding }),
  })
}

function validateId(value: string, label: string): string {
  if (!isHostAgentPathId(value)) throw new Error(`Invalid Host Runtime ${label}`)
  return value
}

function validateModelId(value: string): string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > HOST_RUNTIME_SESSION_LIMITS.maxModelIdLength
    || value !== value.trim()
    || /[\s\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new Error('Invalid Host Runtime model ID')
  }
  return value
}

function validateWorkspacePath(value: string): string {
  if (
    typeof value !== 'string'
    || !path.isAbsolute(value)
    || value !== path.resolve(value)
    || Buffer.byteLength(value, 'utf8') > HOST_RUNTIME_SESSION_LIMITS.maxPathBytes
  ) {
    throw new Error('Invalid Host Runtime workspace root')
  }
  return value
}

async function canonicalizeWorkspaceRoot(workspaceRoot: string): Promise<string> {
  const before = await lstat(workspaceRoot)
  if (before.isSymbolicLink() || !before.isDirectory()) {
    throw new Error('Host Runtime workspace must be a real directory')
  }
  const canonical = await realpath(workspaceRoot)
  const after = await lstat(canonical)
  if (
    canonical !== workspaceRoot
    || !after.isDirectory()
    || before.dev !== after.dev
    || before.ino !== after.ino
  ) {
    throw new Error('Host Runtime workspace identity changed')
  }
  return canonical
}

function sameRuntimeIdentity(left: AgentRuntimeBinding, right: AgentRuntimeBinding): boolean {
  return left.schemaVersion === right.schemaVersion
    && left.kind === right.kind
    && left.profileId === right.profileId
    && left.binaryVersion === right.binaryVersion
    && left.protocolVersion === right.protocolVersion
    && left.adapterVersion === right.adapterVersion
    && left.capabilitySetVersion === right.capabilitySetVersion
    && left.boundAt === right.boundAt
}
