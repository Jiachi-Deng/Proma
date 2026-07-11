/**
 * Agent 服务层（IPC 薄层）
 *
 * 职责：
 * - 创建 AgentOrchestrator / EventBus / Adapter 实例
 * - 注册 EventBus IPC 转发中间件（webContents.send）
 * - 导出 IPC handler 调用的薄包装函数
 * - 文件操作（saveFilesToAgentSession）
 *
 * 所有业务逻辑已委托给 AgentOrchestrator。
 */

import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { app, BrowserWindow, shell } from 'electron'
import type { WebContents } from 'electron'
import {
  AGENT_IPC_CHANNELS,
  MAX_ATTACHMENT_SIZE,
  createDefaultClaudeRuntimeBinding,
} from '@proma/shared'
import type {
  AgentSendInput,
  AgentGenerateTitleInput,
  AgentSaveFilesInput,
  AgentSaveWorkspaceFilesInput,
  AgentSavedFile,
  AgentStreamEvent,
  AgentStreamPayload,
  AgentQueueMessageInput,
  PromaPermissionMode,
  AgentExternalRunSource,
  AgentMessage,
  AgentRuntimeBinding,
  AgentRuntimeController,
  AgentRunResult,
  AgentPresentationItem,
  SDKMessage,
  CodexRuntimeLoginCompletion,
  CodexRuntimeLoginStartResult,
  CodexRuntimeMcpOAuthCompletion,
  CodexRuntimeMcpOAuthStartResult,
  CodexRuntimeMcpServerStatus,
  CodexRuntimeSetupSnapshot,
} from '@proma/shared'
import { ClaudeAgentAdapter, scanAndKillOrphanedClaudeSubprocesses } from './adapters/claude-agent-adapter'
import { AgentEventBus } from './agent-event-bus'
import { AgentOrchestrator, type SessionCallbacks } from './agent-orchestrator'
import {
  getAgentPresentationsRootPath,
  getAgentSessionMessagesPath,
  getAgentSessionWorkspacePath,
  getAgentWorkspacesDir,
  getConfigDir,
  getWorkspaceFilesDir,
} from './config-paths'
import {
  appendSDKMessages,
  attachAgentSessionProviderSessionId,
  bindAgentSessionRuntimeBinding,
  getAgentSessionMessages,
  getAgentSessionSDKMessages,
  getAgentSessionMeta,
  replaceAgentSessionSDKMessages,
  resolveAgentSessionRuntimeBinding,
  updateAgentSessionMeta,
} from './agent-session-manager'
import { getAgentWorkspace, getWorkspaceMcpConfig } from './agent-workspace-manager'
import { setAgentStopper, setHeadlessAgentRunner } from './agent-headless-runner-registry'
import { ClaudeRuntimeController } from './agent-runtimes/claude/claude-runtime-controller'
import {
  CODEX_READ_ONLY_CAPABILITY_SET_VERSION,
  CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION,
} from './agent-runtimes/codex/codex-runtime-controller'
import { adaptWorkspaceMcpConfigToCodexMcpServers } from './agent-runtimes/codex/codex-mcp-config'
import { createCodexRuntimeHost } from './agent-runtimes/codex/codex-runtime-host'
import type { CodexRuntimeMcpThreadResumeContext } from './agent-runtimes/codex/runtime-mcp-service'
import { needsProjectionRebuild } from './agent-runtimes/codex/codex-runtime-recovery'
import type { CodexRuntimeInstallProgress } from './agent-runtimes/codex/artifacts'
import { CODEX_APP_SERVER_PROTOCOL } from './agent-runtimes/codex/protocol-metadata'
import { resolveAgentRuntimeFeaturePolicy } from './agent-runtimes/feature-policy'
import { RuntimeRouter } from './agent-runtimes/runtime-router'
import {
  HostAgentRuntimeExecutor,
  type HostAgentRuntimeBridge,
} from './host-agent-broker/runtime-executor'
import { HostRuntimeSessionRegistry } from './host-agent-broker/runtime-session-registry'
import { ModuleGrantService } from './host-agent-broker/module-grant'
import {
  HostAgentBrokerServer,
  type HostAgentBrokerAddress,
} from './host-agent-broker/server'
import {
  HostAppGrantCoordinator,
  type HostAppGrantLaunchResult,
} from './host-agent-broker/host-app-grant-coordinator'
import { AgentHostInteractionService } from './agent-host-interaction-service'
import { readClaudePresentationSourceSnapshot } from './agent-presentation/claude-presentation-source'
import { CodexPresentationProjector } from './agent-presentation/codex-presentation-projector'
import { readCodexPresentationSource } from './agent-presentation/codex-presentation-source'
import { PresentationRebuildCoordinator } from './agent-presentation/presentation-rebuild-coordinator'
import { AgentPresentationRebuildService } from './agent-presentation/presentation-rebuild-service'
import {
  PresentationSidecarStore,
  type AgentPresentationSidecarSnapshot,
} from './agent-presentation/presentation-sidecar-store'

// ===== 实例创建 =====

const eventBus = new AgentEventBus()
export const agentHostInteractionService = new AgentHostInteractionService({
  publish: (sessionId, event) => {
    eventBus.emit(sessionId, { kind: 'proma_event', event })
  },
})
const adapter = new ClaudeAgentAdapter()
const orchestrator = new AgentOrchestrator(adapter, eventBus)
const runtimeFeaturePolicy = resolveAgentRuntimeFeaturePolicy()
const hostRuntimeSessionRegistry = new HostRuntimeSessionRegistry()
const claudeRuntimeController = new ClaudeRuntimeController(orchestrator, {
  bindingForSession: resolveRuntimeBindingForController,
})
const codexRuntimeHost = runtimeFeaturePolicy.codexRuntime
  ? createCodexRuntimeHost({
      clientInfo: {
        name: 'proma',
        title: 'Proma',
        version: app.getVersion(),
      },
      bindingForSession: resolveCodexRuntimeBinding,
      persistProviderSessionBinding: persistCodexProviderSessionBinding,
      resolveRunConfig: resolveCodexRunConfig,
      persistMessages: persistRuntimeMessages,
      emit: emitRuntimePayload,
      interactionService: agentHostInteractionService,
      hostInteractionsEnabled: runtimeFeaturePolicy.codexWorkspaceWrite,
    })
  : null
let codexRuntimeInstallAbortController: AbortController | undefined
interface CodexRuntimeMcpFlowOwner {
  readonly sessionId: string
  readonly profileId: string
  readonly providerSessionId: string
  readonly serverName: string
}
const codexRuntimeMcpFlows = new Map<string, CodexRuntimeMcpFlowOwner>()

function cancelAllCodexRuntimeMcpFlows(): void {
  for (const owner of codexRuntimeMcpFlows.values()) {
    codexRuntimeHost?.mcp.cancelOAuth(owner.profileId, owner.serverName)
  }
  codexRuntimeMcpFlows.clear()
}

