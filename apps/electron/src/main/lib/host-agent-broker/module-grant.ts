import { createHash, randomBytes as cryptoRandomBytes, timingSafeEqual } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import { chmod, lstat, mkdir, open, realpath, rm, rmdir } from 'node:fs/promises'
import path from 'node:path'

export const HOST_AGENT_BROKER_METHODS = Object.freeze([
  'capabilities',
  'session-create',
  'turn-create',
  'events-read',
  'turn-interrupt',
  'session-delete',
] as const)

export type HostAgentBrokerMethod = (typeof HOST_AGENT_BROKER_METHODS)[number]

export const MODULE_GRANT_LIMITS = Object.freeze({
  tokenBytes: 32,
  tokenFileBytes: 64,
  grantIdBytes: 16,
  maxActiveGrants: 64,
  maxWorkspaceRoots: 32,
  maxPathBytes: 4_096,
  maxIdentifierBytes: 128,
  maxAllowedMethods: HOST_AGENT_BROKER_METHODS.length,
  tokenFilesPerGrant: 1,
})

export interface IssueModuleGrantInput {
  moduleId: string
  lifecycleId: string
  allowedMethods: readonly HostAgentBrokerMethod[]
  workspaceRoots: readonly string[]
}

export interface IssuedModuleGrant {
  readonly grantId: string
  readonly tokenFilePath: string
}

export interface ModuleGrantView {
  readonly grantId: string
  readonly moduleId: string
  readonly lifecycleId: string
  readonly allowedMethods: readonly HostAgentBrokerMethod[]
  readonly workspaceRoots: readonly string[]
}

export interface ModuleGrantServiceOptions {
  rootDir: string
  randomBytes?: (size: number) => Uint8Array
}

interface GrantRecord {
  readonly view: ModuleGrantView
  readonly tokenDigest: Buffer
  readonly grantDir: string
  readonly tokenFilePath: string
}

interface CleanupTarget {
  readonly grantDir: string
  readonly tokenFilePath: string
}

interface IssueInputSnapshot {
  readonly moduleId: string
  readonly lifecycleId: string
  readonly allowedMethods: readonly HostAgentBrokerMethod[]
  readonly workspaceRoots: readonly string[]
}

const ALLOWED_METHOD_SET = new Set<string>(HOST_AGENT_BROKER_METHODS)
const SECURE_DIRECTORY_MODE = 0o700
const SECURE_FILE_MODE = 0o600
const PERMISSION_MASK = 0o7777
const TOKEN_PATTERN = /^[a-f0-9]{64}$/

export class ModuleGrantService {
  private readonly configuredRootDir: string
  private readonly randomBytes: (size: number) => Uint8Array
  private readonly grants = new Map<string, GrantRecord>()
  private readonly cleanupTargets = new Map<string, CleanupTarget>()
  private readonly cleanupPromises = new Map<string, Promise<void>>()
  private operationTail: Promise<void> = Promise.resolve()
  private canonicalRootDir: string | undefined
  private disposed = false
  private disposePromise: Promise<void> | undefined

  constructor(options: ModuleGrantServiceOptions) {
    this.configuredRootDir = validateConfiguredRoot(options.rootDir)
    this.randomBytes = options.randomBytes ?? cryptoRandomBytes
  }

