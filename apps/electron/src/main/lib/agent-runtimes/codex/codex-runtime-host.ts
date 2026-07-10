import type {
  AgentRuntimeBinding,
  AgentRuntimeEvent,
  AgentSendInput,
  AgentStreamPayload,
  SDKMessage,
} from '@proma/shared'
import type { ClientInfo } from './protocol/0.139.0'
import { CodexRuntimeDistributionManager } from './artifacts/distribution-manager'
import { createManagedCodexAppServer } from './managed-app-server'
import { CodexProfileStore } from './profile-store'
import { RuntimeEventStore } from './runtime-event-store'
import {
  CodexCompatibilityBridge,
} from './codex-compatibility-bridge'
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
}

export interface CodexRuntimeHost {
  config: CodexRuntimeHostConfig
  distribution: CodexRuntimeDistributionManager | null
  profileStore: CodexProfileStore
  eventStore: RuntimeEventStore
  controller: CodexRuntimeController
  setup: CodexRuntimeSetupService
  recoverSession(sessionId: string): Promise<CodexRuntimeRecoveryResult>
  dispose(): Promise<void>
}

/** Main-process-only composition root for the managed Codex runtime. */
export function createCodexRuntimeHost(options: CodexRuntimeHostOptions): CodexRuntimeHost {
  if (!options || typeof options !== 'object') {
    throw new TypeError('Codex runtime host options are required')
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
  const supervisor = createManagedCodexAppServer({
    runtimeRoot: config.paths.rootDir,
    logRoot: config.paths.logRoot,
    clientInfo: options.clientInfo,
    environment: options.env,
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
  let disposePromise: Promise<void> | undefined

  return {
    config,
    distribution,
    profileStore,
    eventStore,
    controller,
    setup,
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
            await controller.dispose()
          } finally {
            compatibilityBridge.dispose()
          }
        }
      })()
      return disposePromise
    },
  }
}