const runtimeRouter = new RuntimeRouter({
  controllers: [
    claudeRuntimeController,
    ...(codexRuntimeHost ? [codexRuntimeHost.controller] : []),
  ],
  resolveBinding: resolveRouterRuntimeBinding,
  bindBinding: persistRouterRuntimeBinding,
  createDefaultBinding: resolveDefaultRuntimeBinding,
  enabled: {
    'claude-sdk': true,
    'codex-app-server': runtimeFeaturePolicy.codexRuntime,
  },
})
const hostAgentRuntimeBridge: HostAgentRuntimeBridge | null = (
  runtimeFeaturePolicy.hostAgentBroker
  && runtimeFeaturePolicy.codexWorkspaceWrite
  && codexRuntimeHost
)
  ? {
      availability: resolveHostAgentRuntimeAvailability,
      createBinding: createHostAgentRuntimeBinding,
      run: (input, sink) => runtimeRouter.run(input, sink),
      stop: sessionId => runtimeRouter.stop(sessionId),
      isActive: sessionId => runtimeRouter.isActive(sessionId),
      releaseSession: sessionId => { runtimeRouter.releaseSession(sessionId) },
    }
  : null
export const agentHostRuntimeExecutor = hostAgentRuntimeBridge
  ? new HostAgentRuntimeExecutor({
      bridge: hostAgentRuntimeBridge,
      registry: hostRuntimeSessionRegistry,
      createProjector: () => new CodexPresentationProjector(),
    })
  : null
const agentHostModuleGrantService = agentHostRuntimeExecutor
  ? new ModuleGrantService({
      rootDir: join(getConfigDir(), 'host-agent-grants'),
    })
  : null
const agentHostBrokerServer = agentHostRuntimeExecutor && agentHostModuleGrantService
  ? new HostAgentBrokerServer({
      authenticator: agentHostModuleGrantService,
      executor: agentHostRuntimeExecutor,
    })
  : null
let agentHostBrokerAddress: HostAgentBrokerAddress | undefined
const agentHostAppGrantCoordinator = agentHostBrokerServer && agentHostModuleGrantService
  ? new HostAppGrantCoordinator({
      grantService: agentHostModuleGrantService,
      broker: agentHostBrokerServer,
      getBrokerAddress: () => {
        if (!agentHostBrokerAddress) throw new Error('Host Agent broker 尚未监听')
        return agentHostBrokerAddress
      },
    })
  : null

export interface OpenDesignHostAgentLaunchInput {
  readonly lifecycleId: string
  readonly workspaceRoots: readonly string[]
}

export interface OpenDesignHostAgentAccess {
  issueForLaunch(input: OpenDesignHostAgentLaunchInput): Promise<HostAppGrantLaunchResult>
  revokeLifecycle(lifecycleId: string): Promise<void>
}

export const openDesignHostAgentAccess: OpenDesignHostAgentAccess | null = (
  agentHostBrokerServer && agentHostAppGrantCoordinator
)
  ? Object.freeze({
      issueForLaunch: async (input: OpenDesignHostAgentLaunchInput) => {
        agentHostBrokerAddress = await agentHostBrokerServer.start()
        return agentHostAppGrantCoordinator.issueForLaunch({
          moduleId: 'open-design',
          lifecycleId: input.lifecycleId,
          workspaceRoots: input.workspaceRoots,
        })
      },
      revokeLifecycle: (lifecycleId: string) => (
        agentHostAppGrantCoordinator.revokeLifecycle(lifecycleId)
      ),
    })
  : null
const agentPresentationRebuildService = runtimeFeaturePolicy.agentPresentationV2
  ? new AgentPresentationRebuildService({
      coordinator: new PresentationRebuildCoordinator(
        new PresentationSidecarStore(getAgentPresentationsRootPath()),
      ),
      sourceReader: {
        readClaude: sessionId => readClaudePresentationSourceSnapshot(
          getAgentSessionMessagesPath(sessionId),
        ),
        readCodex: async (sessionId) => {
          const host = codexRuntimeHost
          if (!host) throw new Error('Codex Presentation source is unavailable')
          return readCodexPresentationSource({
            listRunIds: sourceSessionId => host.eventStore.listRunIds(sourceSessionId),
            readRunSource: (sourceSessionId, runId) => (
              host.eventStore.readPresentationSourceSnapshot(sourceSessionId, runId)
            ),
          }, sessionId)
        },
      },
      isSessionActive: sessionId => runtimeRouter.isActive(sessionId),
    })
  : null

function hostRuntimeSession(sessionId: string) {
  return hostRuntimeSessionRegistry.get(sessionId)
}

function persistRuntimeMessages(sessionId: string, messages: SDKMessage[]): void {
  if (hostRuntimeSession(sessionId)) return
  appendSDKMessages(sessionId, messages)
}

function emitRuntimePayload(sessionId: string, payload: AgentStreamPayload): void {
  if (hostRuntimeSession(sessionId)) return
  eventBus.emit(sessionId, payload)
}

function resolveRouterRuntimeBinding(sessionId: string): AgentRuntimeBinding | undefined {
  return hostRuntimeSession(sessionId)?.binding
    ?? getAgentSessionMeta(sessionId)?.runtimeBinding
}

function persistRouterRuntimeBinding(
  sessionId: string,
  binding: AgentRuntimeBinding,
): AgentRuntimeBinding {
  const hostSession = hostRuntimeSession(sessionId)
  if (!hostSession) return bindAgentSessionRuntimeBinding(sessionId, binding)
  if (binding.providerSessionId !== undefined) {
    return hostRuntimeSessionRegistry.attachProviderSessionBinding(sessionId, binding)
  }
  if (sameRuntimeBinding(hostSession.binding, binding)) return hostSession.binding
  throw new Error(`Host Agent Runtime binding 已锁定: ${sessionId}`)
}

async function resolveHostAgentRuntimeAvailability(): Promise<{
  readonly modelIds: readonly string[]
}> {
  const host = requireCodexRuntimeHost()
  const setup = await host.setup.snapshot()
  if (!setup.installed || setup.loginStatus !== 'signed-in' || !setup.profileId) {
    throw new Error('Host Agent Codex Runtime 尚未就绪')
  }
  await host.profileStore.getRuntimeProfile(setup.profileId)
  return Object.freeze({ modelIds: Object.freeze(['gpt-5.4']) })
}

async function createHostAgentRuntimeBinding(): Promise<AgentRuntimeBinding> {
  const host = requireCodexRuntimeHost()
  const setup = await host.setup.snapshot()
  if (!setup.installed || setup.loginStatus !== 'signed-in' || !setup.profileId) {
    throw new Error('Host Agent Codex Runtime 尚未就绪')
  }
  await host.profileStore.getRuntimeProfile(setup.profileId)
  return Object.freeze({
    schemaVersion: 1,
    kind: 'codex-app-server',
    profileId: setup.profileId,
    binaryVersion: CODEX_APP_SERVER_PROTOCOL.codexVersion,
    protocolVersion: CODEX_APP_SERVER_PROTOCOL.protocolVersion,
    adapterVersion: CODEX_APP_SERVER_PROTOCOL.adapterVersion,
    capabilitySetVersion: CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION,
    boundAt: Date.now(),
  })
}

