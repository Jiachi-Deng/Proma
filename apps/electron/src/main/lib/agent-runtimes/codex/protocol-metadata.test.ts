import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { CODEX_APP_SERVER_PROTOCOL } from './protocol-metadata'

const generatedRoot = path.join(import.meta.dir, CODEX_APP_SERVER_PROTOCOL.generatedDirectory)

describe('Codex 0.139.0 stable protocol bindings', () => {
  test('locks generator provenance without enabling experimental bindings', () => {
    expect(CODEX_APP_SERVER_PROTOCOL).toMatchObject({
      codexVersion: '0.139.0',
      protocolVersion: '0.139.0-stable',
      adapterVersion: '1',
      experimental: false,
      generatedFileCount: 554,
    })
    expect(CODEX_APP_SERVER_PROTOCOL.generatorCommand).not.toContain('--experimental')
  })

  test('contains the stable vertical-slice request and notification unions', () => {
    const clientRequest = readGenerated('ClientRequest.ts')
    const serverNotification = readGenerated('ServerNotification.ts')
    const serverRequest = readGenerated('ServerRequest.ts')

    for (const method of [
      'initialize',
      'thread/start',
      'thread/resume',
      'turn/start',
      'turn/interrupt',
      'account/login/start',
    ]) {
      expect(clientRequest).toContain(`"method": "${method}"`)
    }
    for (const method of [
      'item/agentMessage/delta',
      'item/reasoning/summaryTextDelta',
      'thread/tokenUsage/updated',
      'turn/completed',
      'account/login/completed',
    ]) {
      expect(serverNotification).toContain(`"method": "${method}"`)
    }
    expect(serverRequest).toContain('item/commandExecution/requestApproval')
    expect(serverRequest).toContain('item/fileChange/requestApproval')
  })

  test('keeps the committed generated tree complete', () => {
    expect(countFiles(generatedRoot)).toBe(CODEX_APP_SERVER_PROTOCOL.generatedFileCount)
  })
})

function readGenerated(relativePath: string): string {
  return readFileSync(path.join(generatedRoot, relativePath), 'utf-8')
}

function countFiles(root: string): number {
  let count = 0
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const entryPath = path.join(root, entry.name)
    if (entry.isDirectory()) count += countFiles(entryPath)
    else if (entry.isFile()) count += 1
  }
  return count
}
