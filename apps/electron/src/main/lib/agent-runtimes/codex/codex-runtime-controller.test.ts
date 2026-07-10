import { describe, expect, test } from 'bun:test'
import type {
  AgentQueueMessageInput,
  AgentRuntimeBinding,
  AgentRuntimeController,
  AgentRuntimeEvent,
  AgentSendInput,
} from '@proma/shared'
import type {
  AppServerNotification,
  AppServerNotificationHandler,
} from './app-server-transport'
import type {
  CodexAppServerClientTransport,
  CodexAppServerProfile,
  CodexAppServerProfileLease,
  CodexAppServerTurnLease,
} from './app-server-supervisor'
import type {
  CodexHostInteractionRunInput,
  CodexHostInteractionRunLifecycle,
} from './codex-host-interaction-coordinator'
import type { CodexMcpServersConfig } from './codex-mcp-config'
import { CodexCompatProjector } from './codex-compat-projector'
import {
  CODEX_RUNTIME_CAPABILITIES,
  CODEX_WORKSPACE_WRITE_CAPABILITIES,
  CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
  CODEX_WORKSPACE_WRITE_V2_CAPABILITIES,
  CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION,
  CodexRuntimeController,
  type CodexRuntimeControllerOptions,
  type CodexRuntimeEventStore,
  type CodexRuntimeSupervisor,
} from './codex-runtime-controller'

const input: AgentSendInput = {
  sessionId: 'session-1',
  userMessage: 'Explain the repository without changing it.',
  channelId: 'channel-1',
}

const newThreadBinding: AgentRuntimeBinding = {
  schemaVersion: 1,
  kind: 'codex-app-server',
  profileId: 'profile-default',
  adapterVersion: '1',
  capabilitySetVersion: 'codex-read-only-v1',
  boundAt: 100,
  binaryVersion: '0.139.0',
  protocolVersion: '0.139.0-stable',
}

const workspaceWriteBinding: AgentRuntimeBinding = {
  ...newThreadBinding,
  capabilitySetVersion: CODEX_WORKSPACE_WRITE_CAPABILITY_SET_VERSION,
}

const workspaceWriteV2Binding: AgentRuntimeBinding = {
  ...newThreadBinding,
  capabilitySetVersion: CODEX_WORKSPACE_WRITE_V2_CAPABILITY_SET_VERSION,
}

