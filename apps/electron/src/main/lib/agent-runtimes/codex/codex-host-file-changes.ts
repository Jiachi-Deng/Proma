import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'
import type { AgentHostFileChange } from '@proma/shared'
import type { FileUpdateChange } from './protocol/0.139.0/v2'

const MAX_PATH_LENGTH = 4_096
const MAX_FILE_CHANGES = 128
const MAX_UNIFIED_DIFF_LENGTH = 1_048_576
const MAX_TOTAL_UNIFIED_DIFF_LENGTH = 4_194_304

type UnknownRecord = Record<string, unknown>

export type CodexHostFileChangesErrorCode =
  | 'invalid_changes'
  | 'invalid_workspace_root'
  | 'invalid_path'
  | 'symlink_path'
  | 'duplicate_path'
  | 'limit_exceeded'

export class CodexHostFileChangesError extends Error {
  readonly code: CodexHostFileChangesErrorCode

  constructor(code: CodexHostFileChangesErrorCode, message: string) {
    super(message)
    this.name = 'CodexHostFileChangesError'
    this.code = code
  }
}

interface InspectedCandidatePath {
  readonly path: string
  readonly exists: boolean
}

function fail(code: CodexHostFileChangesErrorCode, message: string): never {
  throw new CodexHostFileChangesError(code, message)
}

function isPlainRecord(value: unknown): value is UnknownRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasExactKeys(value: UnknownRecord, keys: readonly string[]): boolean {
  const ownKeys = Reflect.ownKeys(value)
  return ownKeys.length === keys.length
    && ownKeys.every(key => typeof key === 'string' && keys.includes(key))
    && keys.every(key => Object.prototype.hasOwnProperty.call(value, key))
}

function isDenseArray(value: unknown): value is readonly unknown[] {
  if (!Array.isArray(value)) return false
  const ownKeys = Reflect.ownKeys(value)
  if (ownKeys.length !== value.length + 1 || !ownKeys.includes('length')) return false

  for (let index = 0; index < value.length; index += 1) {
    if (!Object.prototype.hasOwnProperty.call(value, index)) return false
  }

  return ownKeys.every(key => (
    key === 'length'
    || (typeof key === 'string'
      && /^\d+$/.test(key)
      && Number(key) < value.length
      && String(Number(key)) === key)
  ))
}

function isBoundedPathText(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_PATH_LENGTH
    && value === value.trim()
    && !/[\x00-\x1f\x7f]/u.test(value)
}

function isBoundedDiff(value: unknown): value is string {
  return typeof value === 'string'
    && value.length <= MAX_UNIFIED_DIFF_LENGTH
    && !value.includes('\0')
}

function pathKey(value: string): string {
  return process.platform === 'win32' ? value.toLowerCase() : value
}

function isMissingPathError(error: unknown): boolean {
  return error instanceof Error
    && 'code' in error
    && (error.code === 'ENOENT' || error.code === 'ENOTDIR')
}

function canonicalWorkspaceRoot(workspaceRoot: string): string {
  if (!isBoundedPathText(workspaceRoot)
    || !path.isAbsolute(workspaceRoot)
    || path.normalize(workspaceRoot) !== workspaceRoot) {
    fail('invalid_workspace_root', 'Workspace root must be an absolute normalized path')
  }

  let metadata
  let canonical: string
  try {
    metadata = lstatSync(workspaceRoot)
    canonical = realpathSync.native(workspaceRoot)
  } catch {
    fail('invalid_workspace_root', 'Workspace root must be an existing directory')
  }

  if (!metadata.isDirectory() || metadata.isSymbolicLink() || canonical !== workspaceRoot) {
    fail('invalid_workspace_root', 'Workspace root must be a canonical real directory')
  }
  return workspaceRoot
}

function hasParentTraversal(candidate: string): boolean {
  return candidate.split(/[\\/]/u).some(segment => segment === '..')
}

function normalizeCandidatePath(candidate: unknown, workspaceRoot: string): string {
  if (!isBoundedPathText(candidate) || hasParentTraversal(candidate)) {
    fail('invalid_path', 'Provider path is invalid')
  }

  // On POSIX a backslash is a filename character, while the shared wire contract
  // treats it as a separator. Reject the ambiguous representation fail-closed.
  if (path.sep === '/' && candidate.includes('\\')) {
    fail('invalid_path', 'Provider path uses an ambiguous separator')
  }

  const normalized = path.normalize(
    path.isAbsolute(candidate) ? candidate : path.resolve(workspaceRoot, candidate),
  )
  if (!path.isAbsolute(normalized)
    || normalized.length > MAX_PATH_LENGTH
    || /[\x00-\x1f\x7f]/u.test(normalized)) {
    fail('invalid_path', 'Normalized provider path is invalid')
  }

  const relative = path.relative(workspaceRoot, normalized)
  if (relative.length === 0
    || relative === '..'
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)) {
    fail('invalid_path', 'Provider path must be a strict workspace descendant')
  }
  return normalized
}