  async issue(input: IssueModuleGrantInput): Promise<IssuedModuleGrant> {
    const snapshot = snapshotIssueInput(input)

    return await this.enqueue(async () => {
      this.assertActive()
      if (this.grants.size >= MODULE_GRANT_LIMITS.maxActiveGrants) {
        throw new Error('Module grant limit exceeded')
      }

      const workspaceRoots = await canonicalizeWorkspaceRoots(snapshot.workspaceRoots)
      this.assertActive()

      const rootDir = await this.ensureSecureRoot()
      this.assertActive()

      const grantIdBytes = this.getRandomBytes(MODULE_GRANT_LIMITS.grantIdBytes)
      const tokenBytes = this.getRandomBytes(MODULE_GRANT_LIMITS.tokenBytes)
      const tokenFileBytes = Buffer.from(tokenBytes.toString('hex'), 'ascii')
      const grantId = grantIdBytes.toString('hex')
      grantIdBytes.fill(0)
      tokenBytes.fill(0)

      if (tokenFileBytes.byteLength !== MODULE_GRANT_LIMITS.tokenFileBytes) {
        tokenFileBytes.fill(0)
        throw new Error('Unable to issue module grant')
      }

      const grantDir = path.join(rootDir, grantId)
      const tokenFilePath = path.join(grantDir, 'token')
      assertDescendantPath(grantDir, rootDir)
      assertDescendantPath(tokenFilePath, grantDir)
      assertPathLength(tokenFilePath)

      const tokenDigest = createHash('sha256').update(tokenFileBytes).digest()
      if (this.grants.has(grantId) || this.hasTokenDigest(tokenDigest)) {
        tokenDigest.fill(0)
        tokenFileBytes.fill(0)
        throw new Error('Unable to issue module grant')
      }

      let createdGrantDir = false
      try {
        await mkdir(grantDir, { mode: SECURE_DIRECTORY_MODE })
        createdGrantDir = true
        await chmod(grantDir, SECURE_DIRECTORY_MODE)
        const canonicalGrantDir = await assertSecureDirectory(grantDir)
        assertDescendantPath(canonicalGrantDir, rootDir)

        await writeTokenFile(tokenFilePath, tokenFileBytes)
        const canonicalTokenFile = await realpath(tokenFilePath)
        assertDescendantPath(canonicalTokenFile, canonicalGrantDir)
        this.assertActive()

        const view = freezeGrantView({
          grantId,
          moduleId: snapshot.moduleId,
          lifecycleId: snapshot.lifecycleId,
          allowedMethods: snapshot.allowedMethods,
          workspaceRoots,
        })
        this.grants.set(grantId, {
          view,
          tokenDigest,
          grantDir: canonicalGrantDir,
          tokenFilePath: canonicalTokenFile,
        })

        return Object.freeze({ grantId, tokenFilePath: canonicalTokenFile })
      } catch (error) {
        tokenDigest.fill(0)
        if (createdGrantDir) {
          try {
            await removeGrantDirectory({ grantDir, tokenFilePath })
          } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'Module grant issue cleanup failed')
          }
        }
        throw error
      } finally {
        tokenFileBytes.fill(0)
      }
    })
  }

  authenticate(bearer: unknown): ModuleGrantView | null {
    try {
      if (this.disposed || typeof bearer !== 'string' || !TOKEN_PATTERN.test(bearer)) return null
      if (Buffer.byteLength(bearer, 'ascii') !== MODULE_GRANT_LIMITS.tokenFileBytes) return null

      const bearerBytes = Buffer.from(bearer, 'ascii')
      const candidateDigest = createHash('sha256').update(bearerBytes).digest()
      bearerBytes.fill(0)

      let matched: ModuleGrantView | null = null
      for (const record of this.grants.values()) {
        if (timingSafeEqual(candidateDigest, record.tokenDigest)) matched = record.view
      }
      candidateDigest.fill(0)
      return matched
    } catch {
      return null
    }
  }

  revoke(grantId: string): Promise<void> {
    const record = this.grants.get(grantId)
    if (record) {
      this.grants.delete(grantId)
      record.tokenDigest.fill(0)
      this.cleanupTargets.set(grantId, {
        grantDir: record.grantDir,
        tokenFilePath: record.tokenFilePath,
      })
    }

    return this.scheduleCleanup(grantId)
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise

    this.disposed = true
    for (const [grantId, record] of this.grants) {
      record.tokenDigest.fill(0)
      this.cleanupTargets.set(grantId, {
        grantDir: record.grantDir,
        tokenFilePath: record.tokenFilePath,
      })
    }
    this.grants.clear()

    this.disposePromise = this.enqueue(async () => {
      const cleanupErrors: unknown[] = []
      for (const [grantId, target] of [...this.cleanupTargets]) {
        try {
          await removeGrantDirectory(target)
          this.cleanupTargets.delete(grantId)
        } catch (error) {
          cleanupErrors.push(error)
        }
      }
      if (cleanupErrors.length > 0) throw new AggregateError(cleanupErrors, 'Module grant dispose cleanup failed')
    })
    return this.disposePromise
  }

  private assertActive(): void {
    if (this.disposed) throw new Error('Module grant service is disposed')
  }

  private getRandomBytes(size: number): Buffer {
    const value = this.randomBytes(size)
    if (!(value instanceof Uint8Array) || value.byteLength !== size) {
      throw new Error('Unable to issue module grant')
    }
    return Buffer.from(value)
  }

  private hasTokenDigest(candidate: Buffer): boolean {
    for (const record of this.grants.values()) {
      if (timingSafeEqual(candidate, record.tokenDigest)) return true
    }
    return false
  }

  private async ensureSecureRoot(): Promise<string> {
    if (this.canonicalRootDir) {
      const currentRoot = await assertSecureDirectory(this.canonicalRootDir)
      if (currentRoot !== this.canonicalRootDir) throw new Error('Module grant root changed')
      return currentRoot
    }

    let created = false
    try {
      await lstat(this.configuredRootDir)
    } catch (error) {
      if (!isFileNotFoundError(error)) throw error

      const parentDir = await realpath(path.dirname(this.configuredRootDir))
      const rootCandidate = path.join(parentDir, path.basename(this.configuredRootDir))
      assertPathLength(rootCandidate)
      await mkdir(rootCandidate, { mode: SECURE_DIRECTORY_MODE })
      await chmod(rootCandidate, SECURE_DIRECTORY_MODE)
      created = true
    }

    try {
      const canonicalRootDir = await assertSecureDirectory(this.configuredRootDir)
      this.canonicalRootDir = canonicalRootDir
      return canonicalRootDir
    } catch (error) {
      if (created) await rmdir(this.configuredRootDir).catch(() => undefined)
      throw error
    }
  }

  private scheduleCleanup(grantId: string): Promise<void> {
    const existing = this.cleanupPromises.get(grantId)
    if (existing) return existing

    const target = this.cleanupTargets.get(grantId)
    if (!target) return Promise.resolve()

    const cleanup = this.enqueue(async () => {
      await removeGrantDirectory(target)
      this.cleanupTargets.delete(grantId)
    })
    this.cleanupPromises.set(grantId, cleanup)
    void cleanup.finally(() => this.cleanupPromises.delete(grantId)).catch(() => undefined)
    return cleanup
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationTail.then(operation, operation)
    this.operationTail = result.then(() => undefined, () => undefined)
    return result
  }
}

