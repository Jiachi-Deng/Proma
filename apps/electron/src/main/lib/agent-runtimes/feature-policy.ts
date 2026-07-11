export interface AgentRuntimeFeaturePolicy {
  agentRuntimeRouter: boolean
  codexRuntime: boolean
  codexWorkspaceWrite: boolean
  agentPresentationV2: boolean
  hostAgentBroker: boolean
}

export const AGENT_RUNTIME_FEATURE_ENV = {
  agentRuntimeRouter: 'PROMA_AGENT_RUNTIME_ROUTER',
  codexRuntime: 'PROMA_CODEX_RUNTIME',
  codexWorkspaceWrite: 'PROMA_CODEX_WORKSPACE_WRITE',
  agentPresentationV2: 'PROMA_AGENT_PRESENTATION_V2',
  hostAgentBroker: 'PROMA_HOST_AGENT_BROKER',
} as const

/**
 * Resolves main-process kill switches. The runtime router and read-only Codex
 * runtime are enabled by default, while higher-risk capabilities stay opt-in.
 */
export function resolveAgentRuntimeFeaturePolicy(
  env: Readonly<Record<string, string | undefined>> = process.env,
): AgentRuntimeFeaturePolicy {
  const agentRuntimeRouter = readBooleanFlag(
    env[AGENT_RUNTIME_FEATURE_ENV.agentRuntimeRouter],
    true,
  )
  const codexRuntimeRequested = readBooleanFlag(
    env[AGENT_RUNTIME_FEATURE_ENV.codexRuntime],
    true,
  )
  const codexRuntime = agentRuntimeRouter && codexRuntimeRequested

  return {
    agentRuntimeRouter,
    codexRuntime,
    codexWorkspaceWrite: codexRuntime && readBooleanFlag(
      env[AGENT_RUNTIME_FEATURE_ENV.codexWorkspaceWrite],
      false,
    ),
    agentPresentationV2: agentRuntimeRouter && readBooleanFlag(
      env[AGENT_RUNTIME_FEATURE_ENV.agentPresentationV2],
      false,
    ),
    hostAgentBroker: agentRuntimeRouter && readBooleanFlag(
      env[AGENT_RUNTIME_FEATURE_ENV.hostAgentBroker],
      false,
    ),
  }
}

function readBooleanFlag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback

  switch (value.trim().toLowerCase()) {
    case '1':
    case 'true':
    case 'on':
      return true
    case '0':
    case 'false':
    case 'off':
      return false
    default:
      return fallback
  }
}