describe('CodexRuntimeController', () => {
  test('starts a new read-only thread, buffers response races, filters notifications, and persists before delivery', async () => {
    const trace: string[] = []
    const transport = new FakeTransport()
    transport.beforeThreadResponse = () => {
      transport.emit('account/updated', { account: { plan: 'plus' } })
      transport.emit('future/threadEvent', { threadId: 'other-thread', value: 'drop' })
      transport.emit('future/threadEvent', { threadId: 'thread-new', value: 'keep' })
      transport.emit('thread/started', { thread: { id: 'thread-new' } })
    }
    transport.beforeTurnResponse = () => {
      transport.emit('turn/started', {
        threadId: 'thread-new',
        turn: { id: 'turn-1', status: 'inProgress' },
      })
      transport.emit('item/agentMessage/delta', {
        threadId: 'thread-new',
        turnId: 'old-turn',
        itemId: 'old-item',
        delta: 'drop',
      })
      transport.emit('item/agentMessage/delta', {
        threadId: 'thread-new',
        turnId: 'turn-1',
        itemId: 'message-1',
        delta: 'early',
      })
    }
    const harness = createHarness({ transport, trace })

    const runPromise = harness.controller.run(input, async (event) => {
      trace.push(`sink:${event.sequence}:${event.type}`)
      harness.delivered.push(event)
    })
    await waitForRequest(transport, 'turn/start')

    transport.emit('item/reasoning/textDelta', {
      threadId: 'thread-new',
      turnId: 'turn-1',
      itemId: 'reasoning-1',
      contentIndex: 0,
      delta: 'because',
    })
    transport.complete('completed')
    const result = await runPromise

    expect(result).toEqual({
      runId: 'run-1',
      sessionId: input.sessionId,
      runtimeBinding: { ...newThreadBinding, providerSessionId: 'thread-new' },
      status: 'completed',
    })
    expect(transport.trace.indexOf('subscribe')).toBeLessThan(
      transport.trace.indexOf('request:thread/start'),
    )
    expect(transport.requests.map(({ method }) => method)).toEqual([
      'thread/start',
      'turn/start',
    ])
    expect(transport.requestParams('thread/start')).toEqual({
      cwd: '/workspace/project',
      model: 'gpt-5-codex',
      approvalPolicy: 'never',
      sandbox: 'read-only',
    })
    expect(transport.requestParams('turn/start')).toEqual({
      threadId: 'thread-new',
      input: [{
        type: 'text',
        text: input.userMessage,
        text_elements: [],
      }],
      cwd: '/workspace/project',
      model: 'gpt-5-codex',
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    })

    expect(harness.store.events.map(({ type }) => type)).toEqual([
      'run.started',
      'provider.unknown',
      'thread.started',
      'user.message',
      'turn.started',
      'message.delta',
      'reasoning.delta',
      'turn.completed',
      'run.completed',
    ])
    expect(harness.store.events.map(({ sequence }) => sequence)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9,
    ])
    expect(harness.persistedBindings).toEqual([{
      sessionId: input.sessionId,
      binding: { ...newThreadBinding, providerSessionId: 'thread-new' },
    }])
    expect(harness.store.events[0]?.providerSessionId).toBeUndefined()
    expect(harness.store.events.slice(1).every((event) => (
      event.providerSessionId === 'thread-new'
    ))).toBe(true)
    expect(JSON.stringify(harness.store.events)).not.toContain('drop')
    expect(JSON.stringify(harness.store.events)).not.toContain('account/updated')

    const expectedTrace = harness.store.events.flatMap((event) => [
      `append:${event.sequence}:${event.type}`,
      `after:${event.sequence}:${event.type}`,
      `sink:${event.sequence}:${event.type}`,
    ])
    expect(trace).toEqual(expectedTrace)
    expect(harness.supervisor.profileReleaseCount).toBe(1)
    expect(harness.supervisor.turnReleaseCount).toBe(1)
    expect(transport.subscriberCount).toBe(0)
  })

  test('orders Host lifecycle bindings before notification delivery and preserves raw provider facts', async () => {
    const operationTrace: string[] = []
    const lifecycle = new FakeHostInteractionLifecycle(operationTrace)
    const transport = new FakeTransport()
    transport.beforeThreadResponse = () => {
      operationTrace.push('provider:thread-response-chunk')
      transport.emit('account/updated', { account: { plan: 'plus' } })
      transport.emit('thread/started', { thread: { id: 'thread-new' } })
      transport.emit('future/threadEvent', { threadId: 'other-thread', value: 'drop' })
    }
    transport.beforeTurnResponse = () => {
      operationTrace.push('provider:turn-response-chunk')
      transport.emit('turn/started', {
        threadId: 'thread-new',
        turn: { id: 'turn-1', status: 'inProgress' },
      })
      transport.emit('item/agentMessage/delta', {
        threadId: 'thread-new',
        turnId: 'old-turn',
        itemId: 'old-item',
        delta: 'drop',
      })
      transport.emit('item/agentMessage/delta', {
        threadId: 'thread-new',
        turnId: 'turn-1',
        itemId: 'message-1',
        delta: 'early',
      })
    }
    const harness = createHarness({
      ...workspaceWriteHarnessOptions(lifecycle),
      transport,
      operationTrace,
    })

    const runPromise = harness.controller.run(input, event => {
      harness.delivered.push(event)
    })
    await waitForTrace(operationTrace, 'host:bind-turn:turn-1')

    transport.emit('serverRequest/resolved', {
      threadId: 'thread-new',
      requestId: 'private-provider-request-1',
    })
    transport.emit('item/reasoning/textDelta', {
      threadId: 'thread-new',
      turnId: 'turn-1',
      itemId: 'reasoning-1',
      contentIndex: 0,
      delta: 'because',
    })
    transport.complete('completed')
    const result = await runPromise

    expect(result.status).toBe('completed')
    expect(transport.requestParams('thread/start')).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
    })
    expect(transport.requestParams('turn/start')).toMatchObject({
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandboxPolicy: {
        type: 'workspaceWrite',
        writableRoots: [],
        networkAccess: false,
        excludeTmpdirEnvVar: true,
        excludeSlashTmp: true,
      },
    })
    expect(lifecycle.beginInputs).toEqual([{
      profileId: 'profile-default',
      sessionId: input.sessionId,
      runId: 'run-1',
      workspaceRoot: '/workspace/project',
    }])
    expect(operationTrace.indexOf('resolve-run-config')).toBeLessThan(
      operationTrace.indexOf('resolve-profile'),
    )
    expect(operationTrace.indexOf('resolve-profile')).toBeLessThan(
      operationTrace.indexOf('host:begin'),
    )
    expect(operationTrace.indexOf('persist-provider-thread')).toBeLessThan(
      operationTrace.indexOf('host:bind-thread:thread-new'),
    )
    expect(operationTrace.indexOf('provider:turn-response-chunk')).toBeLessThan(
      operationTrace.indexOf('host:bind-turn:turn-1'),
    )
    expect(operationTrace.indexOf('host:bind-turn:turn-1')).toBeLessThan(
      operationTrace.indexOf('host:observe:turn/started'),
    )
    expect(operationTrace.indexOf('host:bind-turn:turn-1')).toBeLessThan(
      operationTrace.indexOf('host:observe:item/agentMessage/delta'),
    )

    expect(lifecycle.notifications.map(notification => notification.method)).toEqual([
      'thread/started',
      'turn/started',
      'item/agentMessage/delta',
      'serverRequest/resolved',
      'item/reasoning/textDelta',
      'turn/completed',
    ])
    expect(lifecycle.closeCalls).toEqual([{
      runId: 'run-1',
      reason: 'turn_completed',
    }])
    expect(lifecycle.activeRuns.size).toBe(0)

    const providerEvent = harness.store.events.find(event => (
      event.type === 'provider.unknown'
      && (event.payload as { method?: unknown }).method === 'serverRequest/resolved'
    ))
    expect(providerEvent).toBeDefined()
    expect(providerEvent?.payload).toEqual({
      method: 'serverRequest/resolved',
      params: {
        threadId: 'thread-new',
        requestId: 'private-provider-request-1',
      },
    })
    expect(providerEvent).not.toHaveProperty('providerRequestId')
    expect(providerEvent).not.toHaveProperty('requestId')
    expect(new CodexCompatProjector().project(providerEvent!)).toEqual([])
    expect(JSON.stringify(harness.store.events)).not.toContain('old-item')
  })

  test('resumes an existing thread without changing its binding', async () => {
    const binding = { ...newThreadBinding, providerSessionId: 'thread-existing' }
    const harness = createHarness({ binding })

    const runPromise = harness.controller.run(input, (event) => {
      harness.delivered.push(event)
    })
    await waitForRequest(harness.transport, 'turn/start')
    harness.transport.complete('completed', 'thread-existing')
    const result = await runPromise

    expect(harness.transport.requests.map(({ method }) => method)).toEqual([
      'thread/resume',
      'turn/start',
    ])
    expect(harness.transport.requestParams('thread/resume')).toEqual({
      threadId: 'thread-existing',
      cwd: '/workspace/project',
      model: 'gpt-5-codex',
      approvalPolicy: 'never',
      sandbox: 'read-only',
    })
    expect(result.runtimeBinding).toEqual(binding)
    expect(result.status).toBe('completed')
    expect(harness.persistedBindings).toEqual([])
  })

  test('injects the exact frozen MCP snapshot into thread/start', async () => {
    const lifecycle = new FakeHostInteractionLifecycle()
    const mcpServers = createMcpServersSnapshot('start-secret')
    const harness = createHarness({
      ...workspaceWriteV2HarnessOptions(lifecycle),
      resolveRunConfig: async () => ({
        cwd: '/workspace/project',
        model: 'gpt-5-codex',
        mcpServers,
      }),
    })

    const runPromise = harness.controller.run(input, event => {
      harness.delivered.push(event)
    })
    await waitForRequest(harness.transport, 'turn/start')
    harness.transport.complete('completed')
    await expect(runPromise).resolves.toMatchObject({ status: 'completed' })

    expect(harness.transport.requestParams('thread/start')).toEqual({
      cwd: '/workspace/project',
      model: 'gpt-5-codex',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
      config: { mcp_servers: mcpServers },
    })
    expect((harness.transport.requestParams('thread/start') as {
      config: { mcp_servers: CodexMcpServersConfig }
    }).config.mcp_servers).toBe(mcpServers)
  })

  test('injects the exact frozen MCP snapshot into thread/resume', async () => {
    const lifecycle = new FakeHostInteractionLifecycle()
    const mcpServers = createMcpServersSnapshot('resume-secret')
    const binding = {
      ...workspaceWriteV2Binding,
      providerSessionId: 'thread-existing',
    }
    const harness = createHarness({
      ...workspaceWriteV2HarnessOptions(lifecycle),
      binding,
      resolveRunConfig: async () => ({
        cwd: '/workspace/project',
        model: 'gpt-5-codex',
        mcpServers,
      }),
    })

    const runPromise = harness.controller.run(input, event => {
      harness.delivered.push(event)
    })
    await waitForRequest(harness.transport, 'turn/start')
    harness.transport.complete('completed', 'thread-existing')
    await expect(runPromise).resolves.toMatchObject({ status: 'completed' })

    expect(harness.transport.requestParams('thread/resume')).toEqual({
      threadId: 'thread-existing',
      cwd: '/workspace/project',
      model: 'gpt-5-codex',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'user',
      sandbox: 'workspace-write',
      config: { mcp_servers: mcpServers },
    })
    expect((harness.transport.requestParams('thread/resume') as {
      config: { mcp_servers: CodexMcpServersConfig }
    }).config.mcp_servers).toBe(mcpServers)
  })

  test('rejects MCP config for old capability sets before profile acquisition without leaking secrets', async () => {
    const secret = 'mcp-old-v1-secret-value'
    const operationTrace: string[] = []
    const lifecycle = new FakeHostInteractionLifecycle()
    const mcpServers = createMcpServersSnapshot(secret)
    const harness = createHarness({
      ...workspaceWriteHarnessOptions(lifecycle),
      operationTrace,
      resolveRunConfig: async () => ({
        cwd: '/workspace/project',
        model: 'gpt-5-codex',
        mcpServers,
      }),
    })

    const result = await harness.controller.run(input, event => {
      harness.delivered.push(event)
    })

    expect(result).toMatchObject({
      status: 'failed',
      error: 'Codex MCP configuration requires an MCP-capable binding',
    })
    expect(operationTrace).toEqual(['resolve-run-config'])
    expect(harness.supervisor.profiles).toEqual([])
    expect(harness.transport.requests).toEqual([])
    expect(JSON.stringify({ result, events: harness.store.events })).not.toContain(secret)
  })

  test('rejects mutable MCP snapshots before profile acquisition', async () => {
    const lifecycle = new FakeHostInteractionLifecycle()
    const mutableTopLevel = {
      docs: Object.freeze({
        url: 'https://mcp.example.test',
        required: false,
        default_tools_approval_mode: 'prompt' as const,
      }),
    } as CodexMcpServersConfig
    const frozenTopLevelWithMutableEntry = Object.freeze({
      docs: {
        url: 'https://mcp.example.test',
        required: false,
        default_tools_approval_mode: 'prompt' as const,
      },
    }) as CodexMcpServersConfig

    for (const [mcpServers, expectedError] of [
      [mutableTopLevel, 'Codex MCP configuration must be a frozen object snapshot'],
      [frozenTopLevelWithMutableEntry, 'Codex MCP server entries must be frozen object snapshots'],
    ] as const) {
      const harness = createHarness({
        ...workspaceWriteV2HarnessOptions(lifecycle),
        resolveRunConfig: async () => ({ cwd: '/workspace/project', mcpServers }),
      })

      const result = await harness.controller.run(input, () => undefined)
      expect(result).toMatchObject({ status: 'failed', error: expectedError })
      expect(harness.supervisor.profiles).toEqual([])
      expect(harness.transport.requests).toEqual([])
    }
  })

  test('fails instead of accepting a different resumed thread', async () => {
    const binding = { ...newThreadBinding, providerSessionId: 'thread-existing' }
    const transport = new FakeTransport()
    transport.resumeResponseThreadId = 'thread-different'
    const harness = createHarness({ binding, transport })

    const result = await harness.controller.run(input, (event) => {
      harness.delivered.push(event)
    })

    expect(result).toMatchObject({
      status: 'failed',
      runtimeBinding: binding,
      error: expect.stringContaining('different thread'),
    })
    expect(harness.store.events.map(({ type }) => type)).toEqual([
      'run.started',
      'run.failed',
    ])
    expect(transport.requests.map(({ method }) => method)).toEqual(['thread/resume'])
  })

  test('maps idempotent stop to one turn/interrupt and waits for interrupted completion', async () => {
    const lifecycle = new FakeHostInteractionLifecycle()
    const harness = createHarness(workspaceWriteHarnessOptions(lifecycle))
    const runPromise = harness.controller.run(input, (event) => {
      harness.delivered.push(event)
    })
    await waitForRequest(harness.transport, 'turn/start')

    const firstStop = harness.controller.stop(input.sessionId)
    const secondStop = harness.controller.stop(input.sessionId)
    expect(firstStop).toBe(secondStop)
    await Promise.all([firstStop, secondStop])

    expect(harness.transport.requests.filter(({ method }) => (
      method === 'turn/interrupt'
    ))).toHaveLength(1)
    expect(harness.transport.requestParams('turn/interrupt')).toEqual({
      threadId: 'thread-new',
      turnId: 'turn-1',
    })

    harness.transport.complete('interrupted')
    const result = await runPromise
    expect(result.status).toBe('stopped')
    expect(harness.store.events.at(-1)?.type).toBe('run.stopped')
    expect(harness.store.events.filter(({ type }) => type === 'run.stopped')).toHaveLength(1)
    expect(lifecycle.closeCalls).toEqual([{
      runId: 'run-1',
      reason: 'interrupted',
    }])
    expect(lifecycle.activeRuns.size).toBe(0)
    expect(harness.controller.isActive(input.sessionId)).toBe(false)

    await harness.controller.stop(input.sessionId)
    expect(harness.transport.requests.filter(({ method }) => (
      method === 'turn/interrupt'
    ))).toHaveLength(1)
  })

  test('steers an active workspace-write turn without persisting queue-only metadata', async () => {
    const rawSecret = 'raw-queue-secret-value'
    const clientUuid = 'queue-client-uuid'
    const queuedMessage = 'Focus on the failing tests first.'
    const lifecycle = new FakeHostInteractionLifecycle()
    const harness = createHarness(workspaceWriteV2HarnessOptions(lifecycle))
    const runPromise = harness.controller.run(input, event => {
      harness.delivered.push(event)
    })
    await waitForRequest(harness.transport, 'turn/start')
    const persistedEventCount = harness.store.events.length

    await expect(harness.controller.queue({
      sessionId: input.sessionId,
      userMessage: queuedMessage,
      rawUserMessage: rawSecret,
      uuid: clientUuid,
      interrupt: false,
    })).resolves.toBeUndefined()

    expect(harness.transport.requestParams('turn/steer')).toEqual({
      threadId: 'thread-new',
      input: [{
        type: 'text',
        text: queuedMessage,
        text_elements: [],
      }],
      expectedTurnId: 'turn-1',
    })
    expect(harness.transport.requests.filter(({ method }) => (
      method === 'turn/interrupt'
    ))).toHaveLength(0)
    expect(harness.store.events).toHaveLength(persistedEventCount)
    expect(JSON.stringify(harness.transport.requestParams('turn/steer'))).not.toContain(rawSecret)
    expect(JSON.stringify(harness.transport.requestParams('turn/steer'))).not.toContain(clientUuid)
    expect(JSON.stringify(harness.store.events)).not.toContain(rawSecret)

    harness.transport.complete('completed')
    await expect(runPromise).resolves.toMatchObject({ status: 'completed' })
  })

  test('fails closed when queue has no active run or the active turn id is not ready', async () => {
    const lifecycle = new FakeHostInteractionLifecycle()
    const inactive = createHarness(workspaceWriteHarnessOptions(lifecycle))
    await expect(inactive.controller.queue({
      sessionId: input.sessionId,
      userMessage: 'Do not send this.',
    })).rejects.toThrow('requires an active workspace-write turn')
    expect(inactive.transport.requests).toEqual([])

    const transport = new FakeTransport()
    transport.deferTurnStartResponse()
    const pending = createHarness({
      ...workspaceWriteV2HarnessOptions(new FakeHostInteractionLifecycle()),
      transport,
    })
    const runPromise = pending.controller.run(input, event => {
      pending.delivered.push(event)
    })
    await waitForRequest(transport, 'turn/start')

    try {
      await expect(pending.controller.queue({
        sessionId: input.sessionId,
        userMessage: 'Do not send this either.',
      })).rejects.toThrow('verified threadId and turnId')
      expect(transport.requests.filter(({ method }) => method === 'turn/steer')).toEqual([])
    } finally {
      transport.resolveTurnStartResponse()
    }

    transport.complete('completed')
    await expect(runPromise).resolves.toMatchObject({ status: 'completed' })
  })

  test('enforces versioned workspace-write queue capability below the caller', async () => {
    const readOnly = createHarness()
    const readOnlyRun = readOnly.controller.run(input, event => {
      readOnly.delivered.push(event)
    })
    await waitForRequest(readOnly.transport, 'turn/start')

    await expect(readOnly.controller.queue({
      sessionId: input.sessionId,
      userMessage: 'Do not steer a read-only turn.',
    })).rejects.toThrow('queue capability requires a workspace-write binding')
    expect(readOnly.transport.requests.filter(({ method }) => method === 'turn/steer')).toEqual([])

    readOnly.transport.complete('completed')
    await expect(readOnlyRun).resolves.toMatchObject({ status: 'completed' })

    const legacy = createHarness(workspaceWriteHarnessOptions(
      new FakeHostInteractionLifecycle(),
    ))
    const legacyRun = legacy.controller.run(input, event => {
      legacy.delivered.push(event)
    })
    await waitForRequest(legacy.transport, 'turn/start')

    await expect(legacy.controller.queue({
      sessionId: input.sessionId,
      userMessage: 'Do not upgrade a legacy workspace-write binding in place.',
    })).rejects.toThrow('queue capability requires a workspace-write binding')
    expect(legacy.transport.requests.filter(({ method }) => method === 'turn/steer')).toEqual([])

    legacy.transport.complete('completed')
    await expect(legacyRun).resolves.toMatchObject({ status: 'completed' })
  })

  test('rejects interrupt, mentions, and custom queue capabilities without side effects', async () => {
    const secret = 'queue-capability-secret'
    const lifecycle = new FakeHostInteractionLifecycle()
    const harness = createHarness(workspaceWriteV2HarnessOptions(lifecycle))
    const runPromise = harness.controller.run(input, event => {
      harness.delivered.push(event)
    })
    await waitForRequest(harness.transport, 'turn/start')

    await expect(harness.controller.queue({
      sessionId: input.sessionId,
      userMessage: 'Interrupt and continue.',
      interrupt: true,
    })).rejects.toThrow('turn/steer cannot preserve interrupt semantics')

    const mentionInputs: AgentQueueMessageInput[] = [
      {
        sessionId: input.sessionId,
        userMessage: 'Use a skill.',
        mentionedSkills: [secret],
      },
      {
        sessionId: input.sessionId,
        userMessage: 'Use an MCP server.',
        mentionedMcpServers: [secret],
      },
      {
        sessionId: input.sessionId,
        userMessage: 'Mention another session.',
        mentionedSessionIds: [secret],
      },
    ]
    for (const queued of mentionInputs) {
      await expect(harness.controller.queue(queued)).rejects.toThrow(
        'does not support mentions or custom input capabilities',
      )
    }

    const customInput = {
      sessionId: input.sessionId,
      userMessage: 'Use a custom capability.',
      customMcpServers: { private: { token: secret } },
    } as AgentQueueMessageInput
    await expect(harness.controller.queue(customInput)).rejects.toThrow(
      'does not support mentions or custom input capabilities',
    )

    expect(harness.transport.requests.filter(({ method }) => (
      method === 'turn/steer' || method === 'turn/interrupt'
    ))).toEqual([])
    expect(JSON.stringify(harness.store.events)).not.toContain(secret)

    harness.transport.complete('completed')
    await expect(runPromise).resolves.toMatchObject({ status: 'completed' })
  })

  test('redacts provider failures and rejects a steer response for another turn', async () => {
    const providerSecret = 'provider-steer-secret'
    const lifecycle = new FakeHostInteractionLifecycle()
    const transport = new FakeTransport()
    transport.turnSteerError = new Error(providerSecret)
    const harness = createHarness({
      ...workspaceWriteV2HarnessOptions(lifecycle),
      transport,
    })
    const runPromise = harness.controller.run(input, event => {
      harness.delivered.push(event)
    })
    await waitForRequest(transport, 'turn/start')

    const providerFailure = await harness.controller.queue({
      sessionId: input.sessionId,
      userMessage: 'Steer safely.',
    }).then(
      () => undefined,
      error => error as Error,
    )
    expect(providerFailure?.message).toBe('Codex turn/steer request failed')
    expect(providerFailure?.message).not.toContain(providerSecret)

    transport.turnSteerError = undefined
    transport.turnSteerResponseTurnId = 'turn-other'
    await expect(harness.controller.queue({
      sessionId: input.sessionId,
      userMessage: 'Keep the active turn precondition.',
    })).rejects.toThrow('accepted a different active turn')
    expect(transport.requests.filter(({ method }) => method === 'turn/steer')).toHaveLength(2)
    expect(JSON.stringify(harness.store.events)).not.toContain(providerSecret)

    transport.complete('completed')
    await expect(runPromise).resolves.toMatchObject({ status: 'completed' })
  })

  test('closes an early-stopped run exactly once after a later lifecycle begin', async () => {
    const configStarted = createDeferred<void>()
    const configResult = createDeferred<{ cwd: string; model: string }>()
    const lifecycle = new FakeHostInteractionLifecycle()
    const harness = createHarness({
      ...workspaceWriteHarnessOptions(lifecycle),
      resolveRunConfig: () => {
        configStarted.resolve(undefined)
        return configResult.promise
      },
    })

    const runPromise = harness.controller.run(input, event => {
      harness.delivered.push(event)
    })
    await configStarted.promise
    const stopPromise = harness.controller.stop(input.sessionId)
    expect(lifecycle.beginInputs).toEqual([])

    configResult.resolve({
      cwd: '/workspace/project',
      model: 'gpt-5-codex',
    })
    await waitForRequest(harness.transport, 'turn/start')
    await stopPromise
    harness.transport.complete('interrupted')
    const result = await runPromise

    expect(result.status).toBe('stopped')
    expect(lifecycle.beginInputs).toHaveLength(1)
    expect(lifecycle.closeCalls).toEqual([{
      runId: 'run-1',
      reason: 'interrupted',
    }])
    expect(lifecycle.activeRuns.size).toBe(0)
    expect(harness.controller.isActive(input.sessionId)).toBe(false)
  })

  test('maps provider terminal statuses to Host lifecycle close reasons', async () => {
    const cases = [
      { status: 'completed', expected: 'turn_completed' },
      { status: 'interrupted', expected: 'interrupted' },
      { status: 'failed', expected: 'runtime_exited' },
    ] as const

    for (const testCase of cases) {
      const lifecycle = new FakeHostInteractionLifecycle()
      const harness = createHarness(workspaceWriteHarnessOptions(lifecycle))
      const runPromise = harness.controller.run(input, event => {
        harness.delivered.push(event)
      })
      await waitForRequest(harness.transport, 'turn/start')

      harness.transport.complete(testCase.status)
      await runPromise

      expect(lifecycle.closeCalls).toEqual([{
        runId: 'run-1',
        reason: testCase.expected,
      }])
      expect(lifecycle.activeRuns.size).toBe(0)
    }
  })

  test('keeps turn/completed authoritative while terminal delivery is backpressured', async () => {
    const harness = createHarness({ turnTimeout: 10 })
    const terminalDeliveryStarted = createDeferred<void>()
    const releaseTerminalDelivery = createDeferred<void>()
    const runPromise = harness.controller.run(input, async (event) => {
      harness.delivered.push(event)
      if (event.type !== 'turn.completed') return
      terminalDeliveryStarted.resolve(undefined)
      await releaseTerminalDelivery.promise
    })
    await waitForRequest(harness.transport, 'turn/start')

    harness.transport.complete('completed')
    await terminalDeliveryStarted.promise
    await Bun.sleep(20)
    releaseTerminalDelivery.resolve(undefined)
    const result = await runPromise

    expect(result.status).toBe('completed')
    expect(harness.store.events.at(-1)?.type).toBe('run.completed')
    expect(harness.store.events.some(({ type }) => type === 'run.failed')).toBe(false)
  })

  test('times out a pending turn lease and releases a late lease without starting it', async () => {
    const supervisor = new FakeSupervisor(new FakeTransport())
    supervisor.deferTurnAcquisition()
    const lifecycle = new FakeHostInteractionLifecycle()
    const harness = createHarness({
      ...workspaceWriteHarnessOptions(lifecycle),
      supervisor,
      turnTimeout: 10,
    })

    const result = await harness.controller.run(input, (event) => {
      harness.delivered.push(event)
    })

    expect(result).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('timed out'),
      runtimeBinding: { providerSessionId: 'thread-new' },
    })
    expect(supervisor.profileReleaseCount).toBe(1)
    expect(harness.transport.requests.map(({ method }) => method)).toEqual(['thread/start'])

    supervisor.resolveDeferredTurn()
    await Bun.sleep(0)
    expect(supervisor.turnReleaseCount).toBe(1)
    expect(harness.store.events.at(-1)?.type).toBe('run.failed')
    expect(lifecycle.closeCalls).toEqual([{
      runId: 'run-1',
      reason: 'runtime_exited',
    }])
    expect(harness.controller.isActive(input.sessionId)).toBe(false)
  })

  test('reports a transport crash once and does not replay the turn', async () => {
    const transport = new FakeTransport()
    transport.turnStartError = new Error('transport crashed')
    const lifecycle = new FakeHostInteractionLifecycle()
    const harness = createHarness({
      ...workspaceWriteHarnessOptions(lifecycle),
      transport,
    })

    const result = await harness.controller.run(input, (event) => {
      harness.delivered.push(event)
    })

    expect(result).toMatchObject({
      status: 'failed',
      error: 'transport crashed',
    })
    expect(transport.requests.map(({ method }) => method)).toEqual([
      'thread/start',
      'turn/start',
    ])
    expect(harness.store.events.map(({ type }) => type)).toEqual([
      'run.started',
      'user.message',
      'run.failed',
    ])
    expect(harness.supervisor.turnReleaseCount).toBe(1)
    expect(harness.supervisor.profileReleaseCount).toBe(1)
    expect(transport.subscriberCount).toBe(0)
    expect(lifecycle.closeCalls).toEqual([{
      runId: 'run-1',
      reason: 'runtime_exited',
    }])
  })

  test('exposes binding-scoped capabilities and disposes active work once', async () => {
    const lifecycle = new FakeHostInteractionLifecycle()
    const harness = createHarness(workspaceWriteHarnessOptions(lifecycle))
    const contract: AgentRuntimeController = harness.controller

    expect(harness.controller.capabilities(newThreadBinding)).toEqual(CODEX_RUNTIME_CAPABILITIES)
    expect(harness.controller.capabilities(workspaceWriteBinding)).toEqual(
      CODEX_WORKSPACE_WRITE_CAPABILITIES,
    )
    expect(harness.controller.capabilities(workspaceWriteV2Binding)).toEqual(
      CODEX_WORKSPACE_WRITE_V2_CAPABILITIES,
    )
    expect(contract.queue).toBeFunction()
    expect(() => harness.controller.capabilities({
      ...newThreadBinding,
      kind: 'claude-sdk',
    })).toThrow(/codex-app-server/)

    const runPromise = harness.controller.run(input, (event) => {
      harness.delivered.push(event)
    })
    await waitForRequest(harness.transport, 'turn/start')

    const firstDispose = harness.controller.dispose()
    const secondDispose = harness.controller.dispose()
    expect(firstDispose).toBe(secondDispose)
    await Promise.all([firstDispose, secondDispose])
    const result = await runPromise

    expect(result.status).toBe('stopped')
    expect(harness.store.events.at(-1)?.type).toBe('run.stopped')
    expect(harness.supervisor.disposeCalls).toBe(1)
    expect(harness.supervisor.turnReleaseCount).toBe(1)
    expect(harness.supervisor.profileReleaseCount).toBe(1)
    expect(lifecycle.closeCalls).toEqual([{
      runId: 'run-1',
      reason: 'app_shutdown',
    }])
    expect(lifecycle.activeRuns.size).toBe(0)
    expect(harness.controller.isActive(input.sessionId)).toBe(false)
    await expect(harness.controller.run(input, () => undefined)).rejects.toThrow(/disposed/)
  })

  test('fails before turn/start when provider thread persistence changes the binding', async () => {
    const harness = createHarness({
      persistProviderSessionBinding: (_sessionId, binding) => ({
        ...binding,
        providerSessionId: 'thread-other',
      }),
    })

    const result = await harness.controller.run(input, (event) => {
      harness.delivered.push(event)
    })
    expect(result).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('not persisted atomically'),
    })
    expect(harness.transport.requests.map(({ method }) => method)).toEqual(['thread/start'])
    expect(harness.store.events.map(({ type }) => type)).toEqual([
      'run.started',
      'run.failed',
    ])
  })

  test('rejects unsupported inputs and incompatible bindings below the caller', async () => {
    const unsupported = createHarness()
    await expect(unsupported.controller.run({
      ...input,
      additionalDirectories: ['/tmp/outside'],
    }, () => undefined)).rejects.toThrow('does not support')
    expect(unsupported.store.events).toEqual([])

    const incompatible = createHarness({
      binding: { ...newThreadBinding, protocolVersion: '0.139.0-experimental' },
    })
    await expect(incompatible.controller.run(input, () => undefined)).rejects.toThrow(
      'compatible codex-app-server',
    )
    expect(incompatible.store.events).toEqual([])
  })

  test('keeps legacy read-only sessions read-only when workspace-write is enabled', async () => {
    const lifecycle = new FakeHostInteractionLifecycle()
    const harness = createHarness({
      workspaceWriteEnabled: true,
      hostInteractionLifecycle: lifecycle,
    })
    const runPromise = harness.controller.run(input, event => {
      harness.delivered.push(event)
    })
    await waitForRequest(harness.transport, 'turn/start')

    expect(harness.transport.requestParams('thread/start')).toMatchObject({
      approvalPolicy: 'never',
      sandbox: 'read-only',
    })
    expect(harness.transport.requestParams('turn/start')).toMatchObject({
      approvalPolicy: 'never',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
    })
    expect(lifecycle.beginInputs).toEqual([])
    expect(lifecycle.notifications).toEqual([])

    harness.transport.complete('completed')
    await expect(runPromise).resolves.toMatchObject({ status: 'completed' })
    expect(lifecycle.closeCalls).toEqual([])
  })

  test('rejects workspace-write bindings before runtime acquisition when the kill switch is off', async () => {
    const harness = createHarness({ binding: workspaceWriteBinding })

    expect(() => harness.controller.capabilities(workspaceWriteBinding)).toThrow(
      'workspace-write execution policy is disabled',
    )
    await expect(harness.controller.run(input, () => undefined)).rejects.toThrow(
      'workspace-write execution policy is disabled',
    )
    expect(harness.store.events).toEqual([])
    expect(harness.supervisor.profiles).toEqual([])
    expect(harness.transport.requests).toEqual([])
  })

  test('requires a Host lifecycle before workspace-write can be enabled', () => {
    expect(() => createHarness({
      binding: workspaceWriteBinding,
      workspaceWriteEnabled: true,
    })).toThrow('requires a Host interaction lifecycle')
  })

  test('bounds notifications that arrive before thread correlation is available', async () => {
    const transport = new FakeTransport()
    transport.beforeThreadResponse = () => {
      transport.emit('account/updated', { index: 1 })
      transport.emit('account/updated', { index: 2 })
      transport.emit('account/updated', { index: 3 })
    }
    const harness = createHarness({ transport, maxBufferedNotifications: 2 })

    const result = await harness.controller.run(input, (event) => {
      harness.delivered.push(event)
    })
    expect(result).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('buffer exceeded 2'),
    })
    expect(transport.requests.map(({ method }) => method)).toEqual(['thread/start'])
    expect(harness.store.events.map(({ type }) => type)).toEqual([
      'run.started',
      'run.failed',
    ])
  })

  test('interrupts an active provider turn before surfacing delivery failure', async () => {
    const lifecycle = new FakeHostInteractionLifecycle()
    const harness = createHarness(workspaceWriteHarnessOptions(lifecycle))
    const runPromise = harness.controller.run(input, (event) => {
      if (event.type === 'message.delta') throw new Error('projection delivery failed')
    })
    await waitForRequest(harness.transport, 'turn/start')
    harness.transport.emit('item/agentMessage/delta', {
      threadId: 'thread-new',
      turnId: 'turn-1',
      itemId: 'message-1',
      delta: 'partial',
    })

    await expect(runPromise).rejects.toThrow('projection delivery failed')
    expect(harness.transport.requests.filter(({ method }) => (
      method === 'turn/interrupt'
    ))).toHaveLength(1)
    expect(lifecycle.closeCalls).toEqual([{
      runId: 'run-1',
      reason: 'runtime_exited',
    }])
    expect(harness.supervisor.turnReleaseCount).toBe(1)
    expect(harness.supervisor.profileReleaseCount).toBe(1)
  })
})

