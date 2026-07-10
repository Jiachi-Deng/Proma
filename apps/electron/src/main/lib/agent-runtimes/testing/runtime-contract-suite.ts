import { describe, expect, test } from 'bun:test'
import type {
  AgentQueueMessageInput,
  AgentRunResult,
  AgentRuntimeBinding,
  AgentRuntimeCapabilities,
  AgentRuntimeController,
  AgentRuntimeEvent,
  AgentSendInput,
} from '@proma/shared'

export interface AgentRuntimeContractHarness {
  controller: AgentRuntimeController
  binding: AgentRuntimeBinding
  input: AgentSendInput
  expectedCapabilities: AgentRuntimeCapabilities
  scriptedEventTypes: readonly string[]
  waitForRunStarted: () => Promise<void>
  completeRun: () => Promise<void>
  queuedMessages: () => readonly AgentQueueMessageInput[]
}

export type AgentRuntimeContractHarnessFactory = () => AgentRuntimeContractHarness

/** 可被 Claude、Codex controller 测试复用的 provider-neutral 生命周期断言。 */
export function defineAgentRuntimeContractTests(
  name: string,
  createHarness: AgentRuntimeContractHarnessFactory,
): void {
  describe(`${name} runtime contract`, () => {
    test('Given a scripted run When completed Then events are delivered in strict order', async () => {
      const harness = createHarness()
      const events: AgentRuntimeEvent[] = []

      try {
        expect(harness.controller.isActive(harness.input.sessionId)).toBe(false)
        const runPromise = harness.controller.run(harness.input, async (event) => {
          events.push(event)
        })

        await harness.waitForRunStarted()
        expect(harness.controller.isActive(harness.input.sessionId)).toBe(true)

        await harness.completeRun()
        const result = await runPromise

        expect(harness.controller.isActive(harness.input.sessionId)).toBe(false)
        expect(result.status).toBe('completed')
        expect(result.runtimeBinding).toEqual(harness.binding)
        expect(events.map((event) => event.type)).toEqual([
          'run.started',
          ...harness.scriptedEventTypes,
          'run.completed',
        ])
        expectRuntimeEventEnvelope(events, result, harness.binding)
      } finally {
        await harness.controller.dispose()
      }
    })

    test('Given an active run When stopped twice Then it emits one stopped terminal event', async () => {
      const harness = createHarness()
      const events: AgentRuntimeEvent[] = []

      try {
        const runPromise = harness.controller.run(harness.input, (event) => {
          events.push(event)
        })
        await harness.waitForRunStarted()

        await Promise.all([
          harness.controller.stop(harness.input.sessionId),
          harness.controller.stop(harness.input.sessionId),
        ])
        const result = await runPromise

        expect(result.status).toBe('stopped')
        expect(harness.controller.isActive(harness.input.sessionId)).toBe(false)
        expect(events.at(-1)?.type).toBe('run.stopped')
        expect(events.filter((event) => event.type === 'run.stopped')).toHaveLength(1)
        expectRuntimeEventEnvelope(events, result, harness.binding)
      } finally {
        await harness.controller.dispose()
      }
    })

    test('Given a full binding When capabilities are queried Then the configured set is returned', async () => {
      const harness = createHarness()

      try {
        expect(harness.controller.capabilities(harness.binding)).toEqual(
          harness.expectedCapabilities,
        )
      } finally {
        await harness.controller.dispose()
      }
    })

    test('Given an active run When queue is used Then capability policy is enforced below the caller', async () => {
      const harness = createHarness()
      const runPromise = harness.controller.run(harness.input, () => undefined)

      try {
        await harness.waitForRunStarted()
        const first: AgentQueueMessageInput = {
          sessionId: harness.input.sessionId,
          userMessage: 'first queued message',
          uuid: 'queue-1',
        }
        const second: AgentQueueMessageInput = {
          sessionId: harness.input.sessionId,
          userMessage: 'second queued message',
          uuid: 'queue-2',
        }

        if (harness.expectedCapabilities.queue) {
          expect(harness.controller.queue).toBeFunction()
          await harness.controller.queue?.(first)
          await harness.controller.queue?.(second)
          expect(harness.queuedMessages().map((message) => message.uuid)).toEqual([
            'queue-1',
            'queue-2',
          ])
          expect(harness.controller.isActive(harness.input.sessionId)).toBe(true)
        } else {
          expect(harness.controller.queue).toBeFunction()
          await expect(harness.controller.queue?.(first)).rejects.toThrow(/queue capability/)
          expect(harness.queuedMessages()).toHaveLength(0)
        }

        await harness.completeRun()
        expect((await runPromise).status).toBe('completed')
      } finally {
        await harness.controller.dispose()
      }
    })

    test('Given an active run When disposed Then active state is cleared and later runs reject', async () => {
      const harness = createHarness()
      const events: AgentRuntimeEvent[] = []
      const runPromise = harness.controller.run(harness.input, (event) => {
        events.push(event)
      })

      try {
        await harness.waitForRunStarted()
        await Promise.all([
          harness.controller.dispose(),
          harness.controller.dispose(),
        ])
        const result = await runPromise

        expect(result.status).toBe('stopped')
        expect(harness.controller.isActive(harness.input.sessionId)).toBe(false)
        expect(events.at(-1)?.type).toBe('run.stopped')
        await expect(harness.controller.run(harness.input, () => undefined)).rejects.toThrow(
          /dispose/,
        )
      } finally {
        await harness.controller.dispose()
      }
    })
  })
}

function expectRuntimeEventEnvelope(
  events: readonly AgentRuntimeEvent[],
  result: AgentRunResult,
  binding: AgentRuntimeBinding,
): void {
  expect(events.length).toBeGreaterThanOrEqual(2)
  expect(events.map((event) => event.sequence)).toEqual(
    events.map((_, index) => index + 1),
  )
  expect(new Set(events.map((event) => event.eventId)).size).toBe(events.length)

  for (const event of events) {
    expect(event.schemaVersion).toBe(1)
    expect(event.runId).toBe(result.runId)
    expect(event.runtime).toBe(binding.kind)
    expect(event.sessionId).toBe(result.sessionId)
    expect(event.providerSessionId).toBe(binding.providerSessionId)
    expect(Number.isFinite(event.timestamp)).toBe(true)
    expect('payload' in event).toBe(true)
  }
}
