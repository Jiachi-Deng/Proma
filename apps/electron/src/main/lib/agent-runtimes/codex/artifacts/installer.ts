import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, lstatSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  CODEX_RUNTIME_ARTIFACT_COMPATIBILITY,
  MAX_CODEX_RUNTIME_ARCHIVE_BYTES,
  parseRuntimeArtifactCatalogEntry,
  type RuntimeArtifactCatalogEntry,
} from './catalog'
import {
  downloadRuntimeArtifact,
  type RuntimeArtifactDownloadLimits,
} from './download'
import {
  assertRuntimeInstallNotAborted,
  CodexRuntimeArtifactError,
} from './errors'
import {
  extractAndValidateCodexRuntimePack,
  probeCodexRuntimeEntrypoint,
  type RuntimePackValidationLimits,
  type ValidatedCodexRuntimePack,
} from './runtime-pack'
import {
  verifyCodexRuntimeSignature,
  type CodexRuntimeSignatureDownloadLimits,
  type CodexRuntimeTrustedPublicKeys,
} from './signature'

export const CODEX_RUNTIME_INSTALL_STATE_SCHEMA_VERSION = 'codex-runtime-install-state-v1' as const

export type CodexRuntimeInstallStage =
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'validating'
  | 'activating'
  | 'rolling-back'
  | 'complete'

export interface CodexRuntimeInstallProgress {
  runtimeId: 'codex'
  stage: CodexRuntimeInstallStage
  downloadedBytes?: number
  totalBytes?: number
  sourceUrl?: string
  attempt?: number
  attempts?: number
}

export interface CodexRuntimeInstallationRecord {
  runtimeId: 'codex'
  runtimeVersion: '0.139.0'
  protocolVersion: '0.139.0-stable'
  adapterVersion: '1'
  platform: 'darwin-arm64'
  archiveSha256: string
  archiveSizeBytes: number
  sourceUrl: string
  entrypointSha256: string
  installPath: string
  entrypointPath: string
  activatedAt: string
  detachedSignature: {
    algorithm: 'ed25519'
    keyId: string
    url: string
  }
  provenance: {
    sourceRepository: string
    sourceRevision: string
  }
  license: {
    spdxId: string
  }
}

export interface CodexRuntimeInstallState {
  schemaVersion: typeof CODEX_RUNTIME_INSTALL_STATE_SCHEMA_VERSION
  active: CodexRuntimeInstallationRecord | null
  lastKnownGood: CodexRuntimeInstallationRecord | null
}

export interface InstallCodexRuntimeArtifactOptions {
  artifact: RuntimeArtifactCatalogEntry
  trustedPublicKeys: CodexRuntimeTrustedPublicKeys
  rootDir?: string
  signal?: AbortSignal
  onProgress?: (progress: CodexRuntimeInstallProgress) => void
  downloadLimits?: Partial<RuntimeArtifactDownloadLimits>
  signatureDownloadLimits?: Partial<CodexRuntimeSignatureDownloadLimits>
  validationLimits?: Partial<RuntimePackValidationLimits>
}

export interface InstallCodexRuntimeArtifactResult {
  active: CodexRuntimeInstallationRecord
  lastKnownGood: CodexRuntimeInstallationRecord | null
}

export interface RollbackCodexRuntimeArtifactOptions {
  rootDir?: string
  signal?: AbortSignal
  onProgress?: (progress: CodexRuntimeInstallProgress) => void
  validationLimits?: Partial<RuntimePackValidationLimits>
}

export interface RollbackCodexRuntimeArtifactResult {
  active: CodexRuntimeInstallationRecord
  lastKnownGood: CodexRuntimeInstallationRecord
}

const STATE_FILE_NAME = 'install-state.json'
const STAGING_DIRECTORY = '.staging'
const ROLLBACK_DIRECTORY = 'last-known-good'
const rootOperationLocks = new Map<string, Promise<void>>()