interface HarnessOptions {
  binding?: AgentRuntimeBinding
  transport?: FakeTransport
  supervisor?: FakeSupervisor
  trace?: string[]
  operationTrace?: string[]
  turnTimeout?: number
  persistProviderSessionBinding?: CodexRuntimeControllerOptions['persistProviderSessionBinding']
  resolveRunConfig?: CodexRuntimeControllerOptions['resolveRunConfig']
  hostInteractionLifecycle?: CodexHostInteractionRunLifecycle
  workspaceWriteEnabled?: boolean
  maxBufferedNotifications?: number
}

function createMcpServersSnapshot(secret: string): CodexMcpServersConfig {
  const headers = Object.freeze({ Authorization: `Bearer ${secret}` })
  const server = Object.freeze({
    url: 'https://mcp.example.test',
    http_headers: headers,
    required: false as const,
    default_tools_approval_mode: 'prompt' as const,
  })
  return Object.freeze({ docs: server })
}

function createHarness(options: HarnessOptions = {}) {
  const trace = options.trace ?? []
  const transport = options.transport ?? options.supervisor?.transport ?? new FakeTransport()
  const supervisor = options.supervisor ?? new FakeSupervisor(transport)
  const store = new FakeEventStore(trace)
  const delivered: AgentRuntimeEvent[] = []
  const persistedBindings: Array<{
    sessionId: string
    binding: AgentRuntimeBinding
  }> = []
  let eventId = 0
  let timestamp = 1_000

  const controllerOptions: CodexRuntimeControllerOptions = {
    bindingForSession: () => options.binding ?? newThreadBinding,
    persistProviderSessionBinding: (sessionId, binding) => {
      options.operationTrace?.push('persist-provider-thread')
      if (options.persistProviderSessionBinding) {
        return options.persistProviderSessionBinding(sessionId, binding)
      }
      persistedBindings.push({ sessionId, binding: { ...binding } })
      return binding
    },
    profileStore: {
      async getRuntimeProfile(id) {
        options.operationTrace?.push('resolve-profile')
        return { id, codexHome: `/tmp/codex/${id}` }
      },
    },
    supervisor,
    eventStore: store,
    resolveRunConfig: async (runInput) => {
      options.operationTrace?.push('resolve-run-config')
      return options.resolveRunConfig
        ? options.resolveRunConfig(runInput)
        : {
            cwd: '/workspace/project',
            model: 'gpt-5-codex',
          }
    },
    workspaceWriteEnabled: options.workspaceWriteEnabled,
    hostInteractionLifecycle: options.hostInteractionLifecycle,
    afterPersist(event) {
      trace.push(`after:${event.sequence}:${event.type}`)
    },
    createRunId: () => 'run-1',
    createEventId: () => `event-${++eventId}`,
    now: () => ++timestamp,
    turnTimeout: options.turnTimeout ?? 5_000,
    maxBufferedNotifications: options.maxBufferedNotifications,
  }

  return {
    controller: new CodexRuntimeController(controllerOptions),
    delivered,
    persistedBindings,
    store,
    supervisor,
    transport,
    trace,
  }
}

