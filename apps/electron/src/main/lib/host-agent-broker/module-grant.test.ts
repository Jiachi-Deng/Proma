import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  HOST_AGENT_BROKER_METHODS,
  MODULE_GRANT_LIMITS,
  ModuleGrantService,
  type HostAgentBrokerMethod,
} from './module-grant'

const tempDirs: string[] = []
const services: ModuleGrantService[] = []

afterEach(async () => {
  await Promise.allSettled(services.splice(0).map((service) => service.dispose()))
  for (const tempDir of tempDirs.splice(0)) rmSync(tempDir, { force: true, recursive: true })
})

describe('ModuleGrantService issue and authenticate', () => {
  test('writes one 256-bit token to a secure file and returns no bearer secret', async () => {
    const random = deterministicRandom()
    const fixture = createFixture(random.bytes)

    const issued = await fixture.service.issue(defaultInput(fixture.workspaceRoot))
    const bearer = readFileSync(issued.tokenFilePath, 'utf8')
    const rootStats = lstatSync(realpathSync(fixture.grantRoot))
    const grantStats = lstatSync(path.dirname(issued.tokenFilePath))
    const tokenStats = lstatSync(issued.tokenFilePath)

    expect(random.calls).toEqual([MODULE_GRANT_LIMITS.grantIdBytes, MODULE_GRANT_LIMITS.tokenBytes])
    expect(bearer).toBe('02'.repeat(MODULE_GRANT_LIMITS.tokenBytes))
    expect(Buffer.byteLength(bearer, 'ascii')).toBe(MODULE_GRANT_LIMITS.tokenFileBytes)
    expect(Object.keys(issued).sort()).toEqual(['grantId', 'tokenFilePath'])
    expect(Object.isFrozen(issued)).toBe(true)
    expect(rootStats.mode & 0o7777).toBe(0o700)
    expect(grantStats.mode & 0o7777).toBe(0o700)
    expect(tokenStats.isFile()).toBe(true)
    expect(tokenStats.mode & 0o7777).toBe(0o600)
    expect(tokenStats.size).toBe(MODULE_GRANT_LIMITS.tokenFileBytes)
  })

  test('authenticates with timing-safe digest state and returns a deeply frozen secret-free view', async () => {
    const fixture = createFixture(deterministicRandom().bytes)
    const input = defaultInput(fixture.workspaceRoot, {
      allowedMethods: ['capabilities', 'turn-create', 'capabilities'],
      workspaceRoots: [fixture.workspaceRoot, path.join(fixture.workspaceRoot, '.')],
    })
    const inputBefore = structuredClone(input)

    const issued = await fixture.service.issue(input)
    const bearer = readFileSync(issued.tokenFilePath, 'utf8')
    const view = fixture.service.authenticate(bearer)

    expect(view).toEqual({
      grantId: issued.grantId,
      moduleId: 'open-design',
      lifecycleId: 'process-42',
      allowedMethods: ['capabilities', 'turn-create'],
      workspaceRoots: [realpathSync(fixture.workspaceRoot)],
    })
    expect(Object.keys(view!).sort()).toEqual([
      'allowedMethods',
      'grantId',
      'lifecycleId',
      'moduleId',
      'workspaceRoots',
    ])
    expect(Object.isFrozen(view)).toBe(true)
    expect(Object.isFrozen(view!.allowedMethods)).toBe(true)
    expect(Object.isFrozen(view!.workspaceRoots)).toBe(true)
    expect(JSON.stringify(view)).not.toContain(bearer)
    expect(JSON.stringify(view)).not.toContain(issued.tokenFilePath)
    expect(input).toEqual(inputBefore)

    const records = (fixture.service as unknown as { grants: Map<string, Record<string, unknown>> }).grants
    const record = [...records.values()][0]
    if (!record) throw new Error('Expected one active grant record')
    expect(Object.keys(record).sort()).toEqual(['grantDir', 'tokenDigest', 'tokenFilePath', 'view'])
    expect(JSON.stringify(record)).not.toContain(bearer)
  })

  test('returns null for every malformed or incorrect bearer without echoing or throwing', async () => {
    const fixture = createFixture(deterministicRandom(0xaa).bytes)
    const issued = await fixture.service.issue(defaultInput(fixture.workspaceRoot))
    const bearer = readFileSync(issued.tokenFilePath, 'utf8')
    const wrongBearer = `${bearer.slice(0, -1)}${bearer.endsWith('0') ? '1' : '0'}`

    const invalidValues: unknown[] = [
      wrongBearer,
      bearer.toUpperCase(),
      bearer.slice(1),
      `${bearer}0`,
      'not-a-token',
      '',
      null,
      undefined,
      42,
      new String(bearer),
      new Proxy({}, { get: () => { throw new Error(bearer) } }),
    ]

    for (const value of invalidValues) expect(fixture.service.authenticate(value)).toBeNull()
    expect(fixture.service.authenticate(bearer)).not.toBeNull()
  })

  test('binds each concurrent grant to its own module lifecycle and token', async () => {
    const fixture = createFixture(deterministicRandom(10).bytes)

    const [first, second] = await Promise.all([
      fixture.service.issue(defaultInput(fixture.workspaceRoot, {
        moduleId: 'open-design',
        lifecycleId: 'process-a',
      })),
      fixture.service.issue(defaultInput(fixture.workspaceRoot, {
        moduleId: 'open-science',
        lifecycleId: 'process-b',
      })),
    ])
    const firstBearer = readFileSync(first.tokenFilePath, 'utf8')
    const secondBearer = readFileSync(second.tokenFilePath, 'utf8')

    expect(first.grantId).not.toBe(second.grantId)
    expect(firstBearer).not.toBe(secondBearer)
    expect(fixture.service.authenticate(firstBearer)?.lifecycleId).toBe('process-a')
    expect(fixture.service.authenticate(secondBearer)?.lifecycleId).toBe('process-b')

    const revokingFirst = fixture.service.revoke(first.grantId)
    expect(fixture.service.authenticate(firstBearer)).toBeNull()
    expect(fixture.service.authenticate(secondBearer)?.moduleId).toBe('open-science')
    await revokingFirst
    expect(existsSync(first.tokenFilePath)).toBe(false)
    expect(existsSync(second.tokenFilePath)).toBe(true)
  })
})