function inspectCandidatePath(candidate: unknown, workspaceRoot: string): InspectedCandidatePath {
  const normalized = normalizeCandidatePath(candidate, workspaceRoot)
  const relativeSegments = path.relative(workspaceRoot, normalized).split(path.sep)
  let current = workspaceRoot

  for (let index = 0; index < relativeSegments.length; index += 1) {
    current = path.join(current, relativeSegments[index]!)
    let metadata
    try {
      metadata = lstatSync(current)
    } catch (error) {
      if (!isMissingPathError(error)) {
        fail('invalid_path', 'Provider path metadata could not be verified')
      }

      if (error instanceof Error && 'code' in error && error.code === 'ENOTDIR') {
        fail('invalid_path', 'Provider path traverses a non-directory ancestor')
      }
      return { path: normalized, exists: false }
    }

    if (metadata.isSymbolicLink()) {
      fail('symlink_path', 'Provider path contains a symbolic link')
    }
    if (index < relativeSegments.length - 1 && !metadata.isDirectory()) {
      fail('invalid_path', 'Provider path traverses a non-directory ancestor')
    }
  }

  return { path: normalized, exists: true }
}

function requireExisting(candidate: InspectedCandidatePath): void {
  if (!candidate.exists) fail('invalid_path', 'Provider source path does not exist')
}

function requireMissing(candidate: InspectedCandidatePath): void {
  if (candidate.exists) fail('invalid_path', 'Provider destination path already exists')
}

function reservePath(candidate: string, reservedPaths: Set<string>): void {
  const key = pathKey(candidate)
  if (reservedPaths.has(key)) {
    fail('duplicate_path', 'Provider changes contain duplicate source or destination paths')
  }
  reservedPaths.add(key)
}

function projectChange(
  value: unknown,
  workspaceRoot: string,
  reservedPaths: Set<string>,
): AgentHostFileChange {
  if (!isPlainRecord(value)
    || !hasExactKeys(value, ['path', 'kind', 'diff'])
    || !isBoundedDiff(value.diff)
    || !isPlainRecord(value.kind)) {
    fail('invalid_changes', 'Provider file change is malformed')
  }

  const kind = value.kind

  if (hasExactKeys(kind, ['type']) && kind.type === 'add') {
    const source = inspectCandidatePath(value.path, workspaceRoot)
    requireMissing(source)
    reservePath(source.path, reservedPaths)
    return Object.freeze({
      kind: 'create',
      path: source.path,
      unifiedDiff: value.diff,
    })
  }

  if (hasExactKeys(kind, ['type']) && kind.type === 'delete') {
    const source = inspectCandidatePath(value.path, workspaceRoot)
    requireExisting(source)
    reservePath(source.path, reservedPaths)
    return Object.freeze({
      kind: 'delete',
      path: source.path,
      unifiedDiff: value.diff,
    })
  }

  if (hasExactKeys(kind, ['type', 'move_path']) && kind.type === 'update') {
    if (kind.move_path !== null && typeof kind.move_path !== 'string') {
      fail('invalid_changes', 'Provider file change move path is malformed')
    }

    const source = inspectCandidatePath(value.path, workspaceRoot)
    requireExisting(source)

    if (kind.move_path === null) {
      reservePath(source.path, reservedPaths)
      return Object.freeze({
        kind: 'update',
        path: source.path,
        unifiedDiff: value.diff,
      })
    }

    const destination = inspectCandidatePath(kind.move_path, workspaceRoot)
    if (pathKey(source.path) === pathKey(destination.path)) {
      fail('duplicate_path', 'Rename source and destination must differ')
    }
    requireMissing(destination)
    reservePath(source.path, reservedPaths)
    reservePath(destination.path, reservedPaths)
    return Object.freeze({
      kind: 'rename',
      path: source.path,
      destinationPath: destination.path,
      unifiedDiff: value.diff,
    })
  }

  fail('invalid_changes', 'Provider file change kind is unsupported')
}

/**
 * Converts untrusted Codex 0.139.0 v2 file updates into renderer-safe Host changes.
 * It reads path metadata only and never reads or mutates file contents.
 */
export function normalizeCodexHostFileChanges(
  changes: readonly FileUpdateChange[],
  workspaceRoot: string,
): readonly AgentHostFileChange[] {
  const canonicalRoot = canonicalWorkspaceRoot(workspaceRoot)
  if (!isDenseArray(changes) || changes.length === 0) {
    fail('invalid_changes', 'Provider file changes must be a non-empty dense array')
  }
  if (changes.length > MAX_FILE_CHANGES) {
    fail('limit_exceeded', 'Provider file change count exceeds the limit')
  }

  let totalDiffLength = 0
  for (const change of changes as readonly unknown[]) {
    if (!isPlainRecord(change) || typeof change.diff !== 'string') {
      fail('invalid_changes', 'Provider file change is malformed')
    }
    if (change.diff.length > MAX_UNIFIED_DIFF_LENGTH) {
      fail('limit_exceeded', 'Provider unified diff exceeds the per-change limit')
    }
    totalDiffLength += change.diff.length
    if (totalDiffLength > MAX_TOTAL_UNIFIED_DIFF_LENGTH) {
      fail('limit_exceeded', 'Provider unified diff total exceeds the limit')
    }
  }

  const reservedPaths = new Set<string>()
  return Object.freeze(changes.map(change => (
    projectChange(change, canonicalRoot, reservedPaths)
  )))
}
