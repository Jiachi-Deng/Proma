import { afterEach, describe, expect, test } from 'bun:test'
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentRuntimeEvent, SDKMessage } from '@proma/shared'
import { RuntimeEventStore } from '../agent-runtimes/codex/runtime-event-store'
import { readClaudePresentationSourceSnapshot } from './claude-presentation-source'
import { readCodexPresentationSource } from './codex-presentation-source'
import { PresentationRebuildCoordinator } from './presentation-rebuild-coordinator'
import {
  AgentPresentationRebuildService,
  type AgentPresentationSourceReader,
} from './presentation-rebuild-service'
import { PresentationSidecarStore } from './presentation-sidecar-store'

const TIMESTAMP = 1_700_000_000_000
const tempDirs: string[] = []

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

function createRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `proma-${label}-`))
  tempDirs.push(root)
  return root
}

function createService(
  sidecarRoot: string,
  sourceReader: AgentPresentationSourceReader,
): AgentPresentationRebuildService {
  return new AgentPresentationRebuildService({
    coordinator: new PresentationRebuildCoordinator(
      new PresentationSidecarStore(sidecarRoot),
    ),
    sourceReader,
    isSessionActive: () => false,
  })
}

function claudeMessage(text: string): SDKMessage {
  return {
    type: 'assistant',
    message: { content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
    session_id: 'provider-session',
    uuid: 'claude-message-1',
    _createdAt: TIMESTAMP,
  } as unknown as SDKMessage
}

function codexEvent(
  sequence: number,
  type: string,
  payload: unknown,
): AgentRuntimeEvent {
  return {
    schemaVersion: 1,
    eventId: `codex-event-${sequence}`,
    runId: 'run-1',
    sequence,
    runtime: 'codex-app-server',
    sessionId: 'codex-session',
    providerSessionId: 'thread-1',
    type,
    timestamp: TIMESTAMP + sequence,
    payload,
  }
}

describe('Presentation source-to-sidecar integration', () => {
  test('rebuilds Claude JSONL without changing source bytes or legacy ordering', async () => {
    const sourcePath = join(createRoot('claude-source'), 'session.jsonl')
    const current = claudeMessage('Current answer')
    const legacy = {
      id: 'legacy-message-1',
      role: 'user',
      content: 'Legacy question',
      createdAt: TIMESTAMP - 1,
    }
    const sourceBytes = Buffer.from(
      `${JSON.stringify(legacy)}\n${JSON.stringify(current)}\n`,
      'utf8',
    )
    writeFileSync(sourcePath, sourceBytes)
    const sidecarRoot = createRoot('claude-presentation')
    const service = createService(sidecarRoot, {
      readClaude: () => readClaudePresentationSourceSnapshot(sourcePath),
      async readCodex() {
        throw new Error('unexpected Codex source read')
      },
    })

    const outcome = await service.rebuildSession({
      sessionId: 'claude-session',
      runtime: 'claude-sdk',
      fallbackTimestamp: TIMESTAMP,
    })

    expect(outcome.status).toBe('rebuilt')
    if (outcome.status === 'skipped-active') return
    expect(outcome.snapshot.items.filter(item => item.kind === 'message'))
      .toMatchObject([
        { role: 'user', text: 'Legacy question', source: { sequence: 1 } },
        { role: 'assistant', text: 'Current answer', source: { sequence: 2 } },
      ])
    expect(readFileSync(sourcePath)).toEqual(sourceBytes)
    expect((await new PresentationSidecarStore(sidecarRoot).read('claude-session'))?.items)
      .toEqual(outcome.snapshot.items)
  })

  test('rebuilds ordered Codex Runtime Events without invoking replay tail repair', async () => {
    const eventRoot = createRoot('codex-events')
    const eventStore = new RuntimeEventStore(eventRoot)
    await eventStore.append(codexEvent(1, 'run.started', { status: 'started' }))
    await eventStore.append(codexEvent(2, 'user.message', {
      method: 'proma/userMessage',
      params: { threadId: 'thread-1', text: 'Inspect this repository' },
    }))
    const eventPath = eventStore.getRunFilePath('codex-session', 'run-1')
    const sourceBytes = readFileSync(eventPath)
    const sidecarRoot = createRoot('codex-presentation')
    const service = createService(sidecarRoot, {
      async readClaude() {
        throw new Error('unexpected Claude source read')
      },
      readCodex: sessionId => readCodexPresentationSource({
        listRunIds: sourceSessionId => eventStore.listRunIds(sourceSessionId),
        readRunSource: (sourceSessionId, runId) => (
          eventStore.readPresentationSourceSnapshot(sourceSessionId, runId)
        ),
      }, sessionId),
    })

    const outcome = await service.rebuildSession({
      sessionId: 'codex-session',
      runtime: 'codex-app-server',
      fallbackTimestamp: TIMESTAMP,
    })

    expect(outcome.status).toBe('rebuilt')
    if (outcome.status === 'skipped-active') return
    expect(outcome.snapshot.items).toMatchObject([{
      kind: 'message',
      role: 'user',
      text: 'Inspect this repository',
      source: { runtime: 'codex-app-server', sequence: 2 },
    }])
    expect(readFileSync(eventPath)).toEqual(sourceBytes)
    expect((await new PresentationSidecarStore(sidecarRoot).read('codex-session'))?.items)
      .toEqual(outcome.snapshot.items)
  })

  test('leaves the last good sidecar untouched when a later source snapshot is corrupt', async () => {
    const sourcePath = join(createRoot('corrupt-source'), 'session.jsonl')
    const originalSource = Buffer.from(`${JSON.stringify(claudeMessage('Stable answer'))}\n`)
    writeFileSync(sourcePath, originalSource)
    const sidecarRoot = createRoot('stable-presentation')
    const sidecarStore = new PresentationSidecarStore(sidecarRoot)
    const service = createService(sidecarRoot, {
      readClaude: () => readClaudePresentationSourceSnapshot(sourcePath),
      async readCodex() {
        throw new Error('unexpected Codex source read')
      },
    })

    await service.rebuildSession({
      sessionId: 'stable-session',
      runtime: 'claude-sdk',
      fallbackTimestamp: TIMESTAMP,
    })
    const before = readFileSync(sidecarStore.getSessionFilePath('stable-session'))
    const corruptSource = Buffer.from('{"type":"assistant"')
    writeFileSync(sourcePath, corruptSource)

    await expect(service.rebuildSession({
      sessionId: 'stable-session',
      runtime: 'claude-sdk',
      fallbackTimestamp: TIMESTAMP,
    })).rejects.toMatchObject({ code: 'corrupt_source' })
    expect(readFileSync(sourcePath)).toEqual(corruptSource)
    expect(readFileSync(sidecarStore.getSessionFilePath('stable-session'))).toEqual(before)
  })
})