function workspaceWriteHarnessOptions(
  lifecycle: CodexHostInteractionRunLifecycle,
): HarnessOptions {
  return {
    binding: workspaceWriteBinding,
    workspaceWriteEnabled: true,
    hostInteractionLifecycle: lifecycle,
  }
}

function workspaceWriteV2HarnessOptions(
  lifecycle: CodexHostInteractionRunLifecycle,
): HarnessOptions {
  return {
    binding: workspaceWriteV2Binding,
    workspaceWriteEnabled: true,
    hostInteractionLifecycle: lifecycle,
  }
}

type HostCloseReason = Parameters<CodexHostInteractionRunLifecycle['closeRun']>[1]

class FakeHostInteractionLifecycle implements CodexHostInteractionRunLifecycle {
  readonly beginInputs: CodexHostInteractionRunInput[] = []
  readonly notifications: AppServerNotification[] = []
  readonly closeCalls: Array<{ runId: string; reason: HostCloseReason }> = []
  readonly activeRuns = new Set<string>()

  constructor(private readonly trace: string[] = []) {}

  beginRun(input: CodexHostInteractionRunInput): void {
    this.trace.push('host:begin')
    this.beginInputs.push({ ...input })
    this.activeRuns.add(input.runId)
  }

  bindThread(runId: string, threadId: string): void {
    this.trace.push(`host:bind-thread:${threadId}`)
    expect(this.activeRuns.has(runId)).toBe(true)
  }

