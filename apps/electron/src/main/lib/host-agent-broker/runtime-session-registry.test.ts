import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { AgentRuntimeBinding, AgentSendInput } from '@proma/shared'

import {
  HOST_RUNTIME_SESSION_LIMITS,
  HostRuntimeSessionRegistry,
} from './runtime-session-registry'

const tempDirs: string[] = []
const registries: HostRuntimeSessionRegistry[] = []
const PRIVILEGED_INPUTS: Partial<AgentSendInput>[] = [
  { workspaceId: 'workspace' },
  { additionalDirectories: ['/tmp'] },
  { customMcpServers: {} },
  { permissionModeOverride: 'bypassPermissions' },
  { mentionedSkills: [] },
  { mentionedMcpServers: [] },
  { mentionedSessionIds: [] },
  { automationContext: 'hidden' },
  { triggeredBy: 'automation' },
]

afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose()
  for (const directory of tempDirs.splice(0)) rmSync(directory, { force: true, recursive: true })
})

describe('HostRuntimeSessionRegistry', () => {
  test('registers a deeply frozen Codex-only session on a canonical workspace', async () => {
    const fixture = createFixture()
    const input = registration(fixture.workspaceRoot)
    const before = structuredClone(input)
    const record = await fixture.registry.register(input)

    expect(record).toEqual(before)
    expect(Object.isFrozen(record)).toBe(true)
    expect(Object.isFrozen(record.binding)).toBe(true)
    expect(fixture.registry.bindingFor(record.sessionId)).toBe(record.binding)
    expect(input).toEqual(before)
  })

  test('rejects duplicate IDs, invalid identities, Claude, and pre-bound Codex sessions', async () => {
    const fixture = createFixture()
    await fixture.registry.register(registration(fixture.workspaceRoot))

    await expect(fixture.registry.register(registration(fixture.workspaceRoot)))
      .rejects.toThrow('already exists')
    await expect(fixture.registry.register(registration(fixture.workspaceRoot, {
      sessionId: '../escape',
    }))).rejects.toThrow('session ID')
    await expect(fixture.registry.register(registration(fixture.workspaceRoot, {
      binding: { ...binding(), kind: 'claude-sdk' },
    }))).rejects.toThrow('Codex')
    await expect(fixture.registry.register(registration(fixture.workspaceRoot, {
      binding: { ...binding(), providerSessionId: 'thread-existing' },
    }))).rejects.toThrow('cannot reuse')
  })

  test('rejects missing, file, symlink, aliased, and non-normalized workspaces', async () => {
    const fixture = createFixture()
    const file = path.join(fixture.baseDir, 'file')
    const link = path.join(fixture.baseDir, 'link')
    writeFileSync(file, 'not a directory')
    symlinkSync(fixture.workspaceRoot, link, 'dir')

    await expect(fixture.registry.register(registration(file, { sessionId: 'file-session' })))
      .rejects.toThrow('real directory')
    await expect(fixture.registry.register(registration(link, { sessionId: 'link-session' })))
      .rejects.toThrow('real directory')
    await expect(fixture.registry.register(registration(
      path.join(fixture.baseDir, 'missing'),
      { sessionId: 'missing-session' },
    ))).rejects.toThrow()
    await expect(fixture.registry.register(registration(
      `${fixture.workspaceRoot}/..`,
      { sessionId: 'dotdot-session' },
    ))).rejects.toThrow('workspace root')
  })

  test('attaches one provider session ID without changing runtime identity', async () => {
    const fixture = createFixture()
    const record = await fixture.registry.register(registration(fixture.workspaceRoot))
    const attached = fixture.registry.attachProviderSessionBinding(record.sessionId, {
      ...record.binding,
      providerSessionId: 'provider-thread-1',
    })

    expect(attached.providerSessionId).toBe('provider-thread-1')
    expect(fixture.registry.bindingFor(record.sessionId)).toBe(attached)
    expect(fixture.registry.attachProviderSessionBinding(record.sessionId, { ...attached }))
      .toBe(attached)
    expect(() => fixture.registry.attachProviderSessionBinding(record.sessionId, {
      ...attached,
      providerSessionId: 'provider-thread-2',
    })).toThrow('already bound')
    expect(() => fixture.registry.attachProviderSessionBinding(record.sessionId, {
      ...attached,
      adapterVersion: 'changed',
    })).toThrow('identity changed')
  })

  test('derives only the bound cwd/model and an empty MCP map', async () => {
    const fixture = createFixture()
    const record = await fixture.registry.register(registration(fixture.workspaceRoot))
    const config = fixture.registry.resolveRunConfig(sendInput(record.sessionId))

    expect(config).toEqual({ cwd: fixture.workspaceRoot, model: 'gpt-5.4', mcpServers: {} })
    expect(Object.isFrozen(config)).toBe(true)
    expect(Object.isFrozen(config.mcpServers)).toBe(true)
    expect(() => fixture.registry.resolveRunConfig({
      ...sendInput(record.sessionId),
      modelId: 'gpt-other',
    })).toThrow('model')
  })

  test.each(PRIVILEGED_INPUTS)('rejects privileged AgentSendInput field %#', async (extra) => {
    const fixture = createFixture()
    await fixture.registry.register(registration(fixture.workspaceRoot))
    expect(() => fixture.registry.resolveRunConfig({
      ...sendInput('host-session-1'),
      ...extra,
    })).toThrow('privileged fields')
  })

  test('removes one session or an entire module lifecycle without cross-owner deletion', async () => {
    const fixture = createFixture()
    await fixture.registry.register(registration(fixture.workspaceRoot))
    await fixture.registry.register(registration(fixture.workspaceRoot, {
      sessionId: 'host-session-2',
      lifecycleId: 'process-1',
    }))
    await fixture.registry.register(registration(fixture.workspaceRoot, {
      sessionId: 'host-session-3',
      lifecycleId: 'process-2',
    }))

    expect(fixture.registry.remove('host-session-1')?.sessionId).toBe('host-session-1')
    expect(fixture.registry.removeLifecycle('process-1').map(record => record.sessionId))
      .toEqual(['host-session-2'])
    expect(fixture.registry.get('host-session-3')?.lifecycleId).toBe('process-2')
    expect(fixture.registry.remove('host-session-1')).toBeUndefined()
  })

  test('enforces a bounded session count', async () => {
    const fixture = createFixture()
    for (let index = 0; index < HOST_RUNTIME_SESSION_LIMITS.maxSessions; index += 1) {
      await fixture.registry.register(registration(fixture.workspaceRoot, {
        sessionId: `host-session-${index}`,
      }))
    }
    await expect(fixture.registry.register(registration(fixture.workspaceRoot, {
      sessionId: 'over-limit',
    }))).rejects.toThrow('limit')
  })

  test('rechecks the session limit after concurrent workspace validation', async () => {
    const fixture = createFixture()
    const results = await Promise.allSettled(Array.from(
      { length: HOST_RUNTIME_SESSION_LIMITS.maxSessions + 1 },
      (_, index) => fixture.registry.register(registration(fixture.workspaceRoot, {
        sessionId: `concurrent-session-${index}`,
      })),
    ))

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(
      HOST_RUNTIME_SESSION_LIMITS.maxSessions,
    )
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
  })

  test('clears state and fails closed after disposal', async () => {
    const fixture = createFixture()
    await fixture.registry.register(registration(fixture.workspaceRoot))
    fixture.registry.dispose()
    fixture.registry.dispose()

    expect(() => fixture.registry.get('host-session-1')).toThrow('disposed')
    await expect(fixture.registry.register(registration(fixture.workspaceRoot, {
      sessionId: 'after-dispose',
    }))).rejects.toThrow('disposed')
  })
})

