import { describe, expect, test } from 'bun:test'
import {
  AGENT_RUNTIME_FEATURE_ENV,
  resolveAgentRuntimeFeaturePolicy,
} from './feature-policy'

describe('Agent runtime feature policy', () => {
  test('enables the installable read-only runtimes while risky capabilities stay off by default', () => {
    expect(resolveAgentRuntimeFeaturePolicy({})).toEqual({
      agentRuntimeRouter: true,
      codexRuntime: true,
      codexWorkspaceWrite: false,
      agentPresentationV2: false,
      hostAgentBroker: false,
    })
  })

  test('allows each feature to be enabled explicitly', () => {
    expect(resolveAgentRuntimeFeaturePolicy({
      [AGENT_RUNTIME_FEATURE_ENV.agentRuntimeRouter]: '1',
      [AGENT_RUNTIME_FEATURE_ENV.codexRuntime]: 'true',
      [AGENT_RUNTIME_FEATURE_ENV.codexWorkspaceWrite]: 'on',
      [AGENT_RUNTIME_FEATURE_ENV.agentPresentationV2]: '1',
      [AGENT_RUNTIME_FEATURE_ENV.hostAgentBroker]: 'true',
    })).toEqual({
      agentRuntimeRouter: true,
      codexRuntime: true,
      codexWorkspaceWrite: true,
      agentPresentationV2: true,
      hostAgentBroker: true,
    })
  })

  test('router and Codex kill switches suppress dependent capabilities', () => {
    expect(resolveAgentRuntimeFeaturePolicy({
      [AGENT_RUNTIME_FEATURE_ENV.agentRuntimeRouter]: '0',
      [AGENT_RUNTIME_FEATURE_ENV.codexRuntime]: '1',
      [AGENT_RUNTIME_FEATURE_ENV.codexWorkspaceWrite]: '1',
      [AGENT_RUNTIME_FEATURE_ENV.agentPresentationV2]: '1',
      [AGENT_RUNTIME_FEATURE_ENV.hostAgentBroker]: '1',
    })).toEqual({
      agentRuntimeRouter: false,
      codexRuntime: false,
      codexWorkspaceWrite: false,
      agentPresentationV2: false,
      hostAgentBroker: false,
    })

    expect(resolveAgentRuntimeFeaturePolicy({
      [AGENT_RUNTIME_FEATURE_ENV.codexRuntime]: '0',
      [AGENT_RUNTIME_FEATURE_ENV.codexWorkspaceWrite]: '1',
    }).codexWorkspaceWrite).toBe(false)
  })

  test('uses safe defaults for malformed values', () => {
    expect(resolveAgentRuntimeFeaturePolicy({
      [AGENT_RUNTIME_FEATURE_ENV.agentRuntimeRouter]: 'maybe',
      [AGENT_RUNTIME_FEATURE_ENV.codexRuntime]: 'maybe',
    })).toMatchObject({
      agentRuntimeRouter: true,
      codexRuntime: true,
    })
  })
})