  bindTurn(runId: string, turnId: string): void {
    this.trace.push(`host:bind-turn:${turnId}`)
    expect(this.activeRuns.has(runId)).toBe(true)
  }

  observeNotification(runId: string, notification: AppServerNotification): void {
    this.trace.push(`host:observe:${notification.method}`)
    expect(this.activeRuns.has(runId)).toBe(true)
    this.notifications.push(structuredClone(notification))
  }

  closeRun(runId: string, reason: HostCloseReason): void {
    this.trace.push(`host:close:${reason}`)
    this.closeCalls.push({ runId, reason })
    this.activeRuns.delete(runId)
  }
}

class FakeEventStore implements CodexRuntimeEventStore {
  readonly events: AgentRuntimeEvent[] = []

  constructor(private readonly trace: string[]) {}

  async append(event: AgentRuntimeEvent): Promise<void> {
    expect(event.sequence).toBe(this.events.length + 1)
    this.trace.push(`append:${event.sequence}:${event.type}`)
    this.events.push(event)
  }
}

class FakeTransport implements CodexAppServerClientTransport {
  readonly requests: Array<{ method: string; params: unknown }> = []
  readonly trace: string[] = []
  beforeThreadResponse?: () => void
  beforeTurnResponse?: () => void
  resumeResponseThreadId?: string
  turnStartError?: Error
  turnSteerError?: Error
  turnSteerResponseTurnId?: string
  threadId = 'thread-new'
  turnId = 'turn-1'