function createFixture(): {
  readonly baseDir: string
  readonly workspaceRoot: string
  readonly registry: HostRuntimeSessionRegistry
} {
  const baseDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'proma-host-runtime-session-')))
  tempDirs.push(baseDir)
  const workspaceRoot = path.join(baseDir, 'workspace')
  mkdirSync(workspaceRoot, { mode: 0o700 })
  const registry = new HostRuntimeSessionRegistry()
  registries.push(registry)
  return { baseDir, workspaceRoot, registry }
}

function registration(
  workspaceRoot: string,
  overrides: Partial<{
    sessionId: string
    grantId: string
    moduleId: string
    lifecycleId: string
    modelId: string
    binding: AgentRuntimeBinding
  }> = {},
) {
  return {
    sessionId: overrides.sessionId ?? 'host-session-1',
    grantId: overrides.grantId ?? 'grant-1',
    moduleId: overrides.moduleId ?? 'open-design',
    lifecycleId: overrides.lifecycleId ?? 'process-1',
    workspaceRoot,
    modelId: overrides.modelId ?? 'gpt-5.4',
    binding: overrides.binding ?? binding(),
  }
}

function binding(): AgentRuntimeBinding {
  return {
    schemaVersion: 1,
    kind: 'codex-app-server',
    profileId: 'profile-private',
    binaryVersion: '0.139.0',
    protocolVersion: '0.139.0',
    adapterVersion: 'codex-app-server-v1',
    capabilitySetVersion: 'codex-workspace-write-v2',
    boundAt: 100,
  }
}

function sendInput(sessionId: string): AgentSendInput {
  return {
    sessionId,
    userMessage: 'Inspect the project.',
    channelId: 'host-agent',
    modelId: 'gpt-5.4',
    triggeredBy: 'user',
  }
}
