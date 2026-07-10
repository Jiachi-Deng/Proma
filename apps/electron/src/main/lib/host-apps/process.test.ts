import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { startHostAppProcess } from './process'
import { redactHostAppLogText } from './security'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('Host App process logs', () => {
  test('redacts common secret forms before persistence', () => {
    const value = [
      'OPENAI_API_KEY=sk-example-secret-value',
      'Authorization: Bearer access-token-value',
      'github_pat_example_secret_value',
    ].join('\n')

    const redacted = redactHostAppLogText(value)

    expect(redacted).not.toContain('sk-example-secret-value')
    expect(redacted).not.toContain('access-token-value')
    expect(redacted).not.toContain('github_pat_example_secret_value')
    expect(redacted).toContain('[REDACTED]')
  })

  test('redacts command arguments and child output while preserving callbacks', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'proma-host-process-log-'))
    roots.push(root)
    const logPath = path.join(root, 'logs', 'latest.log')
    const callbackLines: string[] = []
    const secret = 'sk-process-secret-value'
    const handle = await startHostAppProcess({
      command: process.execPath,
      args: ['-e', `console.log("TOKEN=${secret}")`, `API_KEY=${secret}`],
      cwd: root,
      env: { PATH: process.env.PATH },
      logPath,
      onStdoutLine: (line) => callbackLines.push(line),
    })

    await new Promise<void>((resolve) => handle.child.once('exit', () => resolve()))
    await waitForLogFlush()
    const persisted = readFileSync(logPath, 'utf-8')

    expect(callbackLines).toContain(`TOKEN=${secret}`)
    expect(persisted).not.toContain(secret)
    expect(persisted).toContain('TOKEN= [REDACTED]')
    expect(persisted).toContain('API_KEY= [REDACTED]')
  })
})

async function waitForLogFlush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 25))
}