  private readonly subscribers = new Set<AppServerNotificationHandler>()
  private turnStartResponseGate?: Deferred<void>

  get subscriberCount(): number {
    return this.subscribers.size
  }

  deferTurnStartResponse(): void {
    this.turnStartResponseGate = createDeferred<void>()
  }

  resolveTurnStartResponse(): void {
    this.turnStartResponseGate?.resolve(undefined)
  }

  async request<TResult = unknown>(method: string, params?: unknown): Promise<TResult> {
    this.requests.push({ method, params })
    this.trace.push(`request:${method}`)

    if (method === 'thread/start') {
      this.beforeThreadResponse?.()
      return { thread: { id: this.threadId } } as TResult
    }
    if (method === 'thread/resume') {
      this.beforeThreadResponse?.()
      const requested = (params as { threadId: string }).threadId
      return {
        thread: { id: this.resumeResponseThreadId ?? requested },
      } as TResult
    }
    if (method === 'turn/start') {
      this.beforeTurnResponse?.()
      await this.turnStartResponseGate?.promise
      if (this.turnStartError) throw this.turnStartError
      return { turn: { id: this.turnId } } as TResult
    }
    if (method === 'turn/steer') {
      if (this.turnSteerError) throw this.turnSteerError
      return { turnId: this.turnSteerResponseTurnId ?? this.turnId } as TResult
    }
    if (method === 'turn/interrupt') return {} as TResult
    throw new Error(`Unexpected fake request: ${method}`)
  }

