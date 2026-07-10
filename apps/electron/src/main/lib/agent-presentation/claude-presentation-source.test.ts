import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SDKMessage } from '@proma/shared'
import {
  CLAUDE_PRESENTATION_SOURCE_MAX_LINE_BYTES,
  CLAUDE_PRESENTATION_SOURCE_MAX_RECORDS,
  CLAUDE_PRESENTATION_SOURCE_MAX_TOTAL_BYTES,
  readClaudePresentationSourceSnapshot,
} from './claude-presentation-source'

let testDirectory = ''

beforeEach(() => {
  testDirectory = mkdtempSync(join(tmpdir(), 'proma-claude-presentation-source-'))
})

afterEach(() => {
  rmSync(testDirectory, { recursive: true, force: true })
})

function sourcePath(name = 'messages.jsonl'): string {
  return join(testDirectory, name)
}

function currentMessage(text = 'hello'): SDKMessage {
  return {
    type: 'assistant',
    message: { content: [{ type: 'text', text }] },
    parent_tool_use_id: null,
    uuid: `message-${text}`,
  } as unknown as SDKMessage
}

describe('Claude Presentation source snapshot', () => {
  test('Given missing or zero-byte source When read Then returns an empty snapshot', async () => {
    expect(await readClaudePresentationSourceSnapshot(sourcePath())).toEqual({
      messages: [],
      sourceRecordBytes: [],
    })

    writeFileSync(sourcePath(), '')
    expect(await readClaudePresentationSourceSnapshot(sourcePath())).toEqual({
      messages: [],
      sourceRecordBytes: [],
    })
  })

  test('Given ordered current and legacy records When read Then preserves bytes and normalizes legacy', async () => {
    const current = currentMessage()
    const legacy = {
      id: 'legacy-1',
      role: 'assistant',
      content: 'legacy answer',
      createdAt: 1_700_000_000_000,
      model: 'claude-legacy',
    }
    const currentBytes = Buffer.from(JSON.stringify(current))
    const legacyBytes = Buffer.from(JSON.stringify(legacy))
    const fileBytes = Buffer.concat([currentBytes, Buffer.from('\n'), legacyBytes])
    writeFileSync(sourcePath(), fileBytes)
    chmodSync(sourcePath(), 0o644)
    const modeBefore = statSync(sourcePath()).mode & 0o777

    const snapshot = await readClaudePresentationSourceSnapshot(sourcePath())

    expect(snapshot.messages[0]).toEqual(current)
    expect(snapshot.messages[1]).toMatchObject({
      type: 'assistant',
      message: {
        content: [{ type: 'text', text: 'legacy answer' }],
        model: 'claude-legacy',
      },
      parent_tool_use_id: null,
      _legacy: true,
      _createdAt: 1_700_000_000_000,
    })
    expect(snapshot.sourceRecordBytes).toEqual([currentBytes, legacyBytes])
    expect(snapshot.sourceRecordBytes[0]!.buffer)
      .not.toBe(snapshot.sourceRecordBytes[1]!.buffer)
    expect(snapshot.sourceRecordBytes[0]!.buffer.byteLength)
      .toBe(snapshot.sourceRecordBytes[0]!.byteLength)
    expect(snapshot.sourceRecordBytes[1]!.buffer.byteLength)
      .toBe(snapshot.sourceRecordBytes[1]!.byteLength)
    expect(readFileSync(sourcePath())).toEqual(fileBytes)
    if (process.platform !== 'win32') {
      expect(statSync(sourcePath()).mode & 0o777).toBe(modeBefore)
    }

    snapshot.sourceRecordBytes[0]![0] = 0x00
    expect(readFileSync(sourcePath())).toEqual(fileBytes)
    expect(snapshot.sourceRecordBytes[1]).toEqual(legacyBytes)
  })

  test('Given a newline-terminated record When read Then excludes only the delimiter bytes', async () => {
    const record = Buffer.from(JSON.stringify(currentMessage('terminated')))
    const fileBytes = Buffer.concat([record, Buffer.from('\n')])
    writeFileSync(sourcePath(), fileBytes)

    const snapshot = await readClaudePresentationSourceSnapshot(sourcePath())

    expect(snapshot.sourceRecordBytes).toEqual([record])
    expect(readFileSync(sourcePath())).toEqual(fileBytes)
  })

  test('Given malformed, blank, BOM, or invalid UTF-8 records When read Then fails closed unchanged', async () => {
    const valid = Buffer.from(JSON.stringify(currentMessage('valid')))
    const cases: Array<[string, Buffer]> = [
      ['malformed-final', Buffer.from('{"type":"assistant"')],
      ['blank-final', Buffer.concat([valid, Buffer.from('\n   ')])],
      ['empty-middle', Buffer.concat([valid, Buffer.from('\n\n'), valid])],
      ['utf8-bom', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), valid])],
      ['invalid-utf8', Buffer.from([0x7b, 0xff, 0x7d])],
    ]

    for (const [name, bytes] of cases) {
      const filePath = sourcePath(`${name}.jsonl`)
      writeFileSync(filePath, bytes)

      await expect(readClaudePresentationSourceSnapshot(filePath))
        .rejects.toMatchObject({ code: 'corrupt_source' })
      expect(Buffer.compare(readFileSync(filePath), bytes)).toBe(0)
    }
  })

  test('Given exact and oversized lines When read Then enforces the 8 MiB byte boundary', async () => {
    const prefix = Buffer.from('{"type":"boundary","payload":"')
    const suffix = Buffer.from('"}')
    const payloadBytes = CLAUDE_PRESENTATION_SOURCE_MAX_LINE_BYTES
      - prefix.byteLength
      - suffix.byteLength
    const exactLine = Buffer.concat([
      prefix,
      Buffer.alloc(payloadBytes, 0x61),
      suffix,
    ])
    expect(exactLine.byteLength).toBe(CLAUDE_PRESENTATION_SOURCE_MAX_LINE_BYTES)
    writeFileSync(sourcePath(), exactLine)

    const exact = await readClaudePresentationSourceSnapshot(sourcePath())
    expect(exact.sourceRecordBytes[0]!.byteLength)
      .toBe(CLAUDE_PRESENTATION_SOURCE_MAX_LINE_BYTES)

    const oversized = Buffer.concat([exactLine, Buffer.from(' ')])
    writeFileSync(sourcePath(), oversized)
    await expect(readClaudePresentationSourceSnapshot(sourcePath()))
      .rejects.toMatchObject({ code: 'line_too_large' })
    expect(readFileSync(sourcePath())).toEqual(oversized)
  })

  test('Given an oversized sparse source When read Then rejects before unbounded allocation', async () => {
    writeFileSync(sourcePath(), '')
    const oversizedFileBytes = CLAUDE_PRESENTATION_SOURCE_MAX_TOTAL_BYTES
      + CLAUDE_PRESENTATION_SOURCE_MAX_RECORDS
      + 1
    truncateSync(sourcePath(), oversizedFileBytes)

    await expect(readClaudePresentationSourceSnapshot(sourcePath()))
      .rejects.toMatchObject({ code: 'source_too_large' })
    expect(statSync(sourcePath()).size).toBe(oversizedFileBytes)
  })

  test('Given the record-count boundary When read Then accepts 100k and rejects the next record', async () => {
    const record = `${JSON.stringify({ type: 'count' })}\n`
    writeFileSync(sourcePath(), record.repeat(CLAUDE_PRESENTATION_SOURCE_MAX_RECORDS))

    const exact = await readClaudePresentationSourceSnapshot(sourcePath())
    expect(exact.messages).toHaveLength(CLAUDE_PRESENTATION_SOURCE_MAX_RECORDS)
    expect(exact.sourceRecordBytes).toHaveLength(CLAUDE_PRESENTATION_SOURCE_MAX_RECORDS)

    appendFileSync(sourcePath(), record)
    await expect(readClaudePresentationSourceSnapshot(sourcePath()))
      .rejects.toMatchObject({ code: 'too_many_records' })
  })

  test('Given a symlink or non-regular source When read Then rejects without following it', async () => {
    const target = sourcePath('target.jsonl')
    const link = sourcePath('link.jsonl')
    writeFileSync(target, JSON.stringify(currentMessage('target')))
    symlinkSync(target, link)
    await expect(readClaudePresentationSourceSnapshot(link))
      .rejects.toMatchObject({ code: 'invalid_path' })

    const directory = sourcePath('directory')
    mkdirSync(directory)
    await expect(readClaudePresentationSourceSnapshot(directory))
      .rejects.toMatchObject({ code: 'invalid_path' })

    if (process.platform !== 'win32') {
      const fifo = sourcePath('source.fifo')
      expect(spawnSync('mkfifo', [fifo]).status).toBe(0)
      await expect(readClaudePresentationSourceSnapshot(fifo))
        .rejects.toMatchObject({ code: 'invalid_path' })
    }
  })

  test('Given same-inode grow, shrink, or rewrite during read When snapshotting Then rejects', async () => {
    const original = `${JSON.stringify(currentMessage('one'))}\n`
    const sameSizeReplacement = `${JSON.stringify(currentMessage('two'))}\n`
    expect(Buffer.byteLength(sameSizeReplacement)).toBe(Buffer.byteLength(original))

    const mutations: Array<[string, (filePath: string) => void]> = [
      ['grow', filePath => appendFileSync(filePath, original)],
      ['shrink', filePath => truncateSync(filePath, 1)],
      ['rewrite', filePath => writeFileSync(filePath, sameSizeReplacement)],
    ]

    for (const [name, mutate] of mutations) {
      const filePath = sourcePath(`${name}.jsonl`)
      writeFileSync(filePath, original)

      await expect(readClaudePresentationSourceSnapshot(filePath, {
        faultHooks: { afterReadMetadata: () => mutate(filePath) },
      })).rejects.toMatchObject({ code: 'source_changed' })
    }
  })

  test('Given path replacement after open When snapshotting Then rejects the old inode', async () => {
    const filePath = sourcePath()
    const movedPath = sourcePath('opened-inode.jsonl')
    const replacementPath = sourcePath('replacement.jsonl')
    writeFileSync(filePath, JSON.stringify(currentMessage('original')))
    writeFileSync(replacementPath, JSON.stringify(currentMessage('replacement')))

    await expect(readClaudePresentationSourceSnapshot(filePath, {
      faultHooks: {
        afterReadMetadata: () => {
          renameSync(filePath, movedPath)
          renameSync(replacementPath, filePath)
        },
      },
    })).rejects.toMatchObject({ code: 'source_changed' })
  })
})
