import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import * as os from 'node:os'
import { join } from 'node:path'
import type { AgentRuntimeBinding, AgentSessionMeta } from '@proma/shared'

type AgentSessionManager = typeof import('./agent-session-manager')

let manager: AgentSessionManager
let tempHome: string
const originalHome = process.env.HOME
const originalPromaDev = process.env.PROMA_DEV
const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR

mock.module('electron', () => ({
  app: {
    isPackaged: true,
    getPath: () => join(process.env.HOME ?? tempHome, 'Library', 'Application Support'),
  },
  BrowserWindow: class {},
  clipboard: {},
  dialog: {},
  nativeImage: { createFromPath: () => ({}) },
  nativeTheme: {},
  powerMonitor: {},
  powerSaveBlocker: {},
  screen: {},
  shell: {},
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (value: string) => Buffer.from(value),
    decryptString: (value: Buffer) => value.toString('utf-8'),
  },
}))

mock.module('node:os', () => ({
  ...os,
  homedir: () => tempHome,
}))

function jsonl(rows: string[]): string {
  return rows.join('\n') + '\n'
}

function writeAgentSessionJsonl(sessionId: string, rows: string[]): void {
  const dir = join(tempHome, '.proma', 'agent-sessions')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${sessionId}.jsonl`), jsonl(rows), 'utf-8')
}

function writeSdkSessionJsonl(sdkSessionId: string, rows: string[]): void {
  const dir = join(tempHome, '.proma', 'sdk-config', 'projects', 'test-project')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${sdkSessionId}.jsonl`), jsonl(rows), 'utf-8')
}

function getAgentSessionsIndexPath(): string {
  return join(tempHome, '.proma', 'agent-sessions.json')
}

function writeAgentSessionsIndex(sessions: AgentSessionMeta[]): void {
  const indexPath = getAgentSessionsIndexPath()
  mkdirSync(join(tempHome, '.proma'), { recursive: true })
  writeFileSync(indexPath, JSON.stringify({ version: 1, sessions }, null, 2), 'utf-8')
}

function readAgentSessionsIndex(): { version: number; sessions: AgentSessionMeta[] } {
  return JSON.parse(readFileSync(getAgentSessionsIndexPath(), 'utf-8')) as {
    version: number
    sessions: AgentSessionMeta[]
  }
}

function createSessionMeta(overrides: Partial<AgentSessionMeta> = {}): AgentSessionMeta {
  return {
    id: 'session-1',
    title: 'Runtime binding test',
    createdAt: 100,
    updatedAt: 200,
    ...overrides,
  }
}

function createRuntimeBinding(overrides: Partial<AgentRuntimeBinding> = {}): AgentRuntimeBinding {
  return {
    schemaVersion: 1,
    kind: 'claude-sdk',
    profileId: 'default',
    adapterVersion: '1',
    capabilitySetVersion: '1',
    boundAt: 300,
    ...overrides,
  }
}

beforeAll(async () => {
  tempHome = mkdtempSync(join(os.tmpdir(), 'proma-agent-session-manager-'))
  process.env.HOME = tempHome
  process.env.PROMA_DEV = '0'
  delete process.env.CLAUDE_CONFIG_DIR
  manager = await import('./agent-session-manager')
})

afterAll(() => {
  if (originalHome === undefined) {
    delete process.env.HOME
  } else {
    process.env.HOME = originalHome
  }
  if (originalPromaDev === undefined) {
    delete process.env.PROMA_DEV
  } else {
    process.env.PROMA_DEV = originalPromaDev
  }
  if (originalClaudeConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR
  } else {
    process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir
  }
  rmSync(tempHome, { recursive: true, force: true })
})