  async notify(): Promise<void> {}

  subscribeNotifications(handler: AppServerNotificationHandler): () => void {
    this.trace.push('subscribe')
    this.subscribers.add(handler)
    return () => {
      this.trace.push('unsubscribe')
      this.subscribers.delete(handler)
    }
  }

  requestParams(method: string): unknown {
    return this.requests.find((request) => request.method === method)?.params
  }

  emit(method: string, params: unknown): void {
    const notification: AppServerNotification = { method, params }
    for (const subscriber of [...this.subscribers]) subscriber(notification)
  }

  complete(
    status: 'completed' | 'interrupted' | 'failed',
    threadId = this.threadId,
  ): void {
    this.emit('turn/completed', {
      threadId,
      turn: {
        id: this.turnId,
        status,
        error: status === 'failed' ? { message: 'provider failed' } : null,
      },
    })
  }
}

class FakeSupervisor implements CodexRuntimeSupervisor {
  readonly profiles: CodexAppServerProfile[] = []
  profileReleaseCount = 0
  turnReleaseCount = 0
  acquireTurnCount = 0
  disposeCalls = 0

  private deferredTurn?: Deferred<CodexAppServerTurnLease>

  constructor(readonly transport: FakeTransport) {}

  deferTurnAcquisition(): void {
    this.deferredTurn = createDeferred<CodexAppServerTurnLease>()
  }