describe('ModuleGrantService filesystem boundary', () => {
  test('rejects an existing root that is a symlink, non-directory, or has unsafe permissions', async () => {
    const fixture = createBaseFixture()
    const workspaceRoot = createWorkspace(fixture.baseDir)

    const realGrantRoot = path.join(fixture.baseDir, 'real-grants')
    mkdirSync(realGrantRoot, { mode: 0o700 })
    const symlinkRoot = path.join(fixture.baseDir, 'symlink-grants')
    symlinkSync(realGrantRoot, symlinkRoot, 'dir')
    const symlinkService = trackService(new ModuleGrantService({ rootDir: symlinkRoot }))
    await expect(symlinkService.issue(defaultInput(workspaceRoot))).rejects.toThrow('unsafe')

    const fileRoot = path.join(fixture.baseDir, 'grant-file')
    writeFileSync(fileRoot, 'not a directory', { mode: 0o600 })
    const fileService = trackService(new ModuleGrantService({ rootDir: fileRoot }))
    await expect(fileService.issue(defaultInput(workspaceRoot))).rejects.toThrow('unsafe')

    const broadRoot = path.join(fixture.baseDir, 'broad-grants')
    mkdirSync(broadRoot, { mode: 0o755 })
    chmodSync(broadRoot, 0o755)
    const broadService = trackService(new ModuleGrantService({ rootDir: broadRoot }))
    await expect(broadService.issue(defaultInput(workspaceRoot))).rejects.toThrow('permissions')
  })

  test('rejects missing, file, and symlink workspace roots including an outside symlink escape', async () => {
    const fixture = createFixture(deterministicRandom().bytes)
    const outsideRoot = path.join(fixture.baseDir, 'outside')
    mkdirSync(outsideRoot, { mode: 0o700 })
    const symlinkRoot = path.join(fixture.baseDir, 'workspace-link')
    symlinkSync(outsideRoot, symlinkRoot, 'dir')
    const fileRoot = path.join(fixture.baseDir, 'workspace-file')
    writeFileSync(fileRoot, 'file')

    await expect(fixture.service.issue(defaultInput(symlinkRoot))).rejects.toThrow('real directory')
    await expect(fixture.service.issue(defaultInput(fileRoot))).rejects.toThrow('real directory')
    await expect(fixture.service.issue(defaultInput(path.join(fixture.baseDir, 'missing')))).rejects.toThrow()
    expect(existsSync(fixture.grantRoot)).toBe(false)
  })

  test('keeps generated grant and token paths under the canonical secure root', async () => {
    const fixture = createFixture(deterministicRandom(30).bytes)
    const issued = await fixture.service.issue(defaultInput(fixture.workspaceRoot))
    const canonicalRoot = realpathSync(fixture.grantRoot)
    const canonicalGrantDir = realpathSync(path.dirname(issued.tokenFilePath))
    const canonicalTokenFile = realpathSync(issued.tokenFilePath)

    expect(isDescendant(canonicalGrantDir, canonicalRoot)).toBe(true)
    expect(isDescendant(canonicalTokenFile, canonicalGrantDir)).toBe(true)
    expect(path.basename(canonicalTokenFile)).toBe('token')
    expect(path.basename(canonicalGrantDir)).toMatch(/^[a-f0-9]{32}$/)
  })

  test('rejects relative root inputs instead of resolving path traversal against process cwd', async () => {
    expect(() => new ModuleGrantService({ rootDir: '../grants' })).toThrow('Invalid module grant root')

    const fixture = createFixture(deterministicRandom().bytes)
    await expect(fixture.service.issue(defaultInput(fixture.workspaceRoot, {
      workspaceRoots: ['../outside'],
    }))).rejects.toThrow('Invalid workspace root')
    expect(existsSync(fixture.grantRoot)).toBe(false)
  })

  test('rejects a pre-existing grant path instead of reusing unsafe filesystem state', async () => {
    const fixture = createBaseFixture()
    const workspaceRoot = createWorkspace(fixture.baseDir)
    const grantRoot = path.join(fixture.baseDir, 'grants')
    mkdirSync(grantRoot, { mode: 0o700 })
    const predictedGrantId = '01'.repeat(MODULE_GRANT_LIMITS.grantIdBytes)
    const predictedGrantDir = path.join(grantRoot, predictedGrantId)
    mkdirSync(predictedGrantDir, { mode: 0o755 })
    chmodSync(predictedGrantDir, 0o755)
    const service = trackService(new ModuleGrantService({
      rootDir: grantRoot,
      randomBytes: deterministicRandom().bytes,
    }))

    await expect(service.issue(defaultInput(workspaceRoot))).rejects.toThrow()
    expect(lstatSync(predictedGrantDir).mode & 0o7777).toBe(0o755)
    expect(existsSync(path.join(predictedGrantDir, 'token'))).toBe(false)
  })
})