export async function installCodexRuntimeArtifact(
  options: InstallCodexRuntimeArtifactOptions,
): Promise<InstallCodexRuntimeArtifactResult> {
  const rootDir = resolveCodexRuntimeRoot(options.rootDir)
  let artifact: RuntimeArtifactCatalogEntry
  try {
    artifact = parseRuntimeArtifactCatalogEntry(options.artifact)
  } catch (error) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', 'Codex runtime artifact is incompatible', {
      cause: error,
    })
  }

  return withRootOperationLock(rootDir, async () => {
    assertRuntimeInstallNotAborted(options.signal)
    const stagingParent = path.join(rootDir, STAGING_DIRECTORY)
    await mkdir(stagingParent, { recursive: true, mode: 0o700 })
    const workRoot = await mkdtemp(path.join(stagingParent, 'install-'))
    const archivePath = path.join(workRoot, 'runtime.zip')
    const payloadRoot = path.join(workRoot, 'payload')

    try {
      emitProgress(options.onProgress, { stage: 'downloading' })
      const downloaded = await downloadRuntimeArtifact({
        artifact,
        destinationPath: archivePath,
        limits: options.downloadLimits,
        signal: options.signal,
        onProgress: (progress) => emitProgress(options.onProgress, {
          stage: 'downloading',
          downloadedBytes: progress.downloadedBytes,
          totalBytes: progress.totalBytes,
          sourceUrl: progress.sourceUrl,
          attempt: progress.attempt,
          attempts: progress.attempts,
        }),
        onVerifying: () => emitProgress(options.onProgress, { stage: 'verifying' }),
      })

      await verifyCodexRuntimeSignature({
        artifact,
        trustedPublicKeys: options.trustedPublicKeys,
        limits: options.signatureDownloadLimits,
        signal: options.signal,
      })

      emitProgress(options.onProgress, { stage: 'extracting' })
      const validated = await extractAndValidateCodexRuntimePack({
        archivePath,
        targetRoot: payloadRoot,
        artifact,
        limits: options.validationLimits,
        signal: options.signal,
        onValidationStart: () => emitProgress(options.onProgress, { stage: 'validating' }),
      })

      assertRuntimeInstallNotAborted(options.signal)
      emitProgress(options.onProgress, { stage: 'activating' })
      const state = await activateValidatedRuntime({
        rootDir,
        payloadRoot,
        artifact,
        validated,
        sourceUrl: downloaded.sourceUrl,
        archiveSha256: downloaded.sha256,
        archiveSizeBytes: downloaded.sizeBytes,
      })
      emitProgress(options.onProgress, { stage: 'complete' })
      return {
        active: state.active!,
        lastKnownGood: state.lastKnownGood,
      }
    } finally {
      await rm(workRoot, { recursive: true, force: true }).catch(() => undefined)
    }
  })
}

export async function rollbackCodexRuntimeArtifact(
  options: RollbackCodexRuntimeArtifactOptions = {},
): Promise<RollbackCodexRuntimeArtifactResult> {
  const rootDir = resolveCodexRuntimeRoot(options.rootDir)
  return withRootOperationLock(rootDir, async () => {
    assertRuntimeInstallNotAborted(options.signal)
    const state = readCodexRuntimeInstallState(rootDir)
    if (!state.active || !state.lastKnownGood) {
      throw new CodexRuntimeArtifactError('ROLLBACK_UNAVAILABLE', 'No last-known-good Codex runtime is available')
    }

    const active = state.active
    const candidate = state.lastKnownGood
    assertRecordDirectoryExists(active, 'active')
    assertRecordDirectoryExists(candidate, 'last-known-good')
    emitProgress(options.onProgress, { stage: 'validating' })
    await assertEntrypointIntegrity(candidate, options.signal)
    await probeCodexRuntimeEntrypoint({
      entrypointPath: candidate.entrypointPath,
      cwd: candidate.installPath,
      runtimeVersion: candidate.runtimeVersion,
      limits: options.validationLimits,
      signal: options.signal,
    })
    await assertEntrypointIntegrity(candidate, options.signal)
    assertRuntimeInstallNotAborted(options.signal)
    emitProgress(options.onProgress, { stage: 'rolling-back' })

    const canonicalCandidatePath = resolveCodexRuntimeVersionPath(
      rootDir,
      candidate.runtimeVersion,
      candidate.platform,
    )
    let nextState: CodexRuntimeInstallState
    if (candidate.installPath === canonicalCandidatePath) {
      nextState = {
        schemaVersion: CODEX_RUNTIME_INSTALL_STATE_SCHEMA_VERSION,
        active: withActivationPath(candidate, canonicalCandidatePath),
        lastKnownGood: active,
      }
      await writeInstallStateAtomic(rootDir, nextState)
    } else {
      nextState = await rollbackBackupIntoCanonicalPath(rootDir, active, candidate)
    }

    await pruneUnreferencedRollbackBackups(rootDir, nextState).catch(() => undefined)
    emitProgress(options.onProgress, { stage: 'complete' })
    return {
      active: nextState.active!,
      lastKnownGood: nextState.lastKnownGood!,
    }
  })
}

