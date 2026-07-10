import { describe, expect, test } from 'bun:test'
import type {
  AgentQueueMessageInput,
  AgentRunResult,
  AgentRuntimeBinding,
  AgentRuntimeCapabilities,
  AgentRuntimeController,
  AgentRuntimeEventSink,
  AgentRuntimeKind,
  AgentSendInput,
} from '@proma/shared'
import {
  RuntimeRouter,
  RuntimeRouterError,
} from './runtime-router'

const NO_CAPABILITIES: AgentRuntimeCapabilities = {
  textStreaming: false,
  reasoning: false,
  usage: false,
  history: false,
  interrupt: false,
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
}

const input: AgentSendInput = {
  sessionId: 'session-1',
  userMessage: 'hello',
  channelId: 'channel-1',
}

describe('RuntimeRouter', () => {
  test('does not persist a legacy Claude binding until the first run', async () => {
    const controller = new StubRuntimeController('claude-sdk')
    const harness = createRouterHarness([controller])

    expect(harness.router.bindingFor(input.sessionId).kind).toBe('claude-sdk')
    expect(harness.router.capabilities(input.sessionId)).toEqual(NO_CAPABILITIES)
    expect(harness.router.isActive(input.sessionId)).toBe(false)
    await harness.router.stop(input.sessionId)
    expect(harness.bindCalls).toHaveLength(0)

    await harness.router.run(input, () => undefined)
    expect(harness.bindCalls).toHaveLength(1)
    expect(harness.bindCalls[0]?.binding.kind).toBe('claude-sdk')
  })

  test('routes an existing Codex binding without falling back to Claude', async () => {
    const claude = new StubRuntimeController('claude-sdk')
    const codex = new StubRuntimeController('codex-app-server')
    const codexBinding = binding('codex-app-server', { profileId: 'chatgpt' })
    codex.resultBinding = codexBinding
    const harness = createRouterHarness([claude, codex], codexBinding)

    const result = await harness.router.run(input, () => undefined)

    expect(result.runtimeBinding.kind).toBe('codex-app-server')
    expect(codex.runCalls).toBe(1)
    expect(claude.runCalls).toBe(0)
    expect(harness.bindCalls).toHaveLength(0)
  })

  test('fails explicitly when the bound controller is missing', async () => {
    const harness = createRouterHarness(
      [new StubRuntimeController('claude-sdk')],
      binding('codex-app-server'),
    )

    await expect(harness.router.run(input, () => undefined)).rejects.toMatchObject({
      code: 'controller_missing',
    })
  })

  test('kill switches block execution but never block active cleanup', async () => {
    const controller = new StubRuntimeController('claude-sdk', { queue: true })
    controller.active = true
    const harness = createRouterHarness([controller])
    harness.router.setRuntimeKilled('claude-sdk', true)

    await expect(harness.router.run(input, () => undefined)).rejects.toMatchObject({
      code: 'runtime_killed',
    })
    await expect(harness.router.queue({
      sessionId: input.sessionId,
      userMessage: 'queued',
    })).rejects.toMatchObject({ code: 'runtime_killed' })
    expect(harness.router.isActive(input.sessionId)).toBe(true)
    await harness.router.stop(input.sessionId)
    expect(controller.stopCalls).toBe(1)
    expect(harness.bindCalls).toHaveLength(0)
  })

  test('enforces queue capability even when a controller implements queue', async () => {
    const harness = createRouterHarness([new StubRuntimeController('claude-sdk')])

    await expect(harness.router.queue({
      sessionId: input.sessionId,
      userMessage: 'queued',
    })).rejects.toMatchObject({ code: 'queue_unsupported' })
  })

  test('keeps queue compatibility results inside a routed controller operation', async () => {
    const controller = new StubRuntimeController('claude-sdk', { queue: true })
    const harness = createRouterHarness([controller])

    const result = await harness.router.queueWithController({
      sessionId: input.sessionId,
      userMessage: 'queued',
    }, async (selected) => {
      expect(selected).toBe(controller)
      return 'queue-uuid'
    })

    expect(result).toBe('queue-uuid')
    expect(harness.bindCalls).toHaveLength(0)
  })

  test('rejects a run that changes immutable binding identity', async () => {
    const controller = new StubRuntimeController('claude-sdk')
    controller.resultBinding = binding('claude-sdk', { profileId: 'other-profile' })
    const harness = createRouterHarness([controller])

    await expect(harness.router.run(input, () => undefined)).rejects.toMatchObject({
      code: 'binding_mismatch',
    })
  })

  test('persists a provider session ID returned by the runtime exactly once', async () => {
    const controller = new StubRuntimeController('claude-sdk')
    const expected = binding('claude-sdk')
    controller.resultBinding = { ...expected, providerSessionId: 'provider-1' }
    const harness = createRouterHarness([controller], expected)

    await harness.router.run(input, () => undefined)

    expect(harness.bindCalls).toEqual([{
      sessionId: input.sessionId,
      binding: { ...expected, providerSessionId: 'provider-1' },
    }])
    expect(harness.router.bindingFor(input.sessionId).providerSessionId).toBe('provider-1')
  })

  test('uses the controlled executor without bypassing binding or route validation', async () => {
    const controller = new StubRuntimeController('claude-sdk')
    const harness = createRouterHarness([controller])
    let received: AgentRuntimeController | undefined

    const result = await harness.router.runWithController(input, async (selected, selectedBinding) => {
      received = selected
      return runResult(selectedBinding)
    })

    expect(received).toBe(controller)
    expect(result.status).toBe('completed')
    expect(harness.bindCalls).toHaveLength(1)
  })

  test('releases an inactive ephemeral binding cache but never an active session', () => {
    const controller = new StubRuntimeController('codex-app-server')
    const initial = binding('codex-app-server', { profileId: 'profile-1' })
    const harness = createRouterHarness([controller], initial)
    expect(harness.router.bindingFor(input.sessionId).profileId).toBe('profile-1')

    controller.active = true
    expect(() => harness.router.releaseSession(input.sessionId)).toThrow(
      expect.objectContaining({ code: 'session_active' }),
    )

    controller.active = false
    harness.bindings.set(input.sessionId, binding('codex-app-server', { profileId: 'profile-2' }))
    expect(harness.router.bindingFor(input.sessionId).profileId).toBe('profile-1')
    expect(harness.router.releaseSession(input.sessionId)).toBe(true)
    expect(harness.router.bindingFor(input.sessionId).profileId).toBe('profile-2')
    expect(harness.router.releaseSession('uncached-session')).toBe(false)
  })

  test('rejects use after dispose and disposes every registered controller once', async () => {
    const claude = new StubRuntimeController('claude-sdk')
    const codex = new StubRuntimeController('codex-app-server')
    const harness = createRouterHarness([claude, codex])

    await Promise.all([harness.router.dispose(), harness.router.dispose()])

    expect(claude.disposeCalls).toBe(1)
    expect(codex.disposeCalls).toBe(1)
    expect(() => harness.router.bindingFor(input.sessionId)).toThrow(RuntimeRouterError)
  })
})

