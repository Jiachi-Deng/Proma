import { describe, expect, test } from 'bun:test'
import type {
  AgentHostInteraction,
  AgentHostInteractionRequest,
} from '@proma/shared'
import {
  removeResolvedHostInteraction,
  replaceHostInteractionSnapshot,
  sortHostInteractionRequests,
  upsertHostInteractionRequest,
  type HostInteractionPendingState,
} from './host-interaction-state'

function makeRequest(
  requestId: string,
  createdAt: number,
  overrides: Partial<Omit<AgentHostInteractionRequest, 'interaction'>> & {
    interaction?: AgentHostInteraction
  } = {},
): AgentHostInteractionRequest {
  return {
    schemaVersion: 1,
    requestId,
    runtime: 'codex-app-server',
    sessionId: 'session-a',
    runId: 'run-a',
    providerSessionId: 'provider-a',
    turnId: 'turn-a',
    itemId: `item-${requestId}`,
    createdAt,
    interaction: {
      kind: 'command_execution',
      command: `echo ${requestId}`,
      cwd: '/tmp/workspace',
      reason: null,
    },
    ...overrides,
  }
}

function requestIds(
  state: HostInteractionPendingState,
  sessionId: string,
): string[] {
  return (state.get(sessionId) ?? []).map((request) => request.requestId)
}

describe('sortHostInteractionRequests', () => {
  test('Given 乱序与同时间请求 When 排序 Then createdAt 优先且 requestId 稳定兜底', () => {
    const result = sortHostInteractionRequests([
      makeRequest('b', 10),
      makeRequest('z', 2),
      makeRequest('a', 10),
    ])

    expect(result.map((request) => request.requestId)).toEqual(['z', 'a', 'b'])
  })
})

describe('replaceHostInteractionSnapshot', () => {
  test('Given 多会话乱序快照 When replace Then 保留后台会话并分组稳定排序', () => {
    const state = replaceHostInteractionSnapshot(new Map(), [
      makeRequest('foreground-new', 30),
      makeRequest('background', 10, { sessionId: 'session-background' }),
      makeRequest('foreground-old', 20),
    ])

    expect(requestIds(state, 'session-a')).toEqual([
      'foreground-old',
      'foreground-new',
    ])
    expect(requestIds(state, 'session-background')).toEqual(['background'])
  })

  test('Given 同 requestId 重复事件 When replace Then 仅保留第一条', () => {
    const first = makeRequest('duplicate', 10)
    const replay = makeRequest('duplicate', 10, {
      interaction: {
        kind: 'command_execution',
        command: 'changed replay payload',
        cwd: '/tmp/workspace',
        reason: null,
      },
    })

    const state = replaceHostInteractionSnapshot(new Map(), [first, replay])

    expect(requestIds(state, 'session-a')).toEqual(['duplicate'])
    expect(state.get('session-a')?.[0]?.interaction).toEqual(first.interaction)
  })

  test('Given snapshot replay 缺少已解决请求 When replace Then 以快照为准删除旧项', () => {
    const initial = replaceHostInteractionSnapshot(new Map(), [
      makeRequest('resolved', 1),
      makeRequest('pending', 2),
    ])

    const replayed = replaceHostInteractionSnapshot(initial, [
      makeRequest('pending', 2),
    ])

    expect(requestIds(replayed, 'session-a')).toEqual(['pending'])
  })

  test.each([
    ['sessionId', { sessionId: 'session-b' }],
    ['turnId', { turnId: 'turn-b' }],
    ['itemId', { itemId: 'item-b' }],
  ] as const)(
    'Given 既有 requestId 但 %s 不同 When replace Then fail closed 并保持原 state',
    (_field, identityOverride) => {
      const original = replaceHostInteractionSnapshot(new Map(), [
        makeRequest('immutable-id', 1),
      ])

      const result = replaceHostInteractionSnapshot(original, [
        makeRequest('immutable-id', 2, identityOverride),
      ])

      expect(result).toBe(original)
      expect(requestIds(result, 'session-a')).toEqual(['immutable-id'])
    },
  )

  test('Given 同一快照内 requestId 被另一身份复用 When replace Then 整体不生效', () => {
    const original = replaceHostInteractionSnapshot(new Map(), [
      makeRequest('original', 1),
    ])

    const result = replaceHostInteractionSnapshot(original, [
      makeRequest('collision', 2),
      makeRequest('collision', 3, { turnId: 'other-turn' }),
    ])

    expect(result).toBe(original)
    expect(requestIds(result, 'session-a')).toEqual(['original'])
  })

  test('Given 外部可变快照 When replace 后外部修改 Then state 使用 detached deep clone', () => {
    const request = makeRequest('detached', 1, {
      interaction: {
        kind: 'user_input',
        questions: [{
          id: 'question-a',
          header: 'Header',
          question: 'Question?',
          required: true,
          multiple: true,
          allowsOther: false,
          isSecret: true,
          options: [{ label: 'Original', description: 'Original description' }],
        }],
      },
    })
    const snapshot = [request]
    const state = replaceHostInteractionSnapshot(new Map(), snapshot)

    snapshot.splice(0, 1)
    const mutableRequest = request as unknown as {
      sessionId: string
      interaction: {
        questions: Array<{ options: Array<{ label: string }> }>
      }
    }
    mutableRequest.sessionId = 'mutated-session'
    mutableRequest.interaction.questions[0]!.options[0]!.label = 'Mutated'

    const stored = state.get('session-a')?.[0]
    expect(stored?.sessionId).toBe('session-a')
    expect(stored?.interaction.kind).toBe('user_input')
    if (stored?.interaction.kind === 'user_input') {
      expect(stored.interaction.questions[0]?.options?.[0]?.label).toBe('Original')
    }
  })

  test('Given 空快照 When replace Then 返回无空队列 key 的空 Map', () => {
    const initial = replaceHostInteractionSnapshot(new Map(), [makeRequest('old', 1)])
    const result = replaceHostInteractionSnapshot(initial, [])

    expect(result.size).toBe(0)
    expect(result.has('session-a')).toBe(false)
  })
})