export function resolveCodexRuntimeRoot(rootDir?: string): string {
  const resolved = path.resolve(rootDir ?? path.join(homedir(), '.proma', 'runtimes', 'codex'))
  if (resolved === path.parse(resolved).root) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', 'Codex runtime root cannot be a filesystem root')
  }
  return resolved
}

export function resolveCodexRuntimeVersionPath(
  rootDir: string,
  runtimeVersion: string = CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeVersion,
  platform: string = CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.platform,
): string {
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(runtimeVersion)) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', 'Runtime version path component is invalid')
  }
  if (!/^[a-z0-9-]+$/.test(platform)) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', 'Runtime platform path component is invalid')
  }
  return path.join(resolveCodexRuntimeRoot(rootDir), 'versions', runtimeVersion, platform)
}

export function readCodexRuntimeInstallState(rootDir?: string): CodexRuntimeInstallState {
  const resolvedRoot = resolveCodexRuntimeRoot(rootDir)
  const statePath = path.join(resolvedRoot, STATE_FILE_NAME)
  if (!existsSync(statePath)) {
    return {
      schemaVersion: CODEX_RUNTIME_INSTALL_STATE_SCHEMA_VERSION,
      active: null,
      lastKnownGood: null,
    }
  }
  if (!lstatSync(statePath).isFile()) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', 'Codex runtime install state is not a regular file')
  }

  let value: unknown
  try {
    value = JSON.parse(readFileSync(statePath, 'utf-8')) as unknown
  } catch (error) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', 'Codex runtime install state is malformed', {
      cause: error,
    })
  }
  return parseInstallState(value, resolvedRoot)
}

export function resolveActiveCodexRuntime(rootDir?: string): CodexRuntimeInstallationRecord | null {
  return readCodexRuntimeInstallState(rootDir).active
}

export async function resolveVerifiedActiveCodexRuntime(
  rootDir?: string,
  signal?: AbortSignal,
): Promise<CodexRuntimeInstallationRecord> {
  const active = resolveActiveCodexRuntime(rootDir)
  if (!active) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', 'No active Codex runtime is installed')
  }
  assertRecordDirectoryExists(active, 'active')
  await assertEntrypointIntegrity(active, signal, 'STATE_INVALID', 'Active')
  return active
}

export function hasCodexRuntimeRollback(rootDir?: string): boolean {
  return readCodexRuntimeInstallState(rootDir).lastKnownGood != null
}