describe('ModuleGrantService revoke, dispose, and limits', () => {
  test('revoke invalidates immediately, deletes the token file, and is idempotent', async () => {
    const fixture = createFixture(deterministicRandom().bytes)
    const issued = await fixture.service.issue(defaultInput(fixture.workspaceRoot))
    const bearer = readFileSync(issued.tokenFilePath, 'utf8')

    const firstRevoke = fixture.service.revoke(issued.grantId)
    expect(fixture.service.authenticate(bearer)).toBeNull()
    await Promise.all([firstRevoke, fixture.service.revoke(issued.grantId)])

    expect(existsSync(issued.tokenFilePath)).toBe(false)
    expect(existsSync(path.dirname(issued.tokenFilePath))).toBe(false)
    await fixture.service.revoke(issued.grantId)
  })

  test('revoke unlinks a replaced token symlink without touching its outside target', async () => {
    const fixture = createFixture(deterministicRandom(40).bytes)
    const issued = await fixture.service.issue(defaultInput(fixture.workspaceRoot))
    const outsideFile = path.join(fixture.baseDir, 'outside-token')
    writeFileSync(outsideFile, 'outside-secret', { mode: 0o600 })
    rmSync(issued.tokenFilePath)
    symlinkSync(outsideFile, issued.tokenFilePath)

    await fixture.service.revoke(issued.grantId)

    expect(readFileSync(outsideFile, 'utf8')).toBe('outside-secret')
    expect(existsSync(issued.tokenFilePath)).toBe(false)
    expect(existsSync(path.dirname(issued.tokenFilePath))).toBe(false)
  })

  test('dispose invalidates all tokens immediately, removes every token, and rejects future issue', async () => {
    const fixture = createFixture(deterministicRandom(50).bytes)
    const [first, second] = await Promise.all([
      fixture.service.issue(defaultInput(fixture.workspaceRoot, { lifecycleId: 'first' })),
      fixture.service.issue(defaultInput(fixture.workspaceRoot, { lifecycleId: 'second' })),
    ])
    const firstBearer = readFileSync(first.tokenFilePath, 'utf8')
    const secondBearer = readFileSync(second.tokenFilePath, 'utf8')

    const disposing = fixture.service.dispose()
    expect(fixture.service.authenticate(firstBearer)).toBeNull()
    expect(fixture.service.authenticate(secondBearer)).toBeNull()
    await Promise.all([disposing, fixture.service.dispose()])

    expect(existsSync(first.tokenFilePath)).toBe(false)
    expect(existsSync(second.tokenFilePath)).toBe(false)
    await expect(fixture.service.issue(defaultInput(fixture.workspaceRoot))).rejects.toThrow('disposed')
  })

  test('dispose waits for an in-flight issue and leaves no token file behind', async () => {
    const fixture = createFixture(deterministicRandom(70).bytes)

    const issuing = fixture.service.issue(defaultInput(fixture.workspaceRoot))
    await Promise.resolve()
    const disposing = fixture.service.dispose()

    await expect(issuing).rejects.toThrow('disposed')
    await disposing
    if (existsSync(fixture.grantRoot)) {
      expect(findTokenFiles(fixture.grantRoot)).toEqual([])
    }
  })

  test('enforces explicit method, workspace-root, identifier, path, random, and grant-count limits', async () => {
    const fixture = createFixture(deterministicRandom(80).bytes)
    const tooManyRoots = Array.from(
      { length: MODULE_GRANT_LIMITS.maxWorkspaceRoots + 1 },
      () => fixture.workspaceRoot,
    )
    const tooManyMethods = Array.from(
      { length: MODULE_GRANT_LIMITS.maxAllowedMethods + 1 },
      () => 'capabilities' as HostAgentBrokerMethod,
    )

    await expect(fixture.service.issue(defaultInput(fixture.workspaceRoot, {
      workspaceRoots: tooManyRoots,
    }))).rejects.toThrow('limit')
    await expect(fixture.service.issue(defaultInput(fixture.workspaceRoot, {
      allowedMethods: tooManyMethods,
    }))).rejects.toThrow('limit')
    await expect(fixture.service.issue(defaultInput(fixture.workspaceRoot, {
      moduleId: 'm'.repeat(MODULE_GRANT_LIMITS.maxIdentifierBytes + 1),
    }))).rejects.toThrow('Invalid module ID')

    expect(() => new ModuleGrantService({
      rootDir: path.join(fixture.baseDir, 'r'.repeat(MODULE_GRANT_LIMITS.maxPathBytes + 1)),
    })).toThrow('path limit')

    const invalidRandomFixture = createFixture((size) => Buffer.alloc(Math.max(0, size - 1)))
    await expect(invalidRandomFixture.service.issue(defaultInput(invalidRandomFixture.workspaceRoot)))
      .rejects.toThrow('Unable to issue')

    for (let index = 0; index < MODULE_GRANT_LIMITS.maxActiveGrants; index += 1) {
      await fixture.service.issue(defaultInput(fixture.workspaceRoot, { lifecycleId: `process-${index}` }))
    }
    await expect(fixture.service.issue(defaultInput(fixture.workspaceRoot, {
      lifecycleId: 'over-limit',
    }))).rejects.toThrow('grant limit')
  })

  test('exposes the exact fixed Host Broker method vocabulary', () => {
    expect(HOST_AGENT_BROKER_METHODS).toEqual([
      'capabilities',
      'session-create',
      'turn-create',
      'events-read',
      'turn-interrupt',
      'session-delete',
    ])
    expect(Object.isFrozen(HOST_AGENT_BROKER_METHODS)).toBe(true)
    expect(Object.isFrozen(MODULE_GRANT_LIMITS)).toBe(true)
    expect(MODULE_GRANT_LIMITS.tokenBytes).toBe(32)
    expect(MODULE_GRANT_LIMITS.tokenFilesPerGrant).toBe(1)
  })
})