describe('upsertHostInteractionRequest', () => {
  test('Given 前台已有 pending When 后台 request 到达 Then 不删除前台并独立入队', () => {
    const original = replaceHostInteractionSnapshot(new Map(), [
      makeRequest('foreground', 1),
    ])

    const result = upsertHostInteractionRequest(
      original,
      makeRequest('background', 2, { sessionId: 'session-background' }),
    )

    expect(requestIds(result, 'session-a')).toEqual(['foreground'])
    expect(requestIds(result, 'session-background')).toEqual(['background'])
  })

  test('Given 重复 request 事件 When upsert Then 去重、刷新内容并保持排序', () => {
    const original = replaceHostInteractionSnapshot(new Map(), [
      makeRequest('later', 30),
      makeRequest('duplicate', 20),
    ])

    const result = upsertHostInteractionRequest(
      original,
      makeRequest('duplicate', 10, {
        interaction: {
          kind: 'command_execution',
          command: 'refreshed',
          cwd: '/tmp/workspace',
          reason: null,
        },
      }),
    )

    expect(requestIds(result, 'session-a')).toEqual(['duplicate', 'later'])
    expect(result.get('session-a')?.[0]?.interaction).toMatchObject({
      kind: 'command_execution',
      command: 'refreshed',
    })
  })

  test.each([
    ['sessionId', { sessionId: 'session-b' }],
    ['turnId', { turnId: 'turn-b' }],
    ['itemId', { itemId: 'item-b' }],
  ] as const)(
    'Given requestId 已存在但 %s 不同 When upsert Then fail closed',
    (_field, identityOverride) => {
      const original = replaceHostInteractionSnapshot(new Map(), [
        makeRequest('immutable-id', 1),
      ])

      const result = upsertHostInteractionRequest(
        original,
        makeRequest('immutable-id', 2, identityOverride),
      )

      expect(result).toBe(original)
    },
  )

  test('Given mutable request When upsert 后外部修改 Then state 不受污染', () => {
    const request = makeRequest('detached-upsert', 1)
    const state = upsertHostInteractionRequest(new Map(), request)

    const mutableInteraction = request.interaction as unknown as { command: string }
    mutableInteraction.command = 'mutated'

    expect(state.get('session-a')?.[0]?.interaction).toMatchObject({
      kind: 'command_execution',
      command: 'echo detached-upsert',
    })
  })
})

describe('removeResolvedHostInteraction', () => {
  test('Given 两个 session 都有 pending When resolved 指定 session Then 只清理该 session', () => {
    const state = replaceHostInteractionSnapshot(new Map(), [
      makeRequest('target', 1),
      makeRequest('background', 2, { sessionId: 'session-background' }),
    ])

    const result = removeResolvedHostInteraction(state, {
      requestId: 'target',
      sessionId: 'session-a',
    })

    expect(result.has('session-a')).toBe(false)
    expect(requestIds(result, 'session-background')).toEqual(['background'])
  })

  test('Given requestId 只存在于另一 session When resolved session 不匹配 Then 不跨 session 清理', () => {
    const state = replaceHostInteractionSnapshot(new Map(), [
      makeRequest('target', 1, { sessionId: 'session-background' }),
    ])

    const result = removeResolvedHostInteraction(state, {
      requestId: 'target',
      sessionId: 'session-a',
    })

    expect(result).toBe(state)
    expect(requestIds(result, 'session-background')).toEqual(['target'])
  })

  test('Given 异常状态在两个 session 复用了 requestId When resolved Then 仍只清理事件指定 session', () => {
    const state: HostInteractionPendingState = new Map([
      ['session-a', [makeRequest('shared-id', 1)]],
      ['session-background', [makeRequest('shared-id', 2, {
        sessionId: 'session-background',
        turnId: 'background-turn',
        itemId: 'background-item',
      })]],
    ])

    const result = removeResolvedHostInteraction(state, {
      requestId: 'shared-id',
      sessionId: 'session-a',
    })

    expect(result.has('session-a')).toBe(false)
    expect(requestIds(result, 'session-background')).toEqual(['shared-id'])
  })

  test('Given late 或 unknown resolved When remove Then 幂等保持原 state', () => {
    const state = replaceHostInteractionSnapshot(new Map(), [
      makeRequest('pending', 1),
    ])

    const unknown = removeResolvedHostInteraction(state, {
      requestId: 'unknown',
      sessionId: 'session-a',
    })
    const resolved = removeResolvedHostInteraction(state, {
      requestId: 'pending',
      sessionId: 'session-a',
    })
    const late = removeResolvedHostInteraction(resolved, {
      requestId: 'pending',
      sessionId: 'session-a',
    })

    expect(unknown).toBe(state)
    expect(late).toBe(resolved)
    expect(late.size).toBe(0)
  })

  test('Given session 仍有其他请求 When remove Then 保留 key 并只删除目标', () => {
    const state = replaceHostInteractionSnapshot(new Map(), [
      makeRequest('first', 1),
      makeRequest('second', 2),
    ])

    const result = removeResolvedHostInteraction(state, {
      requestId: 'first',
      sessionId: 'session-a',
    })

    expect(requestIds(result, 'session-a')).toEqual(['second'])
  })
})