async function activateValidatedRuntime(options: {
  rootDir: string
  payloadRoot: string
  artifact: RuntimeArtifactCatalogEntry
  validated: ValidatedCodexRuntimePack
  sourceUrl: string
  archiveSha256: string
  archiveSizeBytes: number
}): Promise<CodexRuntimeInstallState> {
  const previousState = readCodexRuntimeInstallState(options.rootDir)
  if (previousState.active) assertRecordDirectoryExists(previousState.active, 'active')

  const targetPath = resolveCodexRuntimeVersionPath(
    options.rootDir,
    options.artifact.runtimeVersion,
    options.artifact.platform,
  )
  const targetExists = existsSync(targetPath)
  if (targetExists && previousState.active?.installPath !== targetPath) {
    throw new CodexRuntimeArtifactError(
      'STATE_INVALID',
      'Refusing to replace an installed runtime that is not the active state record',
    )
  }
  if (!targetExists && previousState.active?.installPath === targetPath) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', 'Active runtime path is missing before activation')
  }

  await mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 })
  const backupPath = path.join(options.rootDir, ROLLBACK_DIRECTORY, `activation-${randomUUID()}`)
  let backupCreated = false
  let targetActivated = false

  const activeRecord = createInstallationRecord({
    artifact: options.artifact,
    validated: options.validated,
    sourceUrl: options.sourceUrl,
    archiveSha256: options.archiveSha256,
    archiveSizeBytes: options.archiveSizeBytes,
    installPath: targetPath,
  })

  try {
    if (targetExists) {
      await mkdir(path.dirname(backupPath), { recursive: true, mode: 0o700 })
      await rename(targetPath, backupPath)
      backupCreated = true
    }
    await rename(options.payloadRoot, targetPath)
    targetActivated = true

    const lastKnownGood = targetExists && previousState.active
      ? withActivationPath(previousState.active, backupPath, false)
      : previousState.active
    const nextState: CodexRuntimeInstallState = {
      schemaVersion: CODEX_RUNTIME_INSTALL_STATE_SCHEMA_VERSION,
      active: activeRecord,
      lastKnownGood,
    }
    await writeInstallStateAtomic(options.rootDir, nextState)
    backupCreated = false
    await pruneUnreferencedRollbackBackups(options.rootDir, nextState).catch(() => undefined)
    return nextState
  } catch (error) {
    let restoreError: unknown
    try {
      if (targetActivated && existsSync(targetPath)) {
        await rm(targetPath, { recursive: true, force: true })
        targetActivated = false
      }
      if (backupCreated && existsSync(backupPath)) {
        await rename(backupPath, targetPath)
        backupCreated = false
      }
    } catch (restoreFailure) {
      restoreError = restoreFailure
    }
    if (restoreError) {
      throw new CodexRuntimeArtifactError('ACTIVATION_FAILED', 'Runtime activation and restoration both failed', {
        cause: new AggregateError([error, restoreError]),
      })
    }
    if (error instanceof CodexRuntimeArtifactError) throw error
    throw new CodexRuntimeArtifactError('ACTIVATION_FAILED', 'Codex runtime activation failed', { cause: error })
  }
}

async function rollbackBackupIntoCanonicalPath(
  rootDir: string,
  active: CodexRuntimeInstallationRecord,
  candidate: CodexRuntimeInstallationRecord,
): Promise<CodexRuntimeInstallState> {
  const canonicalPath = resolveCodexRuntimeVersionPath(rootDir, candidate.runtimeVersion, candidate.platform)
  if (active.installPath !== canonicalPath) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', 'Rollback backup does not correspond to the active runtime path')
  }

  const currentBackupPath = path.join(rootDir, ROLLBACK_DIRECTORY, `rollback-${randomUUID()}`)
  const candidateBackupPath = candidate.installPath
  let currentMoved = false
  let candidateMoved = false
  try {
    await mkdir(path.dirname(currentBackupPath), { recursive: true, mode: 0o700 })
    await rename(canonicalPath, currentBackupPath)
    currentMoved = true
    await rename(candidateBackupPath, canonicalPath)
    candidateMoved = true

    const nextState: CodexRuntimeInstallState = {
      schemaVersion: CODEX_RUNTIME_INSTALL_STATE_SCHEMA_VERSION,
      active: withActivationPath(candidate, canonicalPath),
      lastKnownGood: withActivationPath(active, currentBackupPath, false),
    }
    await writeInstallStateAtomic(rootDir, nextState)
    currentMoved = false
    candidateMoved = false
    return nextState
  } catch (error) {
    let restoreError: unknown
    try {
      if (candidateMoved && existsSync(canonicalPath)) {
        await rename(canonicalPath, candidateBackupPath)
        candidateMoved = false
      }
      if (currentMoved && existsSync(currentBackupPath)) {
        await rename(currentBackupPath, canonicalPath)
        currentMoved = false
      }
    } catch (restoreFailure) {
      restoreError = restoreFailure
    }
    if (restoreError) {
      throw new CodexRuntimeArtifactError('ACTIVATION_FAILED', 'Rollback and restoration both failed', {
        cause: new AggregateError([error, restoreError]),
      })
    }
    if (error instanceof CodexRuntimeArtifactError) throw error
    throw new CodexRuntimeArtifactError('ACTIVATION_FAILED', 'Codex runtime rollback failed', { cause: error })
  }
}