describe('Agent 会话 JSONL 读取', () => {
  test('Given 会话 JSONL 混入损坏行 When 读取 SDKMessage Then 跳过坏行并保留其它消息', () => {
    writeAgentSessionJsonl('session-with-bad-line', [
      JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '你好' }] }, parent_tool_use_id: null }),
      '{ 这不是合法 JSON',
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '仍然可读' }] }, parent_tool_use_id: null }),
    ])

    const messages = manager.getAgentSessionSDKMessages('session-with-bad-line')

    expect(messages.map((message) => message.type)).toEqual(['user', 'assistant'])
  })

  test('Given SDK rewind JSONL 存在损坏行 When 从快照恢复文件 Then 严格失败避免误报成功', () => {
    const cwd = join(tempHome, 'workspace')
    mkdirSync(cwd, { recursive: true })
    writeSdkSessionJsonl('sdk-session-with-bad-line', [
      JSON.stringify({ type: 'user', uuid: 'user-1', message: { content: [{ type: 'text', text: '修改文件' }] } }),
      '{ 这不是合法 JSON',
      JSON.stringify({
        type: 'file-history-snapshot',
        isSnapshotUpdate: false,
        snapshot: {
          messageId: 'user-1',
          trackedFileBackups: {
            'a.txt': { backupFileName: null },
          },
        },
      }),
    ])

    const result = manager.rewindFilesFromSnapshot('sdk-session-with-bad-line', 'user-1', cwd)

    expect(result.canRewind).toBe(false)
    expect(result.error).toContain('JSONL 第 2 行解析失败')
  })

  test('Given 会话 JSONL 存在损坏行 When 截断 SDKMessage Then 抛错避免重写不完整历史', () => {
    writeAgentSessionJsonl('session-truncate-bad-line', [
      JSON.stringify({ type: 'assistant', uuid: 'assistant-1', message: { content: [{ type: 'text', text: '完成' }] } }),
      '{ 这不是合法 JSON',
    ])

    expect(() => manager.truncateSDKMessages('session-truncate-bad-line', 'assistant-1'))
      .toThrow('JSONL 第 2 行解析失败')
  })
})