  resolveDeferredTurn(): void {
    this.deferredTurn?.resolve(this.createTurnLease())
  }

  async getProfileLease(profile: CodexAppServerProfile): Promise<CodexAppServerProfileLease> {
    this.profiles.push(profile)
    let released = false
    const acquireTurn = async () => {
      this.acquireTurnCount += 1
      return this.deferredTurn?.promise ?? this.createTurnLease()
    }

    return {
      profileId: profile.id,
      codexHome: profile.codexHome,
      transport: this.transport,
      acquireTurn,
      withTurn: async <T>(operation: (transport: CodexAppServerClientTransport) => Promise<T>) => {
        const turn = await acquireTurn()
        try {
          return await operation(turn.transport)
        } finally {
          turn.release()
        }
      },
      release: () => {
        if (released) return
        released = true
        this.profileReleaseCount += 1
      },
    }
  }

  async dispose(): Promise<void> {
    this.disposeCalls += 1
  }

  private createTurnLease(): CodexAppServerTurnLease {
    let released = false
    return {
      transport: this.transport,
      release: () => {
        if (released) return
        released = true
        this.turnReleaseCount += 1
      },
    }
  }
}

interface Deferred<T> {
  promise: Promise<T>
  resolve(value: T): void
}

function createDeferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve
  })
  return { promise, resolve: resolvePromise }
}

async function waitForRequest(transport: FakeTransport, method: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (transport.requests.some((request) => request.method === method)) return
    await Bun.sleep(1)
  }
  throw new Error(`Timed out waiting for fake request: ${method}`)
}

async function waitForTrace(trace: readonly string[], entry: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (trace.includes(entry)) return
    await Bun.sleep(1)
  }
  throw new Error(`Timed out waiting for trace entry: ${entry}`)
}
