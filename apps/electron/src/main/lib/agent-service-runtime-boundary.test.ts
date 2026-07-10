import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import * as ts from 'typescript'

const source = readFileSync(new URL('./agent-service.ts', import.meta.url), 'utf-8')
const sourceFile = ts.createSourceFile(
  'agent-service.ts',
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TS,
)

describe('Agent service runtime boundary', () => {
  test('creates and registers the Codex host only behind codexRuntime', () => {
    const hostInitializer = variableInitializer('codexRuntimeHost')
    expect(ts.isConditionalExpression(hostInitializer)).toBe(true)
    if (!ts.isConditionalExpression(hostInitializer)) return

    expect(compact(hostInitializer.condition.getText(sourceFile))).toBe(
      'runtimeFeaturePolicy.codexRuntime',
    )
    expect(compact(hostInitializer.whenTrue.getText(sourceFile))).toMatch(
      /^createCodexRuntimeHost\s*\(\s*\{/,
    )
    expect(compact(hostInitializer.whenFalse.getText(sourceFile))).toMatch(
      /^(?:null|undefined)$/,
    )
    expect(hostInitializer.whenTrue.getText(sourceFile)).toContain(
      'interactionService: agentHostInteractionService',
    )
    expect(hostInitializer.whenTrue.getText(sourceFile)).toContain(
      'hostInteractionsEnabled: runtimeFeaturePolicy.codexWorkspaceWrite',
    )

    const routerOptions = runtimeRouterOptions()
    const controllers = propertyInitializer(routerOptions, 'controllers').getText(sourceFile)
    expect(controllers).toContain('claudeRuntimeController')
    expect(controllers).toMatch(
      /\.\.\.\(\s*codexRuntimeHost\s*\?\s*\[\s*codexRuntimeHost\.controller\s*\]\s*:\s*\[\s*\]\s*\)/,
    )
    expect(propertyInitializer(routerOptions, 'enabled').getText(sourceFile)).toContain(
      "'codex-app-server': runtimeFeaturePolicy.codexRuntime",
    )
    expect(source).not.toContain('new CodexRuntimeController(')
  })

  test('creates Presentation migration only behind its flag and contains cache failures', () => {
    const initializer = variableInitializer('agentPresentationRebuildService')
    expect(ts.isConditionalExpression(initializer)).toBe(true)
    if (!ts.isConditionalExpression(initializer)) return

    expect(compact(initializer.condition.getText(sourceFile))).toBe(
      'runtimeFeaturePolicy.agentPresentationV2',
    )
    expect(initializer.whenTrue.getText(sourceFile)).toContain(
      'new AgentPresentationRebuildService',
    )
    expect(initializer.whenTrue.getText(sourceFile)).toContain(
      'new PresentationSidecarStore(getAgentPresentationsRootPath())',
    )
    expect(compact(initializer.whenFalse.getText(sourceFile))).toMatch(/^(?:null|undefined)$/)

    const rebuild = functionBody('rebuildAgentPresentationIfEnabled')
    expect(rebuild).toContain('if (!service) return')
    expect(rebuild).toContain('await service.rebuildSession({')
    expect(rebuild).toContain('resolveAgentSessionRuntimeBinding(session).kind')
    expect(rebuild).toContain('fallbackTimestamp: session.createdAt')
    expect(rebuild).toContain('catch')
    expect(rebuild).not.toContain('throw')

    const history = functionBody('getAgentSessionRuntimeSDKMessages')
    expect(countOccurrences(history, 'rebuildAgentPresentationIfEnabled(sessionId)')).toBe(0)

    const presentation = functionBody('getAgentSessionPresentationItems')
    expect(presentation).toContain('await rebuildAgentPresentationIfEnabled(sessionId)')
    expect(presentation).toContain('snapshot ? [...snapshot.items] : null')
    expect(presentation).not.toContain('PresentationSidecarStore')
  })

  test('selects runtimes only from persisted runtimeBinding, never from modelId', () => {
    const routerOptions = runtimeRouterOptions()
    expect(compact(propertyInitializer(routerOptions, 'resolveBinding').getText(sourceFile))).toBe(
      'resolveRouterRuntimeBinding',
    )
    expect(compact(propertyInitializer(routerOptions, 'createDefaultBinding').getText(sourceFile))).toBe(
      'resolveDefaultRuntimeBinding',
    )

    const bindingResolver = functionBody('resolveRouterRuntimeBinding')
    expect(bindingResolver).toContain('hostRuntimeSession(sessionId)?.binding')
    expect(bindingResolver).toContain('getAgentSessionMeta(sessionId)?.runtimeBinding')
    expect(bindingResolver).not.toMatch(/\bmodel(?:Id|Name)?\b/i)

    const defaultBinding = functionBody('resolveDefaultRuntimeBinding')
    expect(defaultBinding).toContain('hostRuntimeSession(sessionId)')
    expect(defaultBinding).toContain('resolveAgentSessionRuntimeBinding(meta)')
    expect(defaultBinding).toContain('createDefaultClaudeRuntimeBinding()')
    expect(defaultBinding).not.toMatch(/\bmodel(?:Id|Name)?\b/i)
    expect(defaultBinding).not.toContain("'codex-app-server'")
    expect(functionBody('runAgentWithCallbacks')).not.toContain('input.modelId')
  })

  test('keeps Host module sessions private and requires every high-risk gate', () => {
    const bridge = compact(variableInitializer('hostAgentRuntimeBridge').getText(sourceFile))
    expect(bridge).toContain('runtimeFeaturePolicy.hostAgentBroker')
    expect(bridge).toContain('runtimeFeaturePolicy.codexWorkspaceWrite')
    expect(bridge).toContain('codexRuntimeHost')
    expect(bridge).toContain('runtimeRouter.run(input, sink)')
    expect(bridge).toContain('runtimeRouter.releaseSession(sessionId)')

    const persistMessages = functionBody('persistRuntimeMessages')
    expect(persistMessages).toContain('if (hostRuntimeSession(sessionId)) return')
    expect(persistMessages).toContain('appendSDKMessages(sessionId, messages)')

    const emit = functionBody('emitRuntimePayload')
    expect(emit).toContain('if (hostRuntimeSession(sessionId)) return')
    expect(emit).toContain('eventBus.emit(sessionId, payload)')

    const codexBinding = functionBody('resolveCodexRuntimeBinding')
    expect(codexBinding.indexOf('hostRuntimeSession(sessionId)')).toBeLessThan(
      codexBinding.indexOf('getAgentSessionMeta(sessionId)'),
    )
    const runConfig = functionBody('resolveCodexRunConfig')
    expect(runConfig).toContain('hostRuntimeSessionRegistry.resolveRunConfig(input)')

    const hostBinding = functionBody('createHostAgentRuntimeBinding')
    expect(hostBinding).toContain('CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION')
    expect(hostBinding).toContain('host.profileStore.getRuntimeProfile(setup.profileId)')
    expect(hostBinding).not.toContain('CODEX_READ_ONLY_CAPABILITY_SET_VERSION')

    const broker = variableInitializer('agentHostBrokerServer').getText(sourceFile)
    expect(broker).toContain('agentHostRuntimeExecutor && agentHostModuleGrantService')
    expect(broker).toContain('new HostAgentBrokerServer')
    expect(broker).not.toContain('.start(')

    const access = variableInitializer('openDesignHostAgentAccess').getText(sourceFile)
    expect(access).toContain('agentHostBrokerServer.start()')
    expect(access).toContain("moduleId: 'open-design'")
    expect(access).toContain('agentHostAppGrantCoordinator.revokeLifecycle(lifecycleId)')
  })

  test('rejects Codex headless runs before either runtime execution branch', () => {
    const headlessRun = functionText('runAgentHeadless')
    expect(headlessRun).toMatch(
      /await\s+runAgentWithCallbacks\([\s\S]*,\s*'headless'\s*\)/,
    )

    const controlledRun = functionText('runAgentWithCallbacks')
    expect(controlledRun).toContain("requiredCapability?: 'headless'")

    const routed = routedBranch('runAgentWithCallbacks', 'runtimeRouter.runWithController')
    expect(compact(routed)).toContain(
      'requiredCapability && !controller.capabilities(binding)[requiredCapability]',
    )
    expect(routed).toContain('throw new Error')
    expect(routed.indexOf('controller.capabilities(binding)')).toBeLessThan(
      routed.indexOf("binding.kind === 'claude-sdk'"),
    )
    expect(routed).not.toContain('orchestrator.')
  })

  test('routes queue generically while keeping Claude-only permission and rewind isolated', () => {
    const queued = routedBranch('queueAgentMessage', 'runtimeRouter.queueWithController')
    expect(queued).toContain("binding.kind === 'claude-sdk'")
    expect(queued).toContain('requireClaudeController(controller, binding).queueMessage(input)')
    expect(queued).toContain('controller.queue!(input)')
    expect(queued).toContain('input.uuid ?? randomUUID()')
    expect(queued).not.toContain('orchestrator.queueMessage')

    const permission = routedBranch('updateAgentPermissionMode', 'runtimeRouter.withController')
    expect(permission).toContain('!controller.capabilities(binding).approvals')
    expect(permission).toContain('throw new Error')
    expect(permission).toContain('requireClaudeController(controller, binding)')
    expect(permission).not.toContain('orchestrator.updateSessionPermissionMode')

    const rewind = routedBranch('rewindAgentSession', 'runtimeRouter.withController')
    expect(rewind).toContain('!controller.capabilities(binding).fileRewind')
    expect(rewind).toContain('throw new Error')
    expect(rewind).toContain('requireClaudeController(controller, binding)')
    expect(rewind).not.toContain('orchestrator.rewindSession')
  })

  test('derives Codex cwd from persisted workspace and session paths', () => {
    const hostInitializer = variableInitializer('codexRuntimeHost').getText(sourceFile)
    expect(hostInitializer).toContain('resolveRunConfig: resolveCodexRunConfig')

    const resolver = functionText('resolveCodexRunConfig')
    const compactResolver = compact(resolver)
    expect(compactResolver).toContain(
      'const session = getAgentSessionMeta(input.sessionId)',
    )
    expect(compactResolver).toContain('const workspaceId = session.workspaceId')
    expect(compactResolver).toContain('const workspace = getAgentWorkspace(workspaceId)')
    expect(resolver).toMatch(
      /getAgentSessionWorkspacePath\(\s*workspace\.slug,\s*session\.id\s*\)/,
    )
    expect(compactResolver).toContain(
      'input.workspaceId !== undefined && input.workspaceId !== workspaceId',
    )
    expect(compactResolver).toContain('cwd: canonicalSessionRoot')
    expect(resolver).toContain('realpathSync')
    expect(resolver).toContain('assertStrictDescendant')
    expect(resolver).not.toContain('input.cwd')
    expect(resolver).not.toMatch(/const\s+workspaceId\s*=\s*input\.workspaceId/)
    expect(resolver).not.toMatch(/cwd\s*:\s*input\./)
    expect(resolver).not.toContain('process.cwd()')
    expect(resolver).not.toContain('input.channelId')
    expect(resolver).toContain('input.modelId')
    expect(resolver).toContain('resolveAgentSessionRuntimeBinding(session)')
    expect(resolver).toContain('CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION')
    expect(resolver).toContain('getWorkspaceMcpConfig(workspace.slug)')
    expect(resolver).toContain('adaptWorkspaceMcpConfigToCodexMcpServers')
    expect(resolver).toContain('...(mcpServers ? { mcpServers } : {})')
    expect(resolver).not.toContain('Object.keys(mcpServers).length > 0')
    expect(resolver).not.toContain('CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION')
  })

  test('keeps Claude runWithCallbacks while Codex uses the hidden host controller', () => {
    const routed = routedBranch('runAgentWithCallbacks', 'runtimeRouter.runWithController')
    expect(routed).toContain("binding.kind === 'claude-sdk'")
    expect(routed).toContain(
      'requireClaudeController(controller, binding).runWithCallbacks(input, callbacks)',
    )
    expect(routed).toContain(
      'runCodexWithCallbacks(requireCodexController(controller, binding), input, callbacks)',
    )
    expect(routed.indexOf("binding.kind === 'claude-sdk'")).toBeLessThan(
      routed.indexOf('runCodexWithCallbacks('),
    )

    expect(countOccurrences(functionBody('runAgent'), 'runAgentWithCallbacks(')).toBe(1)
    expect(countOccurrences(functionBody('runAgentHeadless'), 'runAgentWithCallbacks(')).toBe(1)
  })

  test('keeps the disabled-router rollback path Claude-only', () => {
    const guard = functionBody('assertLegacyClaudePathAllowed')
    expect(guard).toContain('getAgentSessionMeta(sessionId)?.runtimeBinding')
    expect(guard).toContain("!binding || binding.kind === 'claude-sdk'")
    expect(guard).toContain('不能执行已绑定的 ${binding.kind} 会话')

    expect(functionBody('runAgentWithCallbacks')).toContain(
      'assertLegacyClaudePathAllowed(input.sessionId)',
    )
    expect(functionBody('queueAgentMessage')).toContain(
      'assertLegacyClaudePathAllowed(input.sessionId)',
    )
    for (const name of ['stopAgent', 'rewindAgentSession', 'updateAgentPermissionMode']) {
      expect(functionBody(name)).toContain('assertLegacyClaudePathAllowed(sessionId)')
    }
  })

  test('routes lifecycle operations by session binding', () => {
    expect(functionBody('stopAgent')).toContain('runtimeRouter.stop(sessionId)')
    expect(functionBody('isRuntimeSessionActive')).toContain('runtimeRouter.isActive(sessionId)')
    expect(functionBody('stopAllAgents')).toContain('runtimeRouter.dispose()')
  })

  test('closes runtime interaction lifecycles before disposing the shared broker', () => {
    const shutdown = functionBody('stopAllAgents')
    const hostGrantDispose = shutdown.indexOf('agentHostAppGrantCoordinator?.dispose()')
    const hostBrokerClose = shutdown.indexOf('agentHostBrokerServer?.close()')
    const routerDispose = shutdown.indexOf('runtimeDisposal = runtimeRouter.dispose()')
    const brokerDispose = shutdown.indexOf('agentHostInteractionService.dispose()', routerDispose)

    expect(hostGrantDispose).toBeGreaterThan(-1)
    expect(hostBrokerClose).toBeGreaterThan(hostGrantDispose)
    expect(routerDispose).toBeGreaterThan(hostBrokerClose)
    expect(routerDispose).toBeGreaterThan(-1)
    expect(brokerDispose).toBeGreaterThan(routerDispose)
    expect(shutdown).toContain('await codexRuntimeHost?.setup.dispose()')
    expect(shutdown).toContain('await runtimeDisposal')
    expect(shutdown).toContain('hostRuntimeSessionRegistry.dispose()')
  })

  test('rebuilds inactive Codex SDKMessage cache from Runtime Events without fallback', () => {
    const recovery = functionBody('getAgentSessionRuntimeSDKMessages')
    expect(recovery).toContain("binding?.kind !== 'codex-app-server'")
    expect(countOccurrences(recovery, 'runtimeRouter.isActive(sessionId)')).toBe(2)
    expect(recovery).toContain('codexRuntimeHost.recoverSession(sessionId)')
    expect(recovery).toContain('needsProjectionRebuild(cached, recovered.messages)')
    expect(recovery).toContain('replaceAgentSessionSDKMessages(sessionId, recovered.messages)')
    expect(recovery).not.toContain('claudeRuntimeController')
    expect(recovery).not.toContain('orchestrator')
  })

  test('allows a new Codex binding only on an idle empty session', () => {
    const binding = functionBody('bindInternalCodexRuntimeSession')
    expect(binding).toContain('meta.sdkSessionId')
    expect(binding).toContain('getAgentSessionSDKMessages(sessionId).length > 0')
    expect(binding).toContain('isRuntimeSessionActive(sessionId)')
    expect(binding).toContain('只能绑定空会话')
    expect(binding).toContain('runtimeFeaturePolicy.codexWorkspaceWrite')
    expect(binding).toContain('CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION')
    expect(binding).toContain('CODEX_READ_ONLY_CAPABILITY_SET_VERSION')
    expect(binding.indexOf('meta.runtimeBinding !== undefined')).toBeLessThan(
      binding.indexOf('CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION'),
    )
  })

  test('keeps MCP OAuth profile-bound in main and never returns the authorization URL', () => {
    const context = functionBody('resolveCodexRuntimeMcpContext')
    expect(context).toContain('resolveCodexRuntimeBinding(sessionId)')
    expect(context).toContain('CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION')
    expect(context).toContain('host.controller.capabilities(binding).mcp')
    expect(context).toContain('binding.providerSessionId')
    expect(context).toContain('resolveCodexRunConfig({')
    expect(context).toContain("channelId: 'codex-runtime-mcp'")
    expect(context).toContain('resumeContext: Object.freeze({')
    expect(context).toContain('mcpServers: runConfig.mcpServers')

    const status = functionBody('getCodexRuntimeMcpStatus')
    expect(status).toContain('resolveCodexRuntimeMcpContext(sessionId)')
    expect(status).toContain('host.mcp.listStatus')
    expect(status).toContain('context.resumeContext')
    expect(status).toContain('toolNames: Object.freeze([...status.toolNames])')
    expect(status).toContain('return Object.freeze(statuses.map')

    const start = functionBody('startCodexRuntimeMcpOAuth')
    expect(start).toContain('host.mcp.startOAuth')
    expect(start).toContain('context.resumeContext')
    expect(start).toContain('await shell.openExternal(started.authorizationUrl)')
    expect(start).toContain('host.mcp.cancelOAuth(context.profileId, serverName)')
    expect(start).toContain('return { sessionId, serverName }')
    expect(start).not.toMatch(/return\s+\{[^}]*authorizationUrl/)

    const owner = functionBody('requireCodexRuntimeMcpFlowOwner')
    for (const field of ['sessionId', 'profileId', 'providerSessionId', 'serverName']) {
      expect(owner).toContain(`owner.${field}`)
    }
    expect(functionBody('waitForCodexRuntimeMcpOAuth')).toContain(
      'codexRuntimeMcpFlows.delete(flowKey)',
    )
    expect(functionBody('cancelCodexRuntimeMcpOAuth')).toContain(
      'requireCodexRuntimeMcpFlowOwner(sessionId, serverName)',
    )
    expect(functionBody('startCodexChatgptLogin')).toContain(
      'cancelAllCodexRuntimeMcpFlows()',
    )
    expect(functionBody('loginCodexWithApiKey')).toContain(
      'cancelAllCodexRuntimeMcpFlows()',
    )
    expect(functionBody('logoutCodexAccount')).toContain(
      'cancelAllCodexRuntimeMcpFlows()',
    )
    expect(functionBody('stopAllAgents')).toContain(
      'cancelAllCodexRuntimeMcpFlows()',
    )
  })
})

function namedFunction(name: string): ts.FunctionDeclaration {
  for (const statement of sourceFile.statements) {
    if (
      ts.isFunctionDeclaration(statement)
      && statement.name?.text === name
      && statement.body
    ) {
      return statement
    }
  }
  throw new Error(`Expected top-level function ${name} in agent-service.ts`)
}

function functionText(name: string): string {
  return namedFunction(name).getText(sourceFile)
}

function functionBody(name: string): string {
  const declaration = namedFunction(name)
  if (!declaration.body) throw new Error(`Expected ${name} to have a body`)
  return declaration.body.getText(sourceFile)
}

function variableInitializer(name: string): ts.Expression {
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (
        ts.isIdentifier(declaration.name)
        && declaration.name.text === name
        && declaration.initializer
      ) {
        return declaration.initializer
      }
    }
  }
  throw new Error(`Expected top-level variable ${name} in agent-service.ts`)
}

function runtimeRouterOptions(): ts.ObjectLiteralExpression {
  const initializer = variableInitializer('runtimeRouter')
  if (!ts.isNewExpression(initializer) || initializer.expression.getText(sourceFile) !== 'RuntimeRouter') {
    throw new Error('Expected runtimeRouter to be constructed with RuntimeRouter')
  }
  const options = initializer.arguments?.[0]
  if (!options || !ts.isObjectLiteralExpression(options)) {
    throw new Error('Expected RuntimeRouter options object')
  }
  return options
}

function propertyInitializer(
  object: ts.ObjectLiteralExpression,
  name: string,
): ts.Expression {
  for (const property of object.properties) {
    if (!ts.isPropertyAssignment(property)) continue
    const propertyName = ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)
      ? property.name.text
      : undefined
    if (propertyName === name) return property.initializer
  }
  throw new Error(`Expected property ${name}`)
}

function routedBranch(functionName: string, marker: string): string {
  const body = functionBody(functionName)
  const index = body.indexOf(marker)
  if (index === -1) {
    throw new Error(`Expected ${functionName} to contain ${marker}`)
  }
  return body.slice(index)
}

function compact(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function countOccurrences(value: string, needle: string): number {
  return value.split(needle).length - 1
}
