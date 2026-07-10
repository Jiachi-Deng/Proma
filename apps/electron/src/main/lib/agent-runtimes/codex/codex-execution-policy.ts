import type { AgentRuntimeCapabilities } from '@proma/shared'
import type { ApprovalsReviewer } from './protocol/0.139.0/v2/ApprovalsReviewer'
import type { AskForApproval } from './protocol/0.139.0/v2/AskForApproval'
import type { SandboxMode } from './protocol/0.139.0/v2/SandboxMode'
import type { SandboxPolicy } from './protocol/0.139.0/v2/SandboxPolicy'

export const CODEX_READ_ONLY_CAPABILITY_SET_VERSION = 'codex-read-only-v1' as const
export const CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION = 'codex-workspace-write-v1' as const
export const CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION = 'codex-workspace-write-v2' as const

export type CodexCapabilitySetVersion =
  | typeof CODEX_READ_ONLY_CAPABILITY_SET_VERSION
  | typeof CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION
  | typeof CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION

export const CODEX_READ_ONLY_CAPABILITIES: Readonly<AgentRuntimeCapabilities> = Object.freeze({
  textStreaming: true,
  reasoning: true,
  usage: true,
  history: true,
  interrupt: true,
  queue: false,
  commandExecution: false,
  fileChanges: false,
  webSearch: false,
  approvals: false,
  requestUserInput: false,
  mcp: false,
  fork: false,
  fileRewind: false,
  automation: false,
  headless: false,
  delegation: false,
  backgroundTasks: false,
})

export const CODEX_WORKSPACE_WRITE_CAPABILITIES: Readonly<AgentRuntimeCapabilities> = Object.freeze({
  ...CODEX_READ_ONLY_CAPABILITIES,
  commandExecution: true,
  fileChanges: true,
  webSearch: true,
  approvals: true,
  requestUserInput: true,
})

export const CODEX_WORKSPACE_WRITE_V2_CAPABILITIES: Readonly<AgentRuntimeCapabilities> = Object.freeze({
  ...CODEX_WORKSPACE_WRITE_CAPABILITIES,
  queue: true,
  mcp: true,
})

export interface CodexExecutionPolicy {
  readonly capabilitySetVersion: CodexCapabilitySetVersion
  readonly capabilities: Readonly<AgentRuntimeCapabilities>
  readonly approvalPolicy: AskForApproval
  readonly approvalsReviewer?: ApprovalsReviewer
  readonly sandboxMode: SandboxMode
  readonly turnSandbox: SandboxPolicy
  readonly hostInteractions: boolean
}

export interface ResolveCodexExecutionPolicyOptions {
  readonly workspaceWriteEnabled: boolean
}

const UNKNOWN_CAPABILITY_SET_ERROR = 'Unsupported Codex capability set version'
const WORKSPACE_WRITE_DISABLED_ERROR = 'Codex workspace-write execution policy is disabled'
const INVALID_POLICY_OPTIONS_ERROR = 'Invalid Codex execution policy options'

function createReadOnlyTurnSandbox(): SandboxPolicy {
  return Object.freeze({
    type: 'readOnly',
    networkAccess: false,
  })
}

function createWorkspaceWriteTurnSandbox(): SandboxPolicy {
  const writableRoots: string[] = []
  Object.freeze(writableRoots)

  return Object.freeze({
    type: 'workspaceWrite',
    writableRoots,
    networkAccess: false,
    excludeTmpdirEnvVar: true,
    excludeSlashTmp: true,
  })
}

function createReadOnlyPolicy(): Readonly<CodexExecutionPolicy> {
  return Object.freeze({
    capabilitySetVersion: CODEX_READ_ONLY_CAPABILITY_SET_VERSION,
    capabilities: CODEX_READ_ONLY_CAPABILITIES,
    approvalPolicy: 'never',
    sandboxMode: 'read-only',
    turnSandbox: createReadOnlyTurnSandbox(),
    hostInteractions: false,
  })
}

function createWorkspaceWritePolicy(
  capabilitySetVersion: typeof CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION
    | typeof CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION,
  capabilities: Readonly<AgentRuntimeCapabilities>,
): Readonly<CodexExecutionPolicy> {
  return Object.freeze({
    capabilitySetVersion,
    capabilities,
    approvalPolicy: 'on-request',
    approvalsReviewer: 'user',
    sandboxMode: 'workspace-write',
    turnSandbox: createWorkspaceWriteTurnSandbox(),
    hostInteractions: true,
  })
}

export function resolveCodexExecutionPolicy(
  capabilitySetVersion: string,
  options: ResolveCodexExecutionPolicyOptions,
): Readonly<CodexExecutionPolicy> {
  if (typeof options !== 'object'
    || options === null
    || Array.isArray(options)
    || typeof options.workspaceWriteEnabled !== 'boolean') {
    throw new TypeError(INVALID_POLICY_OPTIONS_ERROR)
  }

  if (capabilitySetVersion === CODEX_READ_ONLY_CAPABILITY_SET_VERSION) {
    return createReadOnlyPolicy()
  }

  if (capabilitySetVersion === CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION) {
    if (!options.workspaceWriteEnabled) {
      throw new Error(WORKSPACE_WRITE_DISABLED_ERROR)
    }
    return createWorkspaceWritePolicy(
      CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
      CODEX_WORKSPACE_WRITE_CAPABILITIES,
    )
  }

  if (capabilitySetVersion === CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION) {
    if (!options.workspaceWriteEnabled) {
      throw new Error(WORKSPACE_WRITE_DISABLED_ERROR)
    }
    return createWorkspaceWritePolicy(
      CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION,
      CODEX_WORKSPACE_WRITE_V2_CAPABILITIES,
    )
  }

  throw new Error(UNKNOWN_CAPABILITY_SET_ERROR)
}