function snapshotIssueInput(input: IssueModuleGrantInput): IssueInputSnapshot {
  if (!input || typeof input !== 'object') throw new Error('Invalid module grant input')

  const moduleId = validateIdentifier(input.moduleId, 'module ID')
  const lifecycleId = validateIdentifier(input.lifecycleId, 'lifecycle ID')
  if (!Array.isArray(input.allowedMethods) || input.allowedMethods.length === 0) {
    throw new Error('At least one allowed method is required')
  }
  if (input.allowedMethods.length > MODULE_GRANT_LIMITS.maxAllowedMethods) {
    throw new Error('Allowed method limit exceeded')
  }
  if (!Array.isArray(input.workspaceRoots) || input.workspaceRoots.length === 0) {
    throw new Error('At least one workspace root is required')
  }
  if (input.workspaceRoots.length > MODULE_GRANT_LIMITS.maxWorkspaceRoots) {
    throw new Error('Workspace root limit exceeded')
  }

  const allowedMethods = [...new Set(input.allowedMethods)]
  if (allowedMethods.some((method) => typeof method !== 'string' || !ALLOWED_METHOD_SET.has(method))) {
    throw new Error('Unsupported module grant method')
  }

  const workspaceRoots = input.workspaceRoots.map((root) => {
    if (
      typeof root !== 'string' ||
      root.length === 0 ||
      root !== root.trim() ||
      !path.isAbsolute(root)
    ) {
      throw new Error('Invalid workspace root')
    }
    assertPathLength(root)
    return root
  })

  return Object.freeze({
    moduleId,
    lifecycleId,
    allowedMethods: Object.freeze(allowedMethods) as readonly HostAgentBrokerMethod[],
    workspaceRoots: Object.freeze(workspaceRoots),
  })
}

async function canonicalizeWorkspaceRoots(roots: readonly string[]): Promise<readonly string[]> {
  const canonicalRoots: string[] = []
  const seen = new Set<string>()

  for (const root of roots) {
    const resolvedRoot = path.resolve(root)
    assertPathLength(resolvedRoot)
    const before = await lstat(resolvedRoot)
    if (before.isSymbolicLink() || !before.isDirectory()) throw new Error('Workspace root must be a real directory')

    const canonicalRoot = await realpath(resolvedRoot)
    const after = await lstat(canonicalRoot)
    if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino) {
      throw new Error('Workspace root changed during validation')
    }
    assertPathLength(canonicalRoot)

    if (!seen.has(canonicalRoot)) {
      seen.add(canonicalRoot)
      canonicalRoots.push(canonicalRoot)
    }
  }

  return Object.freeze(canonicalRoots)
}

function freezeGrantView(input: ModuleGrantView): ModuleGrantView {
  return Object.freeze({
    grantId: input.grantId,
    moduleId: input.moduleId,
    lifecycleId: input.lifecycleId,
    allowedMethods: Object.freeze([...input.allowedMethods]),
    workspaceRoots: Object.freeze([...input.workspaceRoots]),
  })
}

