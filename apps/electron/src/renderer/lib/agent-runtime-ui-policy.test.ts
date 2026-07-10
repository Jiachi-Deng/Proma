import { describe, expect, test } from 'bun:test'
import type { AgentRuntimeBinding } from '@proma/shared'
import {
  resolveAgentRuntimeUiPolicy,
  type AgentRuntimeUiPolicy,
} from './agent-runtime-ui-policy'

const CLAUDE_POLICY: AgentRuntimeUiPolicy = {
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
}

const CODEX_POLICY: AgentRuntimeUiPolicy = {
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
}

const CODEX_PHASE_4B_POLICY: AgentRuntimeUiPolicy = {
  ...CODEX_POLICY,
  activeQueueMode: 'steer',
  canQueueWhileStreaming: true,
}

const RESTRICTED_POLICY: AgentRuntimeUiPolicy = {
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
}

function runtimeBinding(
  kind: AgentRuntimeBinding['kind'],
  capabilitySetVersion = 'capabilities-v1',
): AgentRuntimeBinding {
  return {
    schemaVersion: 1,
    kind,
    profileId: 'profile-1',
    adapterVersion: 'adapter-v1',
    capabilitySetVersion,
    boundAt: 1,
  }
}

describe('Agent runtime renderer UI policy', () => {
  test('Given legacy session without binding When resolving policy Then existing Claude controls remain enabled', () => {
    expect(resolveAgentRuntimeUiPolicy(undefined)).toEqual(CLAUDE_POLICY)
  })

  test('Given Claude binding with Codex-looking model metadata When resolving policy Then Claude controls remain enabled without runtime execution metadata', () => {
    const binding = {
      ...runtimeBinding('claude-sdk'),
      modelId: 'codex-app-server',
    } as AgentRuntimeBinding

    expect(resolveAgentRuntimeUiPolicy(binding)).toEqual(CLAUDE_POLICY)
  })

  test.each([
    ['read-only', 'codex-read-only-v1'],
    ['workspace-write', 'codex-workspace-write-v1'],
  ])('Given %s Codex binding with Claude-looking model metadata When resolving policy Then Codex execution metadata is exposed and unsupported controls remain disabled', (
    _label,
    capabilitySetVersion,
  ) => {
    const binding = {
      ...runtimeBinding('codex-app-server', capabilitySetVersion),
      modelId: 'claude-hostile-metadata',
    } as AgentRuntimeBinding

    expect(resolveAgentRuntimeUiPolicy(binding)).toEqual(CODEX_POLICY)
  })

  test('Given Phase 4B Codex binding When resolving policy Then active-turn queue uses steer', () => {
    expect(resolveAgentRuntimeUiPolicy(runtimeBinding(
      'codex-app-server',
      'codex-workspace-write-v2',
    ))).toEqual(CODEX_PHASE_4B_POLICY)
  })

  test('Given unknown Codex capability binding When resolving policy Then execution stays restricted', () => {
    expect(resolveAgentRuntimeUiPolicy(runtimeBinding(
      'codex-app-server',
      'future-secret-capability',
    ))).toEqual(RESTRICTED_POLICY)
  })

  test.each([
    ['null', null],
    ['empty object', {}],
    ['unknown runtime', {
      ...runtimeBinding('claude-sdk'),
      kind: 'future-runtime',
      modelId: 'codex-app-server',
    }],
    ['invalid schema', { ...runtimeBinding('claude-sdk'), schemaVersion: 2 }],
    ['missing profile', { ...runtimeBinding('claude-sdk'), profileId: '' }],
  ])('Given hostile %s binding When resolving policy Then it stays usable but fully restricted', (
    _label,
    hostileBinding,
  ) => {
    const policy = resolveAgentRuntimeUiPolicy(
      hostileBinding as AgentRuntimeBinding,
    )

    expect(policy).toEqual(RESTRICTED_POLICY)
  })

  test.each([
    ['legacy', undefined],
    ['Claude', runtimeBinding('claude-sdk')],
    ['Codex', runtimeBinding('codex-app-server', 'codex-read-only-v1')],
    ['restricted', {} as AgentRuntimeBinding],
  ])('Given %s policy When mutation is attempted Then returned policy cannot be polluted', (
    _label,
    binding,
  ) => {
    const policy = resolveAgentRuntimeUiPolicy(binding)
    const original = { ...policy }

    expect(Object.isFrozen(policy)).toBe(true)
    expect(Reflect.set(policy, 'canFork', !original.canFork)).toBe(false)
    expect(Reflect.set(policy, 'runtimeExecutionChannelId', 'polluted-channel')).toBe(false)
    expect(Reflect.set(policy, 'runtimeModelLabel', 'polluted-model')).toBe(false)
    expect(resolveAgentRuntimeUiPolicy(binding)).toEqual(original)
  })
})
