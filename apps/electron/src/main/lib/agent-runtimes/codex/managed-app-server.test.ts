import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createManagedCodexAppServer } from './managed-app-server'

const tempDirs: string[] = []

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) rmSync(tempDir, { recursive: true, force: true })
})

describe('managed Codex app-server composition', () => {
  test('refuses to spawn when no verified active runtime is installed', async () => {
    const runtimeRoot = createTempDir('runtime')
    const logRoot = createTempDir('logs')
    let spawnCalled = false
    const supervisor = createManagedCodexAppServer({
      runtimeRoot,
      logRoot,
      clientInfo: { name: 'proma-test', title: 'Proma Test', version: '0.0.0' },
      createProcess() {
        spawnCalled = true
        throw new Error('must not spawn')
      },
    })

    await expect(supervisor.getProfileLease({
      id: 'profile-test',
      codexHome: createTempDir('home'),
    })).rejects.toMatchObject({ code: 'STATE_INVALID' })
    expect(spawnCalled).toBe(false)
    await supervisor.dispose()
  })
})

function createTempDir(label: string): string {
  const directory = mkdtempSync(path.join(tmpdir(), `proma-codex-${label}-`))
  tempDirs.push(directory)
  return directory
}