describe('Agent 会话 runtime binding', () => {
  test('Given legacy 会话尚未持久化 binding When 解析 runtime Then 返回完整 Claude binding 且不重写索引', () => {
    const legacyMeta = createSessionMeta({ sdkSessionId: 'sdk-session-1' })
    writeAgentSessionsIndex([legacyMeta])
    const indexBeforeResolve = readFileSync(getAgentSessionsIndexPath(), 'utf-8')

    const binding = manager.resolveAgentSessionRuntimeBinding(legacyMeta)

    expect(binding).toEqual({
      schemaVersion: 1,
      kind: 'claude-sdk',
      profileId: 'default',
      adapterVersion: '1',
      capabilitySetVersion: '1',
      boundAt: legacyMeta.createdAt,
      providerSessionId: 'sdk-session-1',
    })
    expect(manager.getAgentSessionMeta(legacyMeta.id)?.runtimeBinding).toBeUndefined()
    expect(readFileSync(getAgentSessionsIndexPath(), 'utf-8')).toBe(indexBeforeResolve)
  })

  test('Given 未绑定会话 When 首次绑定 runtime Then 原子持久化并返回该 binding', () => {
    const meta = createSessionMeta()
    const binding = createRuntimeBinding({
      kind: 'codex-app-server',
      profileId: 'chatgpt-default',
      providerSessionId: 'thread-1',
    })
    writeAgentSessionsIndex([meta])

    const result = manager.bindAgentSessionRuntimeBinding(meta.id, binding)

    expect(result).toEqual(binding)
    expect(readAgentSessionsIndex().sessions[0]?.runtimeBinding).toEqual(binding)
  })

  test('Given 已绑定会话 When 使用完全相同 binding 再次绑定 Then 幂等返回且不重写索引', () => {
    const binding = createRuntimeBinding({ providerSessionId: 'sdk-session-1' })
    const meta = createSessionMeta({ runtimeBinding: binding })
    writeAgentSessionsIndex([meta])
    const indexBeforeBind = readFileSync(getAgentSessionsIndexPath(), 'utf-8')

    const result = manager.bindAgentSessionRuntimeBinding(meta.id, { ...binding })

    expect(result).toEqual(binding)
    expect(readFileSync(getAgentSessionsIndexPath(), 'utf-8')).toBe(indexBeforeBind)
  })

  test('Given 已绑定会话 When 尝试修改任一 runtime identity 字段 Then 拒绝且保留原 binding', () => {
    const binding = createRuntimeBinding({ providerSessionId: 'sdk-session-1' })
    const meta = createSessionMeta({ runtimeBinding: binding })
    writeAgentSessionsIndex([meta])
    const conflictingBindings: AgentRuntimeBinding[] = [
      { ...binding, kind: 'codex-app-server' },
      { ...binding, profileId: 'other-profile' },
      { ...binding, adapterVersion: '2' },
      { ...binding, capabilitySetVersion: '2' },
      { ...binding, boundAt: binding.boundAt + 1 },
      { ...binding, binaryVersion: '0.3.201' },
      { ...binding, protocolVersion: '2' },
    ]

    for (const conflictingBinding of conflictingBindings) {
      expect(() => manager.bindAgentSessionRuntimeBinding(meta.id, conflictingBinding))
        .toThrow('runtime binding 已锁定')
    }
    expect(readAgentSessionsIndex().sessions[0]?.runtimeBinding).toEqual(binding)
  })

  test('Given binding 尚无 provider session When 首次附着 ID Then 持久化且保留不可变字段', () => {
    const binding = createRuntimeBinding()
    const meta = createSessionMeta({ runtimeBinding: binding })
    writeAgentSessionsIndex([meta])

    expect(() => manager.attachAgentSessionProviderSessionId(meta.id, '   '))
      .toThrow('runtime binding 无效')
    const attached = manager.attachAgentSessionProviderSessionId(meta.id, 'thread-1')

    expect(attached).toEqual({ ...binding, providerSessionId: 'thread-1' })
    expect(readAgentSessionsIndex().sessions[0]?.runtimeBinding).toEqual(attached)
  })

  test('Given provider session ID 已附着 When 再次附着相同 ID Then 幂等返回且不重写索引', () => {
    const binding = createRuntimeBinding({ providerSessionId: 'thread-1' })
    const meta = createSessionMeta({ runtimeBinding: binding })
    writeAgentSessionsIndex([meta])
    const indexBeforeAttach = readFileSync(getAgentSessionsIndexPath(), 'utf-8')

    const attached = manager.attachAgentSessionProviderSessionId(meta.id, 'thread-1')

    expect(attached).toEqual(binding)
    expect(readFileSync(getAgentSessionsIndexPath(), 'utf-8')).toBe(indexBeforeAttach)
  })

  test('Given provider session ID 已附着 When 尝试替换或清空 Then 所有更新入口均拒绝', () => {
    const binding = createRuntimeBinding({ providerSessionId: 'thread-1' })
    const meta = createSessionMeta({ runtimeBinding: binding })
    writeAgentSessionsIndex([meta])
    const indexBeforeUpdate = readFileSync(getAgentSessionsIndexPath(), 'utf-8')

    expect(() => manager.attachAgentSessionProviderSessionId(meta.id, 'thread-2'))
      .toThrow('providerSessionId 已锁定')
    expect(() => manager.updateAgentSessionMeta(meta.id, {
      runtimeBinding: { ...binding, providerSessionId: 'thread-2' },
    })).toThrow('providerSessionId 已锁定')
    expect(() => manager.updateAgentSessionMeta(meta.id, {
      runtimeBinding: { ...binding, providerSessionId: undefined },
    })).toThrow('providerSessionId 已锁定')
    expect(readFileSync(getAgentSessionsIndexPath(), 'utf-8')).toBe(indexBeforeUpdate)
  })

  test('Given runtime binding 写入 meta When 更新并重新读取索引 Then binding 完整往返', () => {
    const meta = createSessionMeta()
    const binding = createRuntimeBinding({
      binaryVersion: '0.3.201',
      protocolVersion: '2026-06-01',
    })
    writeAgentSessionsIndex([meta])

    manager.updateAgentSessionMeta(meta.id, { runtimeBinding: binding })
    manager.updateAgentSessionMeta(meta.id, {
      runtimeBinding: { ...binding, providerSessionId: 'thread-1' },
    })
    const roundTripped = manager.getAgentSessionMeta(meta.id)

    expect(roundTripped?.runtimeBinding).toEqual({ ...binding, providerSessionId: 'thread-1' })
    expect(readAgentSessionsIndex().sessions[0]?.runtimeBinding).toEqual(roundTripped?.runtimeBinding)
  })
})