function createInstallationRecord(options: {
  artifact: RuntimeArtifactCatalogEntry
  validated: ValidatedCodexRuntimePack
  sourceUrl: string
  archiveSha256: string
  archiveSizeBytes: number
  installPath: string
}): CodexRuntimeInstallationRecord {
  return {
    runtimeId: 'codex',
    runtimeVersion: '0.139.0',
    protocolVersion: '0.139.0-stable',
    adapterVersion: '1',
    platform: 'darwin-arm64',
    archiveSha256: options.archiveSha256,
    archiveSizeBytes: options.archiveSizeBytes,
    sourceUrl: options.sourceUrl,
    entrypointSha256: options.validated.provenance.entrypointSha256,
    installPath: options.installPath,
    entrypointPath: path.join(options.installPath, options.artifact.entrypoint),
    activatedAt: new Date().toISOString(),
    detachedSignature: { ...options.artifact.detachedSignature },
    provenance: {
      sourceRepository: options.artifact.provenance.sourceRepository,
      sourceRevision: options.artifact.provenance.sourceRevision,
    },
    license: {
      spdxId: options.artifact.license.spdxId,
    },
  }
}

function withActivationPath(
  record: CodexRuntimeInstallationRecord,
  installPath: string,
  refreshActivationTime = true,
): CodexRuntimeInstallationRecord {
  return {
    ...record,
    installPath,
    entrypointPath: path.join(installPath, CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.entrypoint),
    activatedAt: refreshActivationTime ? new Date().toISOString() : record.activatedAt,
  }
}

function parseInstallState(value: unknown, rootDir: string): CodexRuntimeInstallState {
  const state = requireRecord(value, 'install state')
  assertExactKeys(state, ['schemaVersion', 'active', 'lastKnownGood'], 'install state')
  requireLiteral(state.schemaVersion, CODEX_RUNTIME_INSTALL_STATE_SCHEMA_VERSION, 'install state schemaVersion')
  const active = state.active == null ? null : parseInstallationRecord(state.active, rootDir, 'active')
  const lastKnownGood = state.lastKnownGood == null
    ? null
    : parseInstallationRecord(state.lastKnownGood, rootDir, 'lastKnownGood')
  if (!active && lastKnownGood) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', 'Install state cannot have last-known-good without active')
  }
  return {
    schemaVersion: CODEX_RUNTIME_INSTALL_STATE_SCHEMA_VERSION,
    active,
    lastKnownGood,
  }
}