function resolveDefaultRuntimeBinding(sessionId: string): AgentRuntimeBinding {
  const hostSession = hostRuntimeSession(sessionId)
  if (hostSession) return hostSession.binding
  const meta = getAgentSessionMeta(sessionId)
  return meta
    ? resolveAgentSessionRuntimeBinding(meta)
    : createDefaultClaudeRuntimeBinding()
}

function resolveRuntimeBindingForController(sessionId: string): AgentRuntimeBinding {
  const hostSession = hostRuntimeSession(sessionId)
  if (hostSession) return hostSession.binding
  return resolveDefaultRuntimeBinding(sessionId)
}

function resolveCodexRuntimeBinding(sessionId: string): AgentRuntimeBinding {
  const hostSession = hostRuntimeSession(sessionId)
  if (hostSession) return hostSession.binding
  const meta = getAgentSessionMeta(sessionId)
  if (!meta) throw new Error(`Agent 会话不存在: ${sessionId}`)

  const binding = resolveAgentSessionRuntimeBinding(meta)
  if (binding.kind !== 'codex-app-server') {
    throw new Error(`Agent 会话未绑定 Codex Runtime: ${sessionId}`)
  }
  return binding
}

function persistCodexProviderSessionBinding(
  sessionId: string,
  binding: AgentRuntimeBinding,
): AgentRuntimeBinding {
  if (binding.kind !== 'codex-app-server' || !binding.providerSessionId) {
    throw new Error(`Codex provider session binding 无效: ${sessionId}`)
  }
  if (hostRuntimeSession(sessionId)) {
    return hostRuntimeSessionRegistry.attachProviderSessionBinding(sessionId, binding)
  }
  return attachAgentSessionProviderSessionId(sessionId, binding.providerSessionId)
}

function resolveCodexRunConfig(input: AgentSendInput): {
  cwd: string
  model?: string
  mcpServers?: ReturnType<typeof adaptWorkspaceMcpConfigToCodexMcpServers>
} {
  const hostSession = hostRuntimeSession(input.sessionId)
  if (hostSession) return hostRuntimeSessionRegistry.resolveRunConfig(input)

  const session = getAgentSessionMeta(input.sessionId)
  if (!session) throw new Error(`Agent 会话不存在: ${input.sessionId}`)
  const workspaceId = session.workspaceId
  if (!workspaceId) throw new Error(`Agent 会话未绑定工作区: ${input.sessionId}`)
  if (input.workspaceId !== undefined && input.workspaceId !== workspaceId) {
    throw new Error(`Codex Runtime 不接受与会话不一致的 workspaceId: ${input.sessionId}`)
  }

  const workspace = getAgentWorkspace(workspaceId)
  if (!workspace) throw new Error(`Agent 工作区不存在: ${workspaceId}`)

  const workspacesRoot = resolve(getAgentWorkspacesDir())
  const workspaceRoot = resolve(workspacesRoot, workspace.slug)
  assertStrictDescendant(workspacesRoot, workspaceRoot, 'Codex workspace')

  const expectedSessionRoot = resolve(workspaceRoot, session.id)
  assertStrictDescendant(workspaceRoot, expectedSessionRoot, 'Codex session workspace')

  const createdSessionRoot = resolve(
    getAgentSessionWorkspacePath(workspace.slug, session.id),
  )
  if (createdSessionRoot !== expectedSessionRoot) {
    throw new Error('Codex session workspace path resolution changed unexpectedly')
  }

  const canonicalWorkspacesRoot = realpathSync(workspacesRoot)
  const canonicalWorkspaceRoot = realpathSync(workspaceRoot)
  const canonicalSessionRoot = realpathSync(createdSessionRoot)
  assertStrictDescendant(
    canonicalWorkspacesRoot,
    canonicalWorkspaceRoot,
    'Codex canonical workspace',
  )
  assertStrictDescendant(
    canonicalWorkspaceRoot,
    canonicalSessionRoot,
    'Codex canonical session workspace',
  )

  const binding = resolveAgentSessionRuntimeBinding(session)
  const mcpServers = binding.kind === 'codex-app-server'
    && binding.capabilitySetVersion === CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION
    ? adaptWorkspaceMcpConfigToCodexMcpServers(getWorkspaceMcpConfig(workspace.slug))
    : undefined

  return {
    cwd: canonicalSessionRoot,
    ...(input.modelId ? { model: input.modelId } : {}),
    // v2 会话必须连空 map 也注入，避免 thread/resume 继续沿用已删除的旧 MCP 配置。
    ...(mcpServers ? { mcpServers } : {}),
  }
}

function sameRuntimeBinding(left: AgentRuntimeBinding, right: AgentRuntimeBinding): boolean {
  return left.schemaVersion === right.schemaVersion
    && left.kind === right.kind
    && left.profileId === right.profileId
    && left.binaryVersion === right.binaryVersion
    && left.protocolVersion === right.protocolVersion
    && left.adapterVersion === right.adapterVersion
    && left.capabilitySetVersion === right.capabilitySetVersion
    && left.boundAt === right.boundAt
    && left.providerSessionId === right.providerSessionId
}

function assertStrictDescendant(root: string, candidate: string, label: string): void {
  const pathFromRoot = relative(root, candidate)
  if (
    pathFromRoot.length === 0
    || pathFromRoot === '..'
    || pathFromRoot.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)
    || isAbsolute(pathFromRoot)
  ) {
    throw new Error(`${label} 必须位于受信任目录内`)
  }
}

function assertLegacyClaudePathAllowed(sessionId: string): void {
  const binding = getAgentSessionMeta(sessionId)?.runtimeBinding
  if (!binding || binding.kind === 'claude-sdk') return
  throw new Error(
    `Agent RuntimeRouter 已关闭，不能执行已绑定的 ${binding.kind} 会话: ${sessionId}`,
  )
}

function requireClaudeController(
  controller: AgentRuntimeController,
  binding: AgentRuntimeBinding,
): ClaudeRuntimeController {
  if (binding.kind === 'claude-sdk' && controller === claudeRuntimeController) {
    return claudeRuntimeController
  }
  throw new Error(`当前 Proma 版本尚未启用 ${binding.kind} Runtime controller`)
}

function requireCodexController(
  controller: AgentRuntimeController,
  binding: AgentRuntimeBinding,
): NonNullable<typeof codexRuntimeHost>['controller'] {
  if (
    binding.kind === 'codex-app-server'
    && codexRuntimeHost
    && controller === codexRuntimeHost.controller
  ) {
    return codexRuntimeHost.controller
  }
  throw new Error(`当前 Proma 版本尚未启用 ${binding.kind} Runtime controller`)
}

async function runCodexWithCallbacks(
  controller: NonNullable<typeof codexRuntimeHost>['controller'],
  input: AgentSendInput,
  callbacks: SessionCallbacks,
): Promise<AgentRunResult> {
  const startedAt = input.startedAt ?? Date.now()
  let runStarted = false
  try { updateAgentSessionMeta(input.sessionId, { stoppedByUser: false }) } catch { /* 会话可能已删除 */ }

  const result = await controller.run(input, (event) => {
    if (!runStarted && event.type === 'user.message') {
      runStarted = true
      callbacks.onRunStarted?.({ startedAt })
    }
  })

  const stoppedByUser = result.status === 'stopped'
  try { updateAgentSessionMeta(input.sessionId, { stoppedByUser }) } catch { /* 会话可能已删除 */ }
  if (result.status === 'failed') {
    callbacks.onError(result.error ?? 'Codex Runtime 执行失败')
  }
  callbacks.onComplete(getAgentSessionMessages(input.sessionId), {
    stoppedByUser,
    startedAt,
    ...(result.status === 'completed' ? { resultSubtype: 'success' } : {}),
    ...(result.status === 'failed'
      ? {
          resultSubtype: 'error_during_execution',
          resultErrors: result.error ? [result.error] : undefined,
        }
      : {}),
  })
  return result
}