class StubRuntimeController implements AgentRuntimeController {
  readonly capabilitiesValue: AgentRuntimeCapabilities
  active = false
  runCalls = 0
  stopCalls = 0
  queueCalls = 0
  disposeCalls = 0
  resultBinding?: AgentRuntimeBinding

  constructor(
    readonly kind: AgentRuntimeKind,
    capabilities: Partial<AgentRuntimeCapabilities> = {},
  ) {
    this.capabilitiesValue = { ...NO_CAPABILITIES, ...capabilities }
  }

  capabilities(): AgentRuntimeCapabilities {
    return { ...this.capabilitiesValue }
  }

  async run(
    runInput: AgentSendInput,
    _sink: AgentRuntimeEventSink,
  ): Promise<AgentRunResult> {
    this.runCalls += 1
    return {
      ...runResult(this.resultBinding ?? binding(this.kind)),
      sessionId: runInput.sessionId,
    }
  }

  async stop(): Promise<void> {
    this.stopCalls += 1
    this.active = false
  }

  async queue(_queued: AgentQueueMessageInput): Promise<void> {
    this.queueCalls += 1
  }

  isActive(): boolean {
    return this.active
  }

  async dispose(): Promise<void> {
    this.disposeCalls += 1
  }
}

function createRouterHarness(
  controllers: readonly AgentRuntimeController[],
  initialBinding?: AgentRuntimeBinding,
) {
  const bindings = new Map<string, AgentRuntimeBinding>()
  if (initialBinding) bindings.set(input.sessionId, initialBinding)
  const bindCalls: Array<{ sessionId: string; binding: AgentRuntimeBinding }> = []
  const router = new RuntimeRouter({
    controllers,
    resolveBinding: (sessionId) => bindings.get(sessionId),
    bindBinding: (sessionId, nextBinding) => {
      const current = bindings.get(sessionId)
      const persisted = current?.providerSessionId === undefined
        ? { ...current, ...nextBinding }
        : current ?? nextBinding
      bindings.set(sessionId, persisted)
      bindCalls.push({ sessionId, binding: persisted })
      return persisted
    },
    createDefaultBinding: () => binding('claude-sdk'),
  })
  return { router, bindings, bindCalls }
}

function binding(
  kind: AgentRuntimeKind,
  overrides: Partial<AgentRuntimeBinding> = {},
): AgentRuntimeBinding {
  return {
    schemaVersion: 1,
    kind,
    profileId: kind === 'claude-sdk' ? 'claude-default' : 'codex-default',
    adapterVersion: 'adapter-v1',
    capabilitySetVersion: 'capabilities-v1',
    boundAt: 100,
    ...overrides,
  }
}

function runResult(runtimeBinding: AgentRuntimeBinding): AgentRunResult {
  return {
    runId: 'run-1',
    sessionId: input.sessionId,
    runtimeBinding,
    status: 'completed',
  }
}
