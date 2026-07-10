import { describe, expect, test } from 'bun:test'
import type { AgentRuntimeBinding } from '@proma/shared'
import {
  resolveAgentRuntimeUiPolicy,
  type AgentRuntimeUiPolicy,
} from './agent-runtime-ui-policy'

const ALL_ENABLED: AgentRuntimeUiPolicy = {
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

const ALL_DISABLED: AgentRuntimeUiPolicy = {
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
    expect(resolveAgentRuntimeUiPolicy(undefined)).toEqual(ALL_ENABLED)
  })

  test('Given Claude binding When resolving policy Then existing controls remain enabled', () => {
    const binding = {
      ...runtimeBinding('claude-sdk'),
      modelId: 'gpt-hostile-metadata',
    } as AgentRuntimeBinding

    expect(resolveAgentRuntimeUiPolicy(binding)).toEqual(ALL_ENABLED)
  })

  test.each([
    ['read-only', 'codex-read-only-v1'],
    ['workspace-write', 'codex-workspace-write-v1'],
  ])('Given %s Codex binding When resolving policy Then unsupported controls remain disabled', (
    _label,
    capabilitySetVersion,
  ) => {
    const binding = {
      ...runtimeBinding('codex-app-server', capabilitySetVersion),
      modelId: 'claude-hostile-metadata',
    } as AgentRuntimeBinding

    expect(resolveAgentRuntimeUiPolicy(binding)).toEqual(ALL_DISABLED)
  })

  test.each([
    ['null', null],
    ['empty object', {}],
    ['unknown runtime', { ...runtimeBinding('claude-sdk'), kind: 'future-runtime' }],
    ['invalid schema', { ...runtimeBinding('claude-sdk'), schemaVersion: 2 }],
    ['missing profile', { ...runtimeBinding('claude-sdk'), profileId: '' }],
  ])('Given hostile %s binding When resolving policy Then it stays usable but fully restricted', (
    _label,
    hostileBinding,
  ) => {
    const policy = resolveAgentRuntimeUiPolicy(
      hostileBinding as AgentRuntimeBinding,
    )

    expect(policy).toEqual(ALL_DISABLED)
  })

  test.each([
    ['legacy', undefined],
    ['Claude', runtimeBinding('claude-sdk')],
    ['Codex', runtimeBinding('codex-app-server')],
  ])('Given %s policy When mutation is attempted Then returned policy cannot be polluted', (
    _label,
    binding,
  ) => {
    const policy = resolveAgentRuntimeUiPolicy(binding)
    const original = policy.canFork

    expect(Object.isFrozen(policy)).toBe(true)
    expect(Reflect.set(policy, 'canFork', !original)).toBe(false)
    expect(resolveAgentRuntimeUiPolicy(binding).canFork).toBe(original)
  })
})