async function runAgentWithCallbacks(
  input: AgentSendInput,
  callbacks: SessionCallbacks,
  requiredCapability?: 'headless',
): Promise<void> {
  if (!runtimeFeaturePolicy.agentRuntimeRouter) {
    assertLegacyClaudePathAllowed(input.sessionId)
    await orchestrator.sendMessage(input, callbacks)
    return
  }

  await runtimeRouter.runWithController(input, (controller, binding) => {
    if (requiredCapability && !controller.capabilities(binding)[requiredCapability]) {
      throw new Error(`${binding.kind} Runtime 不支持 ${requiredCapability}`)
    }
    if (binding.kind === 'claude-sdk') {
      return requireClaudeController(controller, binding).runWithCallbacks(input, callbacks)
    }
    return runCodexWithCallbacks(requireCodexController(controller, binding), input, callbacks)
  })
}

function requireCodexRuntimeHost(): NonNullable<typeof codexRuntimeHost> {
  if (!codexRuntimeHost) throw new Error('Codex Runtime 内部开关未启用')
  return codexRuntimeHost
}

function publicCodexRuntimeSetupSnapshot(
  snapshot: Awaited<ReturnType<NonNullable<typeof codexRuntimeHost>['setup']['snapshot']>>,
): CodexRuntimeSetupSnapshot {
  return {
    enabled: true as const,
    installed: snapshot.installed,
    ...(snapshot.runtimeVersion ? { runtimeVersion: snapshot.runtimeVersion } : {}),
    ...(snapshot.protocolVersion ? { protocolVersion: snapshot.protocolVersion } : {}),
    rollbackAvailable: snapshot.rollbackAvailable,
    profileId: snapshot.profileId,
    loginStatus: snapshot.loginStatus,
    installAvailable: snapshot.installAvailable,
  }
}

/** 返回 renderer-safe 的隐藏 Runtime setup 状态，不暴露路径、transport 或凭据。 */
export async function getCodexRuntimeSetupSnapshot(): Promise<CodexRuntimeSetupSnapshot> {
  if (!codexRuntimeHost) {
    return {
      enabled: false as const,
      installed: false,
      rollbackAvailable: false,
      loginStatus: 'unknown' as const,
      installAvailable: false,
    }
  }
  return publicCodexRuntimeSetupSnapshot(await codexRuntimeHost.setup.snapshot())
}

export async function installCodexRuntime(
  onProgress?: (progress: CodexRuntimeInstallProgress) => void,
): Promise<CodexRuntimeSetupSnapshot> {
  const host = requireCodexRuntimeHost()
  if (codexRuntimeInstallAbortController) {
    throw new Error('Codex Runtime 正在下载安装')
  }

  const abortController = new AbortController()
  codexRuntimeInstallAbortController = abortController
  try {
    const snapshot = await host.setup.install({
      signal: abortController.signal,
      onProgress,
    })
    return publicCodexRuntimeSetupSnapshot(snapshot)
  } finally {
    if (codexRuntimeInstallAbortController === abortController) {
      codexRuntimeInstallAbortController = undefined
    }
  }
}

export function cancelCodexRuntimeInstall(): void {
  codexRuntimeInstallAbortController?.abort()
}

export async function startCodexChatgptLogin(): Promise<CodexRuntimeLoginStartResult> {
  const host = requireCodexRuntimeHost()
  cancelAllCodexRuntimeMcpFlows()
  const started = await host.setup.startChatgptLogin()
  try {
    await shell.openExternal(started.authUrl)
  } catch (error) {
    await host.setup.cancelLogin(started.loginId).catch(() => undefined)
    throw error
  }
  return { loginId: started.loginId, profileId: started.profileId }
}

export async function waitForCodexChatgptLogin(
  loginId: string,
): Promise<CodexRuntimeLoginCompletion> {
  const completion = await requireCodexRuntimeHost().setup.waitForLogin(loginId)
  return { status: completion.status }
}

export function cancelCodexChatgptLogin(loginId: string): Promise<void> {
  return requireCodexRuntimeHost().setup.cancelLogin(loginId)
}

export async function loginCodexWithApiKey(
  apiKey: string,
): Promise<CodexRuntimeSetupSnapshot> {
  const host = requireCodexRuntimeHost()
  cancelAllCodexRuntimeMcpFlows()
  await host.setup.loginWithApiKey(apiKey)
  return publicCodexRuntimeSetupSnapshot(await host.setup.snapshot())
}

export async function refreshCodexAccount(): Promise<CodexRuntimeSetupSnapshot> {
  const host = requireCodexRuntimeHost()
  await host.setup.readAccount()
  return publicCodexRuntimeSetupSnapshot(await host.setup.snapshot())
}

export async function logoutCodexAccount(): Promise<CodexRuntimeSetupSnapshot> {
  const host = requireCodexRuntimeHost()
  cancelAllCodexRuntimeMcpFlows()
  await host.setup.logout()
  return publicCodexRuntimeSetupSnapshot(await host.setup.snapshot())
}

function resolveCodexRuntimeMcpContext(sessionId: string): {
  readonly profileId: string
  readonly providerSessionId: string
  readonly resumeContext: CodexRuntimeMcpThreadResumeContext
} {
  const host = requireCodexRuntimeHost()
  const binding = resolveCodexRuntimeBinding(sessionId)
  if (binding.capabilitySetVersion !== CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION
    || !host.controller.capabilities(binding).mcp) {
    throw new Error(`Agent 会话未绑定支持 MCP 的 Codex Runtime: ${sessionId}`)
  }
  if (!binding.providerSessionId) {
    throw new Error(`Codex MCP 需要已创建的 provider session: ${sessionId}`)
  }
  const runConfig = resolveCodexRunConfig({
    sessionId,
    channelId: 'codex-runtime-mcp',
    userMessage: '',
  })
  if (!runConfig.mcpServers) {
    throw new Error(`Codex MCP 会话缺少 v2 配置快照: ${sessionId}`)
  }
  return {
    profileId: binding.profileId,
    providerSessionId: binding.providerSessionId,
    resumeContext: Object.freeze({
      cwd: runConfig.cwd,
      mcpServers: runConfig.mcpServers,
    }),
  }
}

function codexRuntimeMcpFlowKey(profileId: string, serverName: string): string {
  return JSON.stringify([profileId, serverName])
}