async function assertSecureDirectory(directoryPath: string): Promise<string> {
  const before = await lstat(directoryPath)
  if (before.isSymbolicLink() || !before.isDirectory()) throw new Error('Module grant directory is unsafe')
  if ((before.mode & PERMISSION_MASK) !== SECURE_DIRECTORY_MODE) {
    throw new Error('Module grant directory permissions are unsafe')
  }
  if (typeof process.getuid === 'function' && before.uid !== process.getuid()) {
    throw new Error('Module grant directory owner is unsafe')
  }

  const canonicalPath = await realpath(directoryPath)
  const after = await lstat(canonicalPath)
  if (!after.isDirectory() || before.dev !== after.dev || before.ino !== after.ino) {
    throw new Error('Module grant directory changed during validation')
  }
  return canonicalPath
}

async function writeTokenFile(tokenFilePath: string, token: Buffer): Promise<void> {
  if (token.byteLength !== MODULE_GRANT_LIMITS.tokenFileBytes) {
    throw new Error('Invalid module grant token size')
  }

  const noFollow = fsConstants.O_NOFOLLOW ?? 0
  const handle = await open(
    tokenFilePath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow,
    SECURE_FILE_MODE,
  )

  try {
    await handle.chmod(SECURE_FILE_MODE)
    await handle.writeFile(token)
    await handle.sync()
    const stats = await handle.stat()
    if (!stats.isFile() || (stats.mode & PERMISSION_MASK) !== SECURE_FILE_MODE) {
      throw new Error('Module grant token file is unsafe')
    }
    if (stats.size !== MODULE_GRANT_LIMITS.tokenFileBytes) {
      throw new Error('Module grant token file size is unsafe')
    }
  } finally {
    await handle.close()
  }
}

async function removeGrantDirectory(target: CleanupTarget): Promise<void> {
  assertDescendantPath(target.tokenFilePath, target.grantDir)

  let grantStats
  try {
    grantStats = await lstat(target.grantDir)
  } catch (error) {
    if (isFileNotFoundError(error)) return
    throw error
  }

  if (grantStats.isSymbolicLink()) {
    await rm(target.grantDir, { force: true })
    return
  }
  if (!grantStats.isDirectory()) throw new Error('Module grant cleanup path is unsafe')

  const canonicalGrantDir = await realpath(target.grantDir)
  const canonicalGrantStats = await lstat(canonicalGrantDir)
  if (
    canonicalGrantDir !== target.grantDir ||
    grantStats.dev !== canonicalGrantStats.dev ||
    grantStats.ino !== canonicalGrantStats.ino
  ) {
    throw new Error('Module grant cleanup path changed')
  }

  let tokenStats
  try {
    tokenStats = await lstat(target.tokenFilePath)
  } catch (error) {
    if (!isFileNotFoundError(error)) throw error
  }

  if (tokenStats) {
    if (!tokenStats.isFile() && !tokenStats.isSymbolicLink()) {
      throw new Error('Module grant token cleanup path is unsafe')
    }
    if (tokenStats.isFile()) {
      const canonicalTokenFile = await realpath(target.tokenFilePath)
      assertDescendantPath(canonicalTokenFile, canonicalGrantDir)
    }
    await rm(target.tokenFilePath, { force: true })
  }

  await rmdir(target.grantDir)
}

function validateConfiguredRoot(rootDir: string): string {
  if (
    typeof rootDir !== 'string' ||
    rootDir.length === 0 ||
    rootDir !== rootDir.trim() ||
    !path.isAbsolute(rootDir)
  ) {
    throw new Error('Invalid module grant root')
  }
  const resolvedRoot = path.resolve(rootDir)
  assertPathLength(resolvedRoot)
  if (resolvedRoot === path.parse(resolvedRoot).root) throw new Error('Invalid module grant root')
  return resolvedRoot
}

function validateIdentifier(value: string, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) {
    throw new Error(`Invalid ${label}`)
  }
  if (Buffer.byteLength(value, 'utf8') > MODULE_GRANT_LIMITS.maxIdentifierBytes || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`Invalid ${label}`)
  }
  return value
}

function assertPathLength(value: string): void {
  if (Buffer.byteLength(value, 'utf8') > MODULE_GRANT_LIMITS.maxPathBytes) {
    throw new Error('Module grant path limit exceeded')
  }
}

function assertDescendantPath(childPath: string, parentPath: string): void {
  const relativePath = path.relative(parentPath, childPath)
  if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
    throw new Error('Module grant path escaped its root')
  }
}

function isFileNotFoundError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}