function parseInstallationRecord(
  value: unknown,
  rootDir: string,
  kind: 'active' | 'lastKnownGood',
): CodexRuntimeInstallationRecord {
  const field = `install state ${kind}`
  const record = requireRecord(value, field)
  assertExactKeys(record, [
    'runtimeId',
    'runtimeVersion',
    'protocolVersion',
    'adapterVersion',
    'platform',
    'archiveSha256',
    'archiveSizeBytes',
    'sourceUrl',
    'entrypointSha256',
    'installPath',
    'entrypointPath',
    'activatedAt',
    'detachedSignature',
    'provenance',
    'license',
  ], field)
  requireLiteral(record.runtimeId, 'codex', `${field} runtimeId`)
  requireLiteral(record.runtimeVersion, '0.139.0', `${field} runtimeVersion`)
  requireLiteral(record.protocolVersion, '0.139.0-stable', `${field} protocolVersion`)
  requireLiteral(record.adapterVersion, '1', `${field} adapterVersion`)
  requireLiteral(record.platform, 'darwin-arm64', `${field} platform`)

  const installPath = requireAbsoluteContainedPath(record.installPath, rootDir, `${field} installPath`)
  const canonicalPath = resolveCodexRuntimeVersionPath(rootDir, '0.139.0', 'darwin-arm64')
  const rollbackRoot = path.join(rootDir, ROLLBACK_DIRECTORY)
  if (kind === 'active' && installPath !== canonicalPath) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', 'Active runtime path is not canonical')
  }
  if (kind === 'lastKnownGood' && installPath !== canonicalPath && !isPathInside(installPath, rollbackRoot)) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', 'Last-known-good runtime path is outside managed storage')
  }
  const entrypointPath = requireAbsoluteContainedPath(record.entrypointPath, installPath, `${field} entrypointPath`)
  if (entrypointPath !== path.join(installPath, CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.entrypoint)) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', 'Runtime state entrypoint path is invalid')
  }

  const signature = requireRecord(record.detachedSignature, `${field} detachedSignature`)
  assertExactKeys(signature, ['algorithm', 'keyId', 'url'], `${field} detachedSignature`)
  requireLiteral(signature.algorithm, 'ed25519', `${field} signature algorithm`)
  const provenance = requireRecord(record.provenance, `${field} provenance`)
  assertExactKeys(provenance, ['sourceRepository', 'sourceRevision'], `${field} provenance`)
  const license = requireRecord(record.license, `${field} license`)
  assertExactKeys(license, ['spdxId'], `${field} license`)

  return {
    runtimeId: 'codex',
    runtimeVersion: '0.139.0',
    protocolVersion: '0.139.0-stable',
    adapterVersion: '1',
    platform: 'darwin-arm64',
    archiveSha256: requireSha256(record.archiveSha256, `${field} archiveSha256`),
    archiveSizeBytes: requireArchiveSize(record.archiveSizeBytes, `${field} archiveSizeBytes`),
    sourceUrl: requireManagedUrl(record.sourceUrl, `${field} sourceUrl`),
    entrypointSha256: requireSha256(record.entrypointSha256, `${field} entrypointSha256`),
    installPath,
    entrypointPath,
    activatedAt: requireIsoTimestamp(record.activatedAt, `${field} activatedAt`),
    detachedSignature: {
      algorithm: 'ed25519',
      keyId: requireNonEmptyString(signature.keyId, `${field} signature keyId`),
      url: requireManagedUrl(signature.url, `${field} signature url`),
    },
    provenance: {
      sourceRepository: requireHttpUrl(provenance.sourceRepository, `${field} sourceRepository`),
      sourceRevision: requireNonEmptyString(provenance.sourceRevision, `${field} sourceRevision`),
    },
    license: {
      spdxId: requireNonEmptyString(license.spdxId, `${field} spdxId`),
    },
  }
}

async function writeInstallStateAtomic(rootDir: string, state: CodexRuntimeInstallState): Promise<void> {
  await mkdir(rootDir, { recursive: true, mode: 0o700 })
  const statePath = path.join(rootDir, STATE_FILE_NAME)
  const temporaryPath = `${statePath}.tmp-${process.pid}-${randomUUID()}`
  try {
    await writeFile(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    await rename(temporaryPath, statePath)
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined)
  }
}

async function pruneUnreferencedRollbackBackups(
  rootDir: string,
  state: CodexRuntimeInstallState,
): Promise<void> {
  const rollbackRoot = path.join(rootDir, ROLLBACK_DIRECTORY)
  if (!existsSync(rollbackRoot)) return
  const retained = new Set(
    [state.active?.installPath, state.lastKnownGood?.installPath]
      .filter((value): value is string => Boolean(value))
      .filter((value) => isPathInside(value, rollbackRoot)),
  )
  for (const entry of await readdir(rollbackRoot, { withFileTypes: true })) {
    const entryPath = path.join(rollbackRoot, entry.name)
    if (!entry.isDirectory() || retained.has(entryPath)) continue
    await rm(entryPath, { recursive: true, force: true })
  }
}