function requireCodexRuntimeMcpFlowOwner(
  sessionId: string,
  serverName: string,
): CodexRuntimeMcpFlowOwner {
  const context = resolveCodexRuntimeMcpContext(sessionId)
  const owner = codexRuntimeMcpFlows.get(
    codexRuntimeMcpFlowKey(context.profileId, serverName),
  )
  if (!owner
    || owner.sessionId !== sessionId
    || owner.profileId !== context.profileId
    || owner.providerSessionId !== context.providerSessionId
    || owner.serverName !== serverName) {
    throw new Error('Codex MCP OAuth flow 不属于当前会话')
  }
  return owner
}

/** 查询绑定 Codex v2 会话的 renderer-safe MCP 状态。 */
export async function getCodexRuntimeMcpStatus(
  sessionId: string,
): Promise<readonly CodexRuntimeMcpServerStatus[]> {
  const host = requireCodexRuntimeHost()
  const context = resolveCodexRuntimeMcpContext(sessionId)
  const statuses = await host.mcp.listStatus(
    context.profileId,
    context.providerSessionId,
    context.resumeContext,
  )
  return Object.freeze(statuses.map(status => Object.freeze({
    name: status.name,
    connected: status.connected,
    authStatus: status.authStatus,
    toolNames: Object.freeze([...status.toolNames]),
  })))
}

/** OAuth URL 仅在可信主进程打开，不返回 renderer。 */
export async function startCodexRuntimeMcpOAuth(
  sessionId: string,
  serverName: string,
): Promise<CodexRuntimeMcpOAuthStartResult> {
  const host = requireCodexRuntimeHost()
  const context = resolveCodexRuntimeMcpContext(sessionId)
  const flowKey = codexRuntimeMcpFlowKey(context.profileId, serverName)
  if (codexRuntimeMcpFlows.has(flowKey)) {
    throw new Error('Codex MCP OAuth flow 已在进行中')
  }
  const started = await host.mcp.startOAuth(
    context.profileId,
    context.providerSessionId,
    context.resumeContext,
    serverName,
  )
  const owner: CodexRuntimeMcpFlowOwner = {
    sessionId,
    profileId: context.profileId,
    providerSessionId: context.providerSessionId,
    serverName,
  }
  codexRuntimeMcpFlows.set(flowKey, owner)
  try {
    await shell.openExternal(started.authorizationUrl)
  } catch (error) {
    codexRuntimeMcpFlows.delete(flowKey)
    host.mcp.cancelOAuth(context.profileId, serverName)
    throw error
  }
  return { sessionId, serverName }
}

export async function waitForCodexRuntimeMcpOAuth(
  sessionId: string,
  serverName: string,
): Promise<CodexRuntimeMcpOAuthCompletion> {
  const host = requireCodexRuntimeHost()
  const owner = requireCodexRuntimeMcpFlowOwner(sessionId, serverName)
  const flowKey = codexRuntimeMcpFlowKey(owner.profileId, owner.serverName)
  try {
    const status = await host.mcp.waitForOAuth(owner.profileId, owner.serverName)
    return { serverName: owner.serverName, status }
  } finally {
    if (codexRuntimeMcpFlows.get(flowKey) === owner) {
      codexRuntimeMcpFlows.delete(flowKey)
    }
  }
}

export function cancelCodexRuntimeMcpOAuth(
  sessionId: string,
  serverName: string,
): void {
  const host = requireCodexRuntimeHost()
  const owner = requireCodexRuntimeMcpFlowOwner(sessionId, serverName)
  const flowKey = codexRuntimeMcpFlowKey(owner.profileId, owner.serverName)
  codexRuntimeMcpFlows.delete(flowKey)
  host.mcp.cancelOAuth(owner.profileId, owner.serverName)
}

/** 内部 dogfood 入口；公开 UI 不得按模型名称隐式调用。 */
export async function bindInternalCodexRuntimeSession(
  sessionId: string,
  profileId: string,
): Promise<AgentRuntimeBinding> {
  const host = requireCodexRuntimeHost()
  const setup = await host.setup.snapshot()
  if (!setup.installed) throw new Error('Codex Runtime 尚未安装')
  if (setup.loginStatus !== 'signed-in') throw new Error('Codex Runtime 尚未登录 ChatGPT')
  if (setup.profileId !== profileId) throw new Error('Codex Runtime profile 与当前 setup 不一致')
  await host.profileStore.getRuntimeProfile(profileId)

  const meta = getAgentSessionMeta(sessionId)
  if (!meta) throw new Error(`Agent 会话不存在: ${sessionId}`)
  if (meta.runtimeBinding !== undefined) {
    const existing = resolveAgentSessionRuntimeBinding(meta)
    if (existing.kind === 'codex-app-server' && existing.profileId === profileId) {
      return existing
    }
    throw new Error(`Agent 会话 runtime binding 已锁定，不能更改: ${sessionId}`)
  }
  if (meta.sdkSessionId || getAgentSessionSDKMessages(sessionId).length > 0) {
    throw new Error(`Codex Runtime 只能绑定空会话: ${sessionId}`)
  }
  if (isRuntimeSessionActive(sessionId)) {
    throw new Error(`Agent 会话正在运行，不能绑定 Codex Runtime: ${sessionId}`)
  }

  return bindAgentSessionRuntimeBinding(sessionId, {
    schemaVersion: 1,
    kind: 'codex-app-server',
    profileId,
    binaryVersion: CODEX_APP_SERVER_PROTOCOL.codexVersion,
    protocolVersion: CODEX_APP_SERVER_PROTOCOL.protocolVersion,
    adapterVersion: CODEX_APP_SERVER_PROTOCOL.adapterVersion,
    capabilitySetVersion: runtimeFeaturePolicy.codexWorkspaceWrite
      ? CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION
      : CODEX_READ_ONLY_CAPABILITY_SET_VERSION,
    boundAt: Date.now(),
  })
}

/**
 * Codex Runtime Event 是事实源；SDKMessage 只是现有 UI 的可重建缓存。
 * 活动 turn 期间由 live stream + append 路径负责展示，避免恢复覆盖并发写入。
 */
export async function getAgentSessionRuntimeSDKMessages(
  sessionId: string,
): Promise<SDKMessage[]> {
  const cached = getAgentSessionSDKMessages(sessionId)
  if (!runtimeFeaturePolicy.agentRuntimeRouter || !codexRuntimeHost) {
    return cached
  }

  const binding = getAgentSessionMeta(sessionId)?.runtimeBinding
  if (binding?.kind !== 'codex-app-server') {
    return cached
  }
  if (runtimeRouter.isActive(sessionId)) return cached

  const recovered = await codexRuntimeHost.recoverSession(sessionId)
  if (!needsProjectionRebuild(cached, recovered.messages)) {
    return recovered.messages
  }

  // recoverSession awaits filesystem I/O; re-check synchronously before replacing
  // the cache so a turn that started meanwhile keeps sole ownership of appends.
  if (runtimeRouter.isActive(sessionId)) return getAgentSessionSDKMessages(sessionId)
  replaceAgentSessionSDKMessages(sessionId, recovered.messages)
  return recovered.messages
}

