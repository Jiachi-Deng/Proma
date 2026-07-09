import { describe, expect, test } from 'bun:test'
import type {
  AgentRuntimeBinding,
  AgentRuntimeCapabilities,
  AgentRuntimeController,
  AgentRuntimeEvent,
  AgentRuntimeEventSink,
  AgentRuntimeKind,
  AgentSendInput,
} from '@proma/shared'
import {
  createFakeRuntimeCapabilities,
  DeterministicFakeRuntimeController,
  type DeterministicFakeRuntimeOptions,
} from './testing/deterministic-fake-runtime'
import {
  defineAgentRuntimeContractTests,
  type AgentRuntimeContractHarness,
} from './testing/runtime-contract-suite'

const scriptedEvents = [
  {
    type: 'message.delta',
    itemId: 'message-1',
    payload: { delta: 'hello' },
  },
  {
    type: 'usage.updated',
    payload: { inputTokens: 3, outputTokens: 5 },
  },
] as const

const claudeCapabilities = createFakeRuntimeCapabilities({
  textStreaming: true,
  reasoning: true,
  usage: true,
  history: true,
  interrupt: true,
  queue: true,
  commandExecution: true,
  fileChanges: true,
  webSearch: true,
  approvals: true,
  requestUserInput: true,
  mcp: true,
  fork: true,
  fileRewind: true,
  automation: true,
  headless: true,
  delegation: true,
  backgroundTasks: true,
})

const codexCapabilities = createFakeRuntimeCapabilities({
  textStreaming: true,
  reasoning: true,
  usage: true,
  history: true,
  interrupt: true,
})

defineAgentRuntimeContractTests('Claude SDK fake', () => createHarness({
  kind: 'claude-sdk',
  capabilities: claudeCapabilities,
  binding: {
    profileId: 'claude-profile',
    adapterVersion: 'claude-fake-v1',
    capabilitySetVersion: 'claude-phase-0',
    boundAt: 100,
    binaryVersion: '0.3.201',
    protocolVersion: 'sdk-v1',
  },
}))

defineAgentRuntimeContractTests('Codex app-server fake', () => createHarness({
  kind: 'codex-app-server',
  capabilities: codexCapabilities,
  binding: {
    profileId: 'chatgpt-default',
    adapterVersion: 'codex-fake-v1',
    capabilitySetVersion: 'codex-read-only-phase-0',
    boundAt: 200,
    binaryVersion: '0.139.0',
    protocolVersion: '0.139.0',
  },
}))

describe('DeterministicFakeRuntimeController', () => {
  test('Given an async event sink When one delivery is blocked Then later events wait for it', async () => {
    const controller = new DeterministicFakeRuntimeController({
      kind: 'codex-app-server',
      capabilities: codexCapabilities,
      events: scriptedEvents,
    })
    const input = createRunInput('backpressure-session')
    const deltaGate = createDeferred()
    const usageDelivered = createDeferred()
    const eventTypes: string[] = []

    const runPromise = controller.run(input, async (event) => {
      eventTypes.push(event.type)
      if (event.type === 'message.delta') await deltaGate.promise
      if (event.type === 'usage.updated') usageDelivered.resolve()
    })

    try {
      await controller.waitForRunStarted(input.sessionId)
      expect(eventTypes).toEqual(['run.started', 'message.delta'])

      deltaGate.resolve()
      await usageDelivered.promise
      expect(eventTypes).toEqual(['run.started', 'message.delta', 'usage.updated'])

      await controller.completeRun(input.sessionId)
      expect((await runPromise).status).toBe('completed')
    } finally {
      deltaGate.resolve()
      await controller.dispose()
    }
  })

  test('Given binding-aware capabilities When profiles differ Then the fake returns configured sets', async () => {
    const controller = new DeterministicFakeRuntimeController({
      kind: 'claude-sdk',
      capabilities: claudeCapabilities,
      capabilitiesForBinding: (binding, defaults) => ({
        ...defaults,
        queue: binding.profileId === 'queue-enabled',
      }),
    })

    try {
      const enabledBinding = {
        ...controller.bindingFor('session-1'),
        profileId: 'queue-enabled',
      }
      const restrictedBinding = {
        ...enabledBinding,
        profileId: 'restricted',
        capabilitySetVersion: 'restricted-v1',
      }

      expect(controller.capabilities(enabledBinding).queue).toBe(true)
      expect(controller.capabilities(restrictedBinding).queue).toBe(false)
    } finally {
      await controller.dispose()
    }
  })

  test('Given either locked kind When a controller is injected Then the caller stays provider-neutral', async () => {
    const controllers = [
      new DeterministicFakeRuntimeController({
        kind: 'claude-sdk',
        capabilities: claudeCapabilities,
        binding: { binaryVersion: '0.3.201' },
      }),
      new DeterministicFakeRuntimeController({
        kind: 'codex-app-server',
        capabilities: codexCapabilities,
        binding: { protocolVersion: '0.139.0' },
      }),
    ]

    for (const controller of controllers) {
      const input = createRunInput(`injected-${controller.kind}`)
      const binding = controller.bindingFor(input.sessionId)
      const events: AgentRuntimeEvent[] = []
      const invocation = invokeController(
        controller,
        binding,
        input,
        (event) => { events.push(event) },
      )

      try {
        await controller.waitForRunStarted(input.sessionId)
        await controller.completeRun(input.sessionId)
        const result = await invocation.result

        expect(invocation.capabilities).toEqual(controller.capabilities(binding))
        expect(result.runtimeBinding.kind).toBe(controller.kind)
        expect(events.every((event) => event.runtime === controller.kind)).toBe(true)
      } finally {
        await controller.dispose()
      }
    }
  })
})

function createHarness(options: {
  kind: AgentRuntimeKind
  capabilities: AgentRuntimeCapabilities
  binding: NonNullable<DeterministicFakeRuntimeOptions['binding']>
}): AgentRuntimeContractHarness {
  const controller = new DeterministicFakeRuntimeController({
    ...options,
    events: scriptedEvents,
  })
  const input = createRunInput('contract-session')

  return {
    controller,
    binding: controller.bindingFor(input.sessionId),
    input,
    expectedCapabilities: options.capabilities,
    scriptedEventTypes: scriptedEvents.map((event) => event.type),
    waitForRunStarted: () => controller.waitForRunStarted(input.sessionId),
    completeRun: () => controller.completeRun(input.sessionId),
    queuedMessages: () => controller.queuedMessagesFor(input.sessionId),
  }
}

function createRunInput(sessionId: string): AgentSendInput {
  return {
    sessionId,
    userMessage: 'run the contract fixture',
    channelId: 'fixture-channel',
  }
}

function invokeController(
  controller: AgentRuntimeController,
  binding: AgentRuntimeBinding,
  input: AgentSendInput,
  eventSink: AgentRuntimeEventSink,
): {
  capabilities: AgentRuntimeCapabilities
  result: ReturnType<AgentRuntimeController['run']>
} {
  return {
    capabilities: controller.capabilities(binding),
    result: controller.run(input, eventSink),
  }
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}