function createFixture(randomBytes: (size: number) => Uint8Array): {
  baseDir: string
  grantRoot: string
  workspaceRoot: string
  service: ModuleGrantService
} {
  const fixture = createBaseFixture()
  const workspaceRoot = createWorkspace(fixture.baseDir)
  const grantRoot = path.join(fixture.baseDir, 'grants')
  const service = trackService(new ModuleGrantService({ rootDir: grantRoot, randomBytes }))
  return { ...fixture, grantRoot, workspaceRoot, service }
}

function createBaseFixture(): { baseDir: string } {
  const baseDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'proma-module-grant-')))
  tempDirs.push(baseDir)
  return { baseDir }
}

function createWorkspace(baseDir: string): string {
  const workspaceRoot = path.join(baseDir, 'workspace')
  mkdirSync(workspaceRoot, { mode: 0o700 })
  return workspaceRoot
}

function trackService(service: ModuleGrantService): ModuleGrantService {
  services.push(service)
  return service
}

function defaultInput(
  workspaceRoot: string,
  overrides: Partial<{
    moduleId: string
    lifecycleId: string
    allowedMethods: readonly HostAgentBrokerMethod[]
    workspaceRoots: readonly string[]
  }> = {},
) {
  return {
    moduleId: overrides.moduleId ?? 'open-design',
    lifecycleId: overrides.lifecycleId ?? 'process-42',
    allowedMethods: overrides.allowedMethods ?? ['capabilities', 'session-create', 'events-read'] as const,
    workspaceRoots: overrides.workspaceRoots ?? [workspaceRoot],
  }
}

function deterministicRandom(start = 1): {
  calls: number[]
  bytes: (size: number) => Uint8Array
} {
  let value = start
  const calls: number[] = []
  return {
    calls,
    bytes: (size) => {
      calls.push(size)
      const bytes = Buffer.alloc(size, value)
      value = (value + 1) % 256
      return bytes
    },
  }
}

function isDescendant(childPath: string, parentPath: string): boolean {
  const relativePath = path.relative(parentPath, childPath)
  return Boolean(relativePath) && !relativePath.startsWith('..') && !path.isAbsolute(relativePath)
}

function findTokenFiles(rootDir: string): string[] {
  const tokenFiles: string[] = []
  for (const grantId of readdirSync(rootDir)) {
    const tokenFile = path.join(rootDir, grantId, 'token')
    if (existsSync(tokenFile)) tokenFiles.push(tokenFile)
  }
  return tokenFiles
}