async function rebuildAgentPresentationIfEnabled(
  sessionId: string,
): Promise<AgentPresentationSidecarSnapshot | null> {
  const service = agentPresentationRebuildService
  if (!service) return null

  const session = getAgentSessionMeta(sessionId)
  if (!session) return null
  try {
    const outcome = await service.rebuildSession({
      sessionId,
      runtime: resolveAgentSessionRuntimeBinding(session).kind,
      fallbackTimestamp: session.createdAt,
    })
    return outcome.status === 'skipped-active' ? null : outcome.snapshot
  } catch {
    console.warn(`[Agent Presentation] 派生缓存重建失败 (${sessionId})`)
    return null
  }
}

export async function getAgentSessionPresentationItems(
  sessionId: string,
): Promise<AgentPresentationItem[] | null> {
  const snapshot = await rebuildAgentPresentationIfEnabled(sessionId)
  return snapshot ? [...snapshot.items] : null
}

function isRuntimeSessionActive(sessionId: string): boolean {
  if (!runtimeFeaturePolicy.agentRuntimeRouter) {
    assertLegacyClaudePathAllowed(sessionId)
    return orchestrator.isActive(sessionId)
  }
  return runtimeRouter.isActive(sessionId)
}

function isRuntimeSessionActiveForCleanup(sessionId: string): boolean {
  try {
    return isRuntimeSessionActive(sessionId)
  } catch {
    return false
  }
}

/** 导出 EventBus 供飞书 Bridge 等外部服务订阅事件 */
export { eventBus as agentEventBus }

// 注册协作子会话 EventBus 阻塞事件监听
import('./agent-collaboration-tools').then(({ registerCollaborationEventBus }) => {
  registerCollaborationEventBus(eventBus)
}).catch(() => { /* collaboration 模块可能未加载 */ })

/**
 * 会话 → webContents 映射
 *
 * EventBus IPC 转发中间件通过此映射找到目标 webContents。
 * runAgent 开始时注册，结束时清理。
 */
const sessionWebContents = new Map<string, WebContents>()

/**
 * 已挂载 destroyed 回收钩子的 webContents 集合。
 *
 * 同一个主窗口 webContents 可能被多次注册（飞书 Bridge 每条消息触发一次 runAgentHeadless），
 * 用 WeakSet 去重避免 once listener 在同一 wc 上累积，触发 MaxListenersExceededWarning。
 */
const wcWithCleanupHook = new WeakSet<WebContents>()

/**
 * 注册 sessionId → webContents 映射，并在 webContents 销毁时自动清理所有相关条目。
 *
 * 仅依赖 finally 块清理无法覆盖窗口关闭、渲染进程崩溃、headless 路径主窗口被替换等
 * webContents 提前销毁的场景——destroyed 事件兜底。
 */
function registerWebContents(sessionId: string, wc: WebContents): void {
  // 同一 sessionId 切换 webContents 时直接覆盖；旧 wc 的 destroyed 钩子仍由 WeakSet 持有，
  // 触发时会扫描 sessionWebContents 清理所有指向旧 wc 的条目（见下方实现）。
  sessionWebContents.set(sessionId, wc)
  if (wcWithCleanupHook.has(wc)) return
  wcWithCleanupHook.add(wc)
  wc.once('destroyed', () => {
    // 单个 wc 可能映射到多个 sessionId（同窗口多 tab），需要清理所有指向它的条目
    for (const [sid, mappedWc] of sessionWebContents) {
      if (mappedWc === wc) sessionWebContents.delete(sid)
    }
  })
}

function isMainRendererWindow(win: BrowserWindow): boolean {
  if (win.isDestroyed()) return false
  const url = win.webContents.getURL()
  if (!url) return false
  if (url.startsWith('data:')) return false
  return !url.includes('window=quick-task')
    && !url.includes('window=voice-dictation')
    && !url.includes('window=detached-preview')
}

function getMainRendererWebContents(): WebContents | null {
  const win = BrowserWindow.getAllWindows().find(isMainRendererWindow)
  return win && !win.webContents.isDestroyed() ? win.webContents : null
}

// ===== EventBus IPC 转发中间件 =====

eventBus.use((sessionId, payload, next) => {
  const wc = sessionWebContents.get(sessionId)
  if (wc && !wc.isDestroyed()) {
    try {
      wc.send(AGENT_IPC_CHANNELS.STREAM_EVENT, { sessionId, payload } as AgentStreamEvent)
    } catch (err) {
      console.error(`[EventBus] wc.send 失败: sessionId=${sessionId}, payload.kind=${(payload as Record<string, unknown>)?.kind}`, err)
    }
  }
  next()
})

// ===== IPC 薄包装函数 =====

/**
 * 运行 Agent 并流式推送事件到渲染进程
 *
 * 注册 webContents 到 EventBus 映射，委托给 Orchestrator。
 */
export async function runAgent(
  input: AgentSendInput,
  webContents: WebContents,
): Promise<void> {
  // 更新 webContents 映射（允许覆盖 — 由 orchestrator.activeSessions 处理真正的并发保护）
  registerWebContents(input.sessionId, webContents)
  // 开始新一轮执行时清除"完成未确认"标记
  try {
    updateAgentSessionMeta(input.sessionId, { completedButUnconfirmed: false })
  } catch { /* 新会话可能尚未写入索引 */ }
  // 自动任务会话"毕业"：用户手动发消息（非定时触发）即视为接管，标记后该会话回到普通项目列表，
  // 调度器也不再复用它注入新的定时运行。
  if (input.triggeredBy !== 'automation') {
    try {
      const meta = getAgentSessionMeta(input.sessionId)
      if (meta?.sourceAutomationId && !meta.automationGraduated) {
        updateAgentSessionMeta(input.sessionId, { automationGraduated: true })
        // 向渲染进程发送毕业事件，触发 toast 提示
        eventBus.emit(input.sessionId, {
          kind: 'proma_event',
          event: { type: 'automation_graduated' },
        })
      }
    } catch { /* 新会话可能尚未写入索引 */ }
  }
  try {
    await runAgentWithCallbacks(input, {
      onError: (error) => {
        if (!webContents.isDestroyed()) {
          webContents.send(AGENT_IPC_CHANNELS.STREAM_ERROR, {
            sessionId: input.sessionId,
            error,
          })
        }
      },
      onComplete: (messages, opts) => {
        if (!webContents.isDestroyed()) {
          webContents.send(AGENT_IPC_CHANNELS.STREAM_COMPLETE, {
            sessionId: input.sessionId,
            messages,
            stoppedByUser: opts?.stoppedByUser ?? false,
            startedAt: opts?.startedAt,
            resultSubtype: opts?.resultSubtype,
            resultErrors: opts?.resultErrors,
            backgroundTasksPending: opts?.backgroundTasksPending,
          })
        }
      },
      onTitleUpdated: (title) => {
        eventBus.emit(input.sessionId, {
          kind: 'proma_event',
          event: { type: 'title_updated', title },
        })
        if (!webContents.isDestroyed()) {
          webContents.send(AGENT_IPC_CHANNELS.TITLE_UPDATED, {
            sessionId: input.sessionId,
            title,
          })
        }
      },
    })
  } catch (err) {
    console.error('[Agent 服务] runAgent 未处理异常:', err)
    const errorMessage = err instanceof Error ? err.message : '未知错误'
    if (!webContents.isDestroyed()) {
      webContents.send(AGENT_IPC_CHANNELS.STREAM_ERROR, {
        sessionId: input.sessionId,
        error: errorMessage,
      })
      webContents.send(AGENT_IPC_CHANNELS.STREAM_COMPLETE, {
        sessionId: input.sessionId,
        messages: [],
        stoppedByUser: false,
      })
    }
  } finally {
    // 仅在 orchestrator 已完成此会话时清理映射
    // 避免被拒绝的请求误删仍在运行的会话映射
    if (!isRuntimeSessionActiveForCleanup(input.sessionId)) {
      sessionWebContents.delete(input.sessionId)
    }
  }
}

