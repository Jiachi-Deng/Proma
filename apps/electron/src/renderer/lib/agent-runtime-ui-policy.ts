import {
  isAgentRuntimeBinding,
  type AgentRuntimeBinding,
} from '@proma/shared'

export interface AgentRuntimeUiPolicy {
  readonly runtimeExecutionChannelId: string | null
  readonly runtimeModelLabel: string | null
  readonly activeQueueMode: 'interrupt' | 'steer' | null
  readonly includePermissionModeOverride: boolean
  readonly showPermissionModeSelector: boolean
  readonly canQueueWhileStreaming: boolean
  readonly canFork: boolean
  readonly canRewind: boolean
  readonly canUseAdditionalDirectories: boolean
  readonly canAttachFiles: boolean
  readonly canMentionSkills: boolean
  readonly canMentionMcp: boolean
  readonly canMentionSessions: boolean
  readonly canCompact: boolean
  readonly showClaudeThinkingControl: boolean
  readonly showClaudeInteractionBanners: boolean
}

const CLAUDE_RUNTIME_UI_POLICY: AgentRuntimeUiPolicy = Object.freeze({
  runtimeExecutionChannelId: null,
  runtimeModelLabel: null,
  activeQueueMode: 'interrupt',
  includePermissionModeOverride: true,
  showPermissionModeSelector: true,
  canQueueWhileStreaming: true,
  canFork: true,
  canRewind: true,
  canUseAdditionalDirectories: true,
  canAttachFiles: true,
  canMentionSkills: true,
  canMentionMcp: true,
  canMentionSessions: true,
  canCompact: true,
  showClaudeThinkingControl: true,
  showClaudeInteractionBanners: true,
})

const CODEX_RUNTIME_UI_POLICY: AgentRuntimeUiPolicy = Object.freeze({
  runtimeExecutionChannelId: 'codex-app-server',
  runtimeModelLabel: 'Codex 默认模型',
  activeQueueMode: null,
  includePermissionModeOverride: false,
  showPermissionModeSelector: false,
  canQueueWhileStreaming: false,
  canFork: false,
  canRewind: false,
  canUseAdditionalDirectories: false,
  canAttachFiles: false,
  canMentionSkills: false,
  canMentionMcp: false,
  canMentionSessions: false,
  canCompact: false,
  showClaudeThinkingControl: false,
  showClaudeInteractionBanners: false,
})

const CODEX_PHASE_4B_RUNTIME_UI_POLICY: AgentRuntimeUiPolicy = Object.freeze({
  ...CODEX_RUNTIME_UI_POLICY,
  activeQueueMode: 'steer',
  canQueueWhileStreaming: true,
})

const RESTRICTED_RUNTIME_UI_POLICY: AgentRuntimeUiPolicy = Object.freeze({
  runtimeExecutionChannelId: null,
  runtimeModelLabel: null,
  activeQueueMode: null,
  includePermissionModeOverride: false,
  showPermissionModeSelector: false,
  canQueueWhileStreaming: false,
  canFork: false,
  canRewind: false,
  canUseAdditionalDirectories: false,
  canAttachFiles: false,
  canMentionSkills: false,
  canMentionMcp: false,
  canMentionSessions: false,
  canCompact: false,
  showClaudeThinkingControl: false,
  showClaudeInteractionBanners: false,
})

/** Resolve renderer controls from the persisted runtime identity, never model metadata. */
export function resolveAgentRuntimeUiPolicy(
  binding: AgentRuntimeBinding | undefined,
): AgentRuntimeUiPolicy {
  // Sessions created before runtime bindings existed retain the Claude UI contract.
  if (binding === undefined) return CLAUDE_RUNTIME_UI_POLICY

  if (!isAgentRuntimeBinding(binding)) {
    // Keep the renderer usable without exposing controls or execution metadata.
    // The main process remains authoritative and rejects malformed bindings.
    return RESTRICTED_RUNTIME_UI_POLICY
  }

  switch (binding.kind) {
    case 'claude-sdk':
      return CLAUDE_RUNTIME_UI_POLICY
    case 'codex-app-server':
      if (binding.capabilitySetVersion === 'codex-workspace-write-v2') {
        return CODEX_PHASE_4B_RUNTIME_UI_POLICY
      }
      if (
        binding.capabilitySetVersion === 'codex-read-only-v1'
        || binding.capabilitySetVersion === 'codex-workspace-write-v1'
      ) {
        return CODEX_RUNTIME_UI_POLICY
      }
      return RESTRICTED_RUNTIME_UI_POLICY
  }
}