async function assertEntrypointIntegrity(
  record: CodexRuntimeInstallationRecord,
  signal?: AbortSignal,
  errorCode: 'ROLLBACK_UNAVAILABLE' | 'STATE_INVALID' = 'ROLLBACK_UNAVAILABLE',
  label = 'Last-known-good',
): Promise<void> {
  assertRuntimeInstallNotAborted(signal)
  if (!existsSync(record.entrypointPath) || !lstatSync(record.entrypointPath).isFile()) {
    throw new CodexRuntimeArtifactError(errorCode, `${label} Codex entrypoint is missing`)
  }
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(record.entrypointPath)) {
    assertRuntimeInstallNotAborted(signal)
    hash.update(chunk as Buffer)
  }
  if (hash.digest('hex') !== record.entrypointSha256) {
    throw new CodexRuntimeArtifactError(errorCode, `${label} Codex entrypoint was modified`)
  }
}

function assertRecordDirectoryExists(record: CodexRuntimeInstallationRecord, kind: string): void {
  if (!existsSync(record.installPath) || !lstatSync(record.installPath).isDirectory()) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', `${kind} runtime directory is missing`)
  }
}

function emitProgress(
  onProgress: ((progress: CodexRuntimeInstallProgress) => void) | undefined,
  progress: Omit<CodexRuntimeInstallProgress, 'runtimeId'>,
): void {
  onProgress?.({ runtimeId: 'codex', ...progress })
}

async function withRootOperationLock<T>(rootDir: string, operation: () => Promise<T>): Promise<T> {
  const previous = rootOperationLocks.get(rootDir) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const queued = previous.catch(() => undefined).then(() => gate)
  rootOperationLocks.set(rootDir, queued)
  await previous.catch(() => undefined)
  try {
    return await operation()
  } finally {
    release()
    if (rootOperationLocks.get(rootDir) === queued) rootOperationLocks.delete(rootDir)
  }
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', `${field} must be an object`)
  }
  return value as Record<string, unknown>
}

function assertExactKeys(value: Record<string, unknown>, keys: readonly string[], field: string): void {
  const allowed = new Set(keys)
  const unknown = Object.keys(value).filter((key) => !allowed.has(key))
  if (unknown.length > 0) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', `${field} contains unknown fields: ${unknown.sort().join(', ')}`)
  }
}

function requireLiteral<T extends string>(value: unknown, expected: T, field: string): void {
  if (value !== expected) throw new CodexRuntimeArtifactError('STATE_INVALID', `${field} must be ${expected}`)
}

function requireSha256(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', `${field} must be a lowercase SHA-256 digest`)
  }
  return value
}

function requireArchiveSize(value: unknown, field: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    value > MAX_CODEX_RUNTIME_ARCHIVE_BYTES
  ) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', `${field} is invalid`)
  }
  return value
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value !== value.trim() ||
    value.length > 2_000 ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', `${field} must be a non-empty string`)
  }
  return value
}

function requireIsoTimestamp(value: unknown, field: string): string {
  const timestamp = requireNonEmptyString(value, field)
  const date = new Date(timestamp)
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== timestamp) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', `${field} must be an ISO timestamp`)
  }
  return timestamp
}

function requireManagedUrl(value: unknown, field: string): string {
  return requireUrlWithProtocols(value, field, new Set(['file:', 'http:', 'https:']))
}

function requireHttpUrl(value: unknown, field: string): string {
  return requireUrlWithProtocols(value, field, new Set(['http:', 'https:']))
}

function requireUrlWithProtocols(value: unknown, field: string, protocols: Set<string>): string {
  const candidate = requireNonEmptyString(value, field)
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch (error) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', `${field} is invalid`, { cause: error })
  }
  if (!protocols.has(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', `${field} uses an unsupported URL`)
  }
  return parsed.toString()
}

function requireAbsoluteContainedPath(value: unknown, root: string, field: string): string {
  const candidate = requireNonEmptyString(value, field)
  if (!path.isAbsolute(candidate) || path.resolve(candidate) !== candidate || !isPathInside(candidate, root)) {
    throw new CodexRuntimeArtifactError('STATE_INVALID', `${field} is outside managed storage`)
  }
  return candidate
}

function isPathInside(candidate: string, root: string): boolean {
  const relative = path.relative(path.resolve(root), path.resolve(candidate))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}
