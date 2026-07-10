import type {
  AgentRuntimeBinding,
  AgentRuntimeEvent,
  AgentSendInput,
  AgentStreamPayload,
  SDKMessage,
} from '@proma/shared'
import { AgentHostInteractionService } from '../../agent-host-interaction-service'
import type { ClientInfo } from './protocol/0.139.0'
import { CodexRuntimeDistributionManager } from './artifacts/distribution-manager'
import { createManagedCodexAppServer } from './managed-app-server'
import { CodexProfileStore } from './profile-store'
import { RuntimeEventStore } from './runtime-event-store'
import {
  CodexCompatibilityBridge,
} from './codex-compatibility-bridge'
import { CodexHostInteractionCoordinator } from './codex-host-interaction-coordinator'
import {
  CodexRuntimeController,
  type CodexRuntimeRunConfig,
} from './codex-runtime-controller'
import {
  CodexRuntimeRecoveryService,
  type CodexRuntimeRecoveryResult,
} from './codex-runtime-recovery'
import {
  createCodexRuntimeHostConfig,
  type CodexRuntimeHostConfig,
} from './runtime-config'
import { CodexRuntimeSetupService } from './runtime-setup-service'
import { CodexRuntimeMcpService } from './runtime-mcp-service'

export interface CodexRuntimeHostOptions {
  clientInfo: Readonly<ClientInfo>
  bindingForSession(sessionId: string): AgentRuntimeBinding
  persistProviderSessionBinding(
    sessionId: string,
    binding: AgentRuntimeBinding,
  ): AgentRuntimeBinding | Promise<AgentRuntimeBinding>
  resolveRunConfig(input: AgentSendInput): CodexRuntimeRunConfig | Promise<CodexRuntimeRunConfig>
  persistMessages(sessionId: string, messages: SDKMessage[]): void
  emit(sessionId: string, payload: AgentStreamPayload): void
  config?: CodexRuntimeHostConfig
  configDir?: string
  env?: Readonly<NodeJS.ProcessEnv>
  onRuntimeEvent?: (event: AgentRuntimeEvent) => void | Promise<void>
  interactionService?: AgentHostInteractionService
  hostInteractionsEnabled?: boolean
}

export interface CodexRuntimeHost {
  config: CodexRuntimeHostConfig
  distribution: CodexRuntimeDistributionManager | null
  profileStore: CodexProfileStore
  eventStore: RuntimeEventStore
  controller: CodexRuntimeController
  setup: CodexRuntimeSetupService
  mcp: CodexRuntimeMcpService
  recoverSession(sessionId: string): Promise<CodexRuntimeRecoveryResult>
  dispose(): Promise<void>
}

/** Main-process-only composition root for the managed Codex runtime. */
export function createCodexRuntimeHost(options: CodexRuntimeHostOptions): CodexRuntimeHost {
  if (!options || typeof options !== 'object') {
    throw new TypeError('Codex runtime host options are required')
  }
  if (options.hostInteractionsEnabled !== undefined
    && typeof options.hostInteractionsEnabled !== 'boolean') {
    throw new TypeError('Codex Host interactions enabled flag must be a boolean')
  }
  if (options.hostInteractionsEnabled
    && !(options.interactionService instanceof AgentHostInteractionService)) {
    throw new TypeError('Codex Host interactions require an app-wide interaction service')
  }
  const config = options.config ?? createCodexRuntimeHostConfig({
    configDir: options.configDir,
    env: options.env,
  })
  const distribution = config.distribution
    ? new CodexRuntimeDistributionManager(config.distribution)
    : null
  const profileStore = new CodexProfileStore({ rootDir: config.paths.profileRoot })
  const eventStore = new RuntimeEventStore({ rootDir: config.paths.eventRoot })
  const recovery = new CodexRuntimeRecoveryService(eventStore)
  const hostInteractionCoordinator = options.hostInteractionsEnabled
    ? new CodexHostInteractionCoordinator({
        interactionService: options.interactionService!,
      })
    : null
  const supervisor = createManagedCodexAppServer({
    runtimeRoot: config.paths.rootDir,
    logRoot: config.paths.logRoot,
    clientInfo: options.clientInfo,
    environment: options.env,
    ...(hostInteractionCoordinator
      ? {
          createServerRequestHandler: profile => (
            hostInteractionCoordinator.createServerRequestHandler(profile)
          ),
        }
      : {}),
  })
  const compatibilityBridge = new CodexCompatibilityBridge({
    persistMessages: options.persistMessages,
    emit: options.emit,
  })
  const controller = new CodexRuntimeController({
    bindingForSession: options.bindingForSession,
    persistProviderSessionBinding: options.persistProviderSessionBinding,
    profileStore,
    supervisor,
    eventStore,
    resolveRunConfig: options.resolveRunConfig,
    workspaceWriteEnabled: options.hostInteractionsEnabled ?? false,
    ...(hostInteractionCoordinator
      ? { hostInteractionLifecycle: hostInteractionCoordinator }
      : {}),
    afterPersist: async (event) => {
      compatibilityBridge.handle(event)
      await options.onRuntimeEvent?.(event)
    },
  })
  const setup = new CodexRuntimeSetupService({
    runtimeRoot: config.paths.rootDir,
    distribution,
    profileStore,
    supervisor,
  })
  const mcp = new CodexRuntimeMcpService({
    profileStore,
    supervisor,
  })
  let disposePromise: Promise<void> | undefined

  return {
    config,
    distribution,
    profileStore,
    eventStore,
    controller,
    setup,
    mcp,
    recoverSession(sessionId) {
      return recovery.recoverSession(sessionId)
    },
    dispose() {
      if (disposePromise) return disposePromise
      disposePromise = (async () => {
        try {
          await setup.dispose()
        } finally {
          try {
            mcp.dispose()
          } finally {
            try {
              await controller.dispose()
            } finally {
              try {
                hostInteractionCoordinator?.dispose()
              } finally {
                compatibilityBridge.dispose()
              }
            }
          }
        }
      })()
      return disposePromise
    },
  }
}