/**
 * 无渲染进程的 Agent 运行（供飞书 Bridge 等外部调用方使用）
 *
 * 如果桌面窗口存在，同时注册 webContents 以便事件同步到桌面端 UI。
 * 事件同时通过 EventBus listeners 分发给飞书 Bridge。
 */
export async function runAgentHeadless(
  input: AgentSendInput,
  callbacks: {
    onError: (error: string) => void
    onComplete: (messages?: AgentMessage[]) => void
    onTitleUpdated: (title: string) => void
    source?: AgentExternalRunSource
  },
): Promise<void> {
  // 尝试注册主窗口 webContents，让流式事件同步推送到桌面端
  const wc = getMainRendererWebContents()
  const runInput: AgentSendInput = input.startedAt != null ? input : { ...input, startedAt: Date.now() }
  const startedAt = runInput.startedAt!
  if (wc) {
    registerWebContents(runInput.sessionId, wc)
  }

  try {
    await runAgentWithCallbacks(runInput, {
      onError: (error) => {
        callbacks.onError(error)
        // 同步到渲染进程
        if (wc && !wc.isDestroyed()) {
          wc.send(AGENT_IPC_CHANNELS.STREAM_ERROR, {
            sessionId: runInput.sessionId,
            error,
          })
        }
      },
      onComplete: (messages, opts) => {
        callbacks.onComplete(messages)
        // 同步到渲染进程
        if (wc && !wc.isDestroyed()) {
          wc.send(AGENT_IPC_CHANNELS.STREAM_COMPLETE, {
            sessionId: runInput.sessionId,
            messages,
            stoppedByUser: opts?.stoppedByUser ?? false,
            startedAt: opts?.startedAt,
            resultSubtype: opts?.resultSubtype,
            resultErrors: opts?.resultErrors,
            backgroundTasksPending: opts?.backgroundTasksPending,
          })
        }
      },
      onTitleUpdated: (title) => {
        callbacks.onTitleUpdated(title)
        eventBus.emit(runInput.sessionId, {
          kind: 'proma_event',
          event: { type: 'title_updated', title },
        })
        // 同步到渲染进程
        if (wc && !wc.isDestroyed()) {
          wc.send(AGENT_IPC_CHANNELS.TITLE_UPDATED, {
            sessionId: runInput.sessionId,
            title,
          })
        }
      },
      onRunStarted: ({ startedAt: persistedStartedAt }) => {
        const session = getAgentSessionMeta(runInput.sessionId)
        eventBus.emit(runInput.sessionId, {
          kind: 'proma_event',
          event: {
            type: 'external_run_started',
            source: callbacks.source ?? 'bridge',
            sessionId: runInput.sessionId,
            title: session?.title,
            workspaceId: runInput.workspaceId ?? session?.workspaceId,
            modelId: runInput.modelId,
            startedAt: persistedStartedAt,
          },
        })
      },
    }, 'headless')
  } catch (err) {
    console.error('[Agent 服务] runAgentHeadless 未处理异常:', err)
    const errorMessage = err instanceof Error ? err.message : '未知错误'
    callbacks.onError(errorMessage)
    callbacks.onComplete()
    if (wc && !wc.isDestroyed()) {
      wc.send(AGENT_IPC_CHANNELS.STREAM_ERROR, { sessionId: runInput.sessionId, error: errorMessage })
      wc.send(AGENT_IPC_CHANNELS.STREAM_COMPLETE, { sessionId: runInput.sessionId, messages: [], stoppedByUser: false, startedAt })
    }
  } finally {
    if (!isRuntimeSessionActiveForCleanup(runInput.sessionId)) {
      sessionWebContents.delete(runInput.sessionId)
    }
  }
}

/**
 * 生成 Agent 会话标题
 */
export async function generateAgentTitle(input: AgentGenerateTitleInput): Promise<string | null> {
  return orchestrator.generateTitle(input)
}

/**
 * 中止指定会话的 Agent 执行
 */
export function stopAgent(sessionId: string): void {
  if (!runtimeFeaturePolicy.agentRuntimeRouter) {
    assertLegacyClaudePathAllowed(sessionId)
    orchestrator.stop(sessionId)
    return
  }
  void runtimeRouter.stop(sessionId).catch((error) => {
    console.error(`[Agent 服务] Runtime stop 失败: sessionId=${sessionId}`, error)
  })
}

setHeadlessAgentRunner(runAgentHeadless)
setAgentStopper(stopAgent)

/**
 * 快照回退：回退到指定消息点，恢复文件 + 截断对话
 */
export async function rewindAgentSession(
  sessionId: string,
  assistantMessageUuid: string,
): Promise<import('@proma/shared').RewindSessionResult> {
  if (!runtimeFeaturePolicy.agentRuntimeRouter) {
    assertLegacyClaudePathAllowed(sessionId)
    return orchestrator.rewindSession(sessionId, assistantMessageUuid)
  }
  return runtimeRouter.withController(sessionId, (controller, binding) => {
    if (!controller.capabilities(binding).fileRewind) {
      throw new Error(`${binding.kind} Runtime 不支持文件回退`)
    }
    return requireClaudeController(controller, binding).rewindSession(
      sessionId,
      assistantMessageUuid,
    )
  })
}

/**
 * 检查指定会话是否正在运行
 */
export function isAgentSessionActive(sessionId: string): boolean {
  return isRuntimeSessionActive(sessionId)
}

/** 中止所有活跃的 Agent 会话（应用退出时调用） */
export function stopAllAgents(): void {
  if (!runtimeFeaturePolicy.agentRuntimeRouter) {
    agentHostInteractionService.dispose()
    orchestrator.stopAll()
    return
  }
  cancelCodexRuntimeInstall()
  cancelAllCodexRuntimeMcpFlows()
  // Claude 的退出清理必须同步启动；Codex setup 则先取消 OAuth，再关闭 app-server。
  void claudeRuntimeController.dispose().catch((error) => {
    console.error('[Agent 服务] Claude Runtime dispose 失败', error)
  })
  void (async () => {
    let firstFailure: unknown
    try {
      await agentHostAppGrantCoordinator?.dispose()
    } catch (error) {
      firstFailure = error
    }
    try {
      await agentHostBrokerServer?.close()
    } catch (error) {
      firstFailure ??= error
    }
    try {
      await agentHostModuleGrantService?.dispose()
    } catch (error) {
      firstFailure ??= error
    }
    try {
      await codexRuntimeHost?.setup.dispose()
    } catch (error) {
      firstFailure = error
    }

    let runtimeDisposal: Promise<void> = Promise.resolve()
    try {
      runtimeDisposal = runtimeRouter.dispose()
    } catch (error) {
      firstFailure ??= error
    }
    // controller.dispose() synchronously closes Host interaction runs before
    // the externally owned broker rejects any remaining pending requests.
    agentHostInteractionService.dispose()

    try {
      await runtimeDisposal
    } catch (error) {
      firstFailure ??= error
    }
    try {
      await codexRuntimeHost?.dispose()
    } catch (error) {
      firstFailure ??= error
    }
    hostRuntimeSessionRegistry.dispose()

    if (firstFailure) throw firstFailure
  })().catch((error) => {
    console.error('[Agent 服务] Runtime dispose 失败', error)
  })
}

/**
 * 退出前最后兜底：扫描并强杀所有孤儿 claude-agent-sdk 子进程
 *
 * 必须在 stopAllAgents() 之后调用。针对 pidMap 未覆盖、dispose 漏杀等极端场景。
 * 同步执行，不 await，确保 before-quit 能在 Electron 超时前完成。
 */
export function killOrphanedClaudeSubprocesses(): void {
  scanAndKillOrphanedClaudeSubprocesses()
}

/**
 * 运行中动态切换会话的权限模式
 *
 * 同时更新 Proma 侧（canUseTool 动态读取）和 SDK 侧（query.setPermissionMode）。
 */
export async function updateAgentPermissionMode(sessionId: string, mode: PromaPermissionMode): Promise<void> {
  if (!runtimeFeaturePolicy.agentRuntimeRouter) {
    assertLegacyClaudePathAllowed(sessionId)
    await orchestrator.updateSessionPermissionMode(sessionId, mode)
    return
  }
  await runtimeRouter.withController(sessionId, (controller, binding) => {
    if (!controller.capabilities(binding).approvals) {
      throw new Error(`${binding.kind} Runtime 不支持权限模式切换`)
    }
    return requireClaudeController(controller, binding).updateSessionPermissionMode(sessionId, mode)
  })
}

// ===== 流式追加消息 =====

/**
 * 在 Agent 流式中追加发送消息
 *
 * 使用 'now' 优先级立即注入 SDK 并持久化。
 */
export async function queueAgentMessage(
  input: AgentQueueMessageInput,
  _webContents: WebContents,
): Promise<string> {
  if (!runtimeFeaturePolicy.agentRuntimeRouter) {
    assertLegacyClaudePathAllowed(input.sessionId)
    return orchestrator.queueMessage(
      input.sessionId,
      input.userMessage,
      input.rawUserMessage,
      undefined,
      input.uuid,
      { interrupt: input.interrupt },
      input.mentionedSkills,
      input.mentionedMcpServers,
      input.mentionedSessionIds,
    )
  }
  return runtimeRouter.queueWithController(input, async (controller, binding) => {
    if (binding.kind === 'claude-sdk') {
      return requireClaudeController(controller, binding).queueMessage(input)
    }
    await controller.queue!(input)
    return input.uuid ?? randomUUID()
  })
}

// ===== 文件操作 =====

/**
 * 保存文件到 Agent session 工作目录
 *
 * 将 base64 编码的文件写入 session 的 cwd，供 Agent 通过 Read 工具读取。
 */
export function saveFilesToAgentSession(input: AgentSaveFilesInput): AgentSavedFile[] {
  const sessionDir = getAgentSessionWorkspacePath(input.workspaceSlug, input.sessionId)
  const results: AgentSavedFile[] = []
  const usedPaths = new Set<string>()

  for (const file of input.files) {
    let targetPath = join(sessionDir, file.filename)

    // 防止同名文件覆盖
    if (usedPaths.has(targetPath) || existsSync(targetPath)) {
      const dotIdx = file.filename.lastIndexOf('.')
      const baseName = dotIdx > 0 ? file.filename.slice(0, dotIdx) : file.filename
      const ext = dotIdx > 0 ? file.filename.slice(dotIdx) : ''
      let counter = 1
      let candidate = join(sessionDir, `${baseName}-${counter}${ext}`)
      while (usedPaths.has(candidate) || existsSync(candidate)) {
        counter++
        candidate = join(sessionDir, `${baseName}-${counter}${ext}`)
      }
      targetPath = candidate
    }
    usedPaths.add(targetPath)

    mkdirSync(dirname(targetPath), { recursive: true })

    // 防御性检查：base64 字符串长度估算是否超 100MB 限制
    // base64 编码膨胀率约 4/3，data.length * 0.75 ≈ 原始字节数
    if (file.data.length * 0.75 > MAX_ATTACHMENT_SIZE) {
      console.warn(`[Agent 服务] 文件超过 100MB 限制，跳过: ${file.filename} (预估 ${(file.data.length * 0.75 / 1024 / 1024).toFixed(1)}MB)`)
      continue
    }

    const buffer = Buffer.from(file.data, 'base64')
    writeFileSync(targetPath, buffer)

    const actualFilename = targetPath.slice(sessionDir.length + 1)
    results.push({ filename: actualFilename, targetPath })
    console.log(`[Agent 服务] 文件已保存: ${targetPath} (${buffer.length} bytes)`)
  }

  return results
}

/**
 * 保存文件到工作区文件目录
 *
 * 将 base64 编码的文件写入工作区 workspace-files/ 目录，所有会话均可访问。
 */
export function saveFilesToWorkspaceFiles(input: AgentSaveWorkspaceFilesInput): AgentSavedFile[] {
  const wsFilesDir = getWorkspaceFilesDir(input.workspaceSlug)
  const results: AgentSavedFile[] = []
  const usedPaths = new Set<string>()

  for (const file of input.files) {
    let targetPath = join(wsFilesDir, file.filename)

    // 防止同名文件覆盖
    if (usedPaths.has(targetPath) || existsSync(targetPath)) {
      const dotIdx = file.filename.lastIndexOf('.')
      const baseName = dotIdx > 0 ? file.filename.slice(0, dotIdx) : file.filename
      const ext = dotIdx > 0 ? file.filename.slice(dotIdx) : ''
      let counter = 1
      let candidate = join(wsFilesDir, `${baseName}-${counter}${ext}`)
      while (usedPaths.has(candidate) || existsSync(candidate)) {
        counter++
        candidate = join(wsFilesDir, `${baseName}-${counter}${ext}`)
      }
      targetPath = candidate
    }
    usedPaths.add(targetPath)

    mkdirSync(dirname(targetPath), { recursive: true })

    if (file.data.length * 0.75 > MAX_ATTACHMENT_SIZE) {
      console.warn(`[Agent 服务] 工作区文件超过 100MB 限制，跳过: ${file.filename} (预估 ${(file.data.length * 0.75 / 1024 / 1024).toFixed(1)}MB)`)
      continue
    }

    const buffer = Buffer.from(file.data, 'base64')
    writeFileSync(targetPath, buffer)

    const actualFilename = targetPath.slice(wsFilesDir.length + 1)
    results.push({ filename: actualFilename, targetPath })
    console.log(`[Agent 服务] 工作区文件已保存: ${targetPath} (${buffer.length} bytes)`)
  }

  return results
}
