import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import AdmZip from 'adm-zip'
import {
  CODEX_RUNTIME_ARTIFACT_COMPATIBILITY,
  type RuntimeArtifactCatalogEntry,
} from './catalog'
import {
  assertRuntimeInstallNotAborted,
  CodexRuntimeArtifactError,
  runtimeInstallCancelled,
} from './errors'

export const CODEX_RUNTIME_PACK_SCHEMA_VERSION = 'simulator-codex-runtime-pack-v1' as const
export const CODEX_RUNTIME_PROVENANCE_SCHEMA_VERSION = 'simulator-runtime-provenance-v1' as const

export interface CodexRuntimePackManifest {
  schemaVersion: typeof CODEX_RUNTIME_PACK_SCHEMA_VERSION
  runtime: {
    kind: 'codex-app-server'
    version: '0.139.0'
    protocolVersion: '0.139.0-stable'
    adapterVersion: '1'
    platform: 'darwin'
    arch: 'arm64'
    target: 'aarch64-apple-darwin'
  }
  entrypoint: string
  packageLayout: {
    layoutVersion: 1
    version: '0.139.0'
    target: 'aarch64-apple-darwin'
    variant: 'codex'
    entrypoint: string
    resourcesDir: string
    pathDir: string
  }
  license: {
    spdx: string
    path: 'LICENSE'
    sha256: string
  }
  payloadFiles: CodexRuntimePackPayloadFile[]
}

export interface CodexRuntimePackPayloadFile {
  path: string
  sizeBytes: number
  mode: string
  sha256: string
}

export interface CodexRuntimePackProvenance {
  schemaVersion: typeof CODEX_RUNTIME_PROVENANCE_SCHEMA_VERSION
  upstream: {
    owner: 'openai'
    project: 'codex'
    package: '@openai/codex'
    version: '0.139.0'
    sourceUrl: string
    sourceArtifactSha256: string
  }
  packager: {
    name: 'Proma Codex runtime packager'
    formatVersion: 1
  }
  entrypointSha256: string
}

export interface RuntimePackValidationLimits {
  maxExtractedBytes: number
  maxEntries: number
  versionProbeTimeoutMs: number
  maxVersionOutputBytes: number
}

export interface ValidatedCodexRuntimePack {
  entrypointPath: string
  manifest: CodexRuntimePackManifest
  provenance: CodexRuntimePackProvenance
}

export const DEFAULT_RUNTIME_PACK_VALIDATION_LIMITS: Readonly<RuntimePackValidationLimits> = Object.freeze({
  maxExtractedBytes: 1024 * 1024 * 1024,
  maxEntries: 10_000,
  versionProbeTimeoutMs: 15_000,
  maxVersionOutputBytes: 1024 * 1024,
})

interface ExtractedFile {
  sizeBytes: number
  sha256: string
}

export async function extractAndValidateCodexRuntimePack(options: {
  archivePath: string
  targetRoot: string
  artifact: RuntimeArtifactCatalogEntry
  signal?: AbortSignal
  limits?: Partial<RuntimePackValidationLimits>
  onValidationStart?: () => void
}): Promise<ValidatedCodexRuntimePack> {
  const limits = resolveValidationLimits(options.limits)
  assertRuntimeInstallNotAborted(options.signal)
  const extractedFiles = extractZipSafely(
    options.archivePath,
    options.targetRoot,
    limits,
    options.signal,
  )
  options.onValidationStart?.()
  const validated = validatePackMetadata(options.targetRoot, options.artifact, extractedFiles, limits)
  await probeCodexRuntimeEntrypoint({
    entrypointPath: validated.entrypointPath,
    cwd: options.targetRoot,
    runtimeVersion: options.artifact.runtimeVersion,
    limits,
    signal: options.signal,
  })
  validatePayloadTree(options.targetRoot, validated.manifest, extractedFiles, true)
  return validated
}

function extractZipSafely(
  archivePath: string,
  targetRoot: string,
  limits: RuntimePackValidationLimits,
  signal?: AbortSignal,
): Map<string, ExtractedFile> {
  let zip: AdmZip
  try {
    zip = new AdmZip(archivePath)
  } catch (error) {
    throw new CodexRuntimeArtifactError('UNSAFE_ARCHIVE', 'Codex runtime archive is not a readable zip', {
      cause: error,
    })
  }

  const entries = zip.getEntries()
  if (entries.length === 0 || entries.length > limits.maxEntries) {
    throw new CodexRuntimeArtifactError('UNSAFE_ARCHIVE', 'Codex runtime archive entry count is invalid')
  }

  const planned = new Map<string, { entry: AdmZip.IZipEntry; directory: boolean }>()
  const filePaths = new Set<string>()
  let declaredBytes = 0
  for (const entry of entries) {
    assertRuntimeInstallNotAborted(signal)
    const normalized = normalizeArchivePath(entry.entryName, entry.isDirectory)
    if (planned.has(normalized)) {
      throw new CodexRuntimeArtifactError('UNSAFE_ARCHIVE', `Duplicate archive path: ${normalized}`)
    }
    assertSupportedZipEntryType(entry)
    const segments = normalized.split('/')
    for (let index = 1; index < segments.length; index += 1) {
      if (filePaths.has(segments.slice(0, index).join('/'))) {
        throw new CodexRuntimeArtifactError('UNSAFE_ARCHIVE', `Archive path descends through a file: ${normalized}`)
      }
    }
    if (!entry.isDirectory) {
      filePaths.add(normalized)
      if (!Number.isSafeInteger(entry.header.size) || entry.header.size < 0) {
        throw new CodexRuntimeArtifactError('UNSAFE_ARCHIVE', `Archive entry size is invalid: ${normalized}`)
      }
      declaredBytes += entry.header.size
      if (!Number.isSafeInteger(declaredBytes) || declaredBytes > limits.maxExtractedBytes) {
        throw new CodexRuntimeArtifactError('SIZE_LIMIT', 'Codex runtime archive expands beyond the size limit')
      }
    }
    planned.set(normalized, { entry, directory: entry.isDirectory })
  }

  mkdirSync(targetRoot, { recursive: true, mode: 0o700 })
  if (readdirSync(targetRoot).length > 0) {
    throw new CodexRuntimeArtifactError('UNSAFE_ARCHIVE', 'Runtime extraction target must be empty')
  }

  const extractedFiles = new Map<string, ExtractedFile>()
  let actualBytes = 0
  for (const [relativePath, item] of planned) {
    assertRuntimeInstallNotAborted(signal)
    const destination = resolveInsideRoot(targetRoot, relativePath, 'archive path')
    if (item.directory) {
      mkdirSync(destination, { recursive: true, mode: 0o700 })
      continue
    }

    let data: Buffer
    try {
      data = item.entry.getData()
    } catch (error) {
      throw new CodexRuntimeArtifactError('UNSAFE_ARCHIVE', `Cannot extract archive entry: ${relativePath}`, {
        cause: error,
      })
    }
    actualBytes += data.byteLength
    if (data.byteLength !== item.entry.header.size || actualBytes > limits.maxExtractedBytes) {
      throw new CodexRuntimeArtifactError('SIZE_LIMIT', 'Codex runtime archive expanded size is invalid')
    }
    mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 })
    try {
      writeFileSync(destination, data, { flag: 'wx', mode: 0o600 })
    } catch (error) {
      throw new CodexRuntimeArtifactError('UNSAFE_ARCHIVE', `Cannot write archive entry: ${relativePath}`, {
        cause: error,
      })
    }
    extractedFiles.set(relativePath, {
      sizeBytes: data.byteLength,
      sha256: createHash('sha256').update(data).digest('hex'),
    })
  }
  return extractedFiles
}

function validatePackMetadata(
  root: string,
  artifact: RuntimeArtifactCatalogEntry,
  extractedFiles: Map<string, ExtractedFile>,
  limits: RuntimePackValidationLimits,
): ValidatedCodexRuntimePack {
  const manifest = parseRuntimeManifest(readJsonFile(
    root,
    CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeManifestPath,
  ), limits)
  const provenance = parseRuntimeProvenance(readJsonFile(
    root,
    CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.provenancePath,
  ))

  assertManifestCompatibility(manifest, artifact)
  if (manifest.license.spdx !== artifact.license.spdxId) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', 'Runtime pack license does not match the catalog')
  }
  if (manifest.license.path !== artifact.license.path) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', 'Runtime pack license path does not match the catalog')
  }

  validatePayloadTree(root, manifest, extractedFiles, false)
  const entrypointFile = extractedFiles.get(manifest.entrypoint)
  if (!entrypointFile || provenance.entrypointSha256 !== entrypointFile.sha256) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', 'Runtime provenance entrypoint digest is invalid')
  }
  const licenseFile = extractedFiles.get(manifest.license.path)
  if (!licenseFile || manifest.license.sha256 !== licenseFile.sha256) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', 'Runtime manifest license digest is invalid')
  }

  const entrypointPayload = manifest.payloadFiles.find((file) => file.path === manifest.entrypoint)
  if (!entrypointPayload || (parseMode(entrypointPayload.mode, 'entrypoint mode') & 0o111) === 0) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', 'Runtime entrypoint is not marked executable')
  }
  for (const payload of manifest.payloadFiles) {
    chmodSync(resolveInsideRoot(root, payload.path, 'payload path'), parseMode(payload.mode, 'payload mode'))
  }

  for (const directory of [manifest.packageLayout.resourcesDir, manifest.packageLayout.pathDir]) {
    const directoryPath = directory === '.' ? root : resolveInsideRoot(root, directory, 'package layout directory')
    if (!existsSync(directoryPath) || !lstatSync(directoryPath).isDirectory()) {
      throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `Runtime package layout directory is missing: ${directory}`)
    }
  }

  return {
    entrypointPath: resolveInsideRoot(root, manifest.entrypoint, 'entrypoint'),
    manifest,
    provenance,
  }
}

function validatePayloadTree(
  root: string,
  manifest: CodexRuntimePackManifest,
  extractedFiles: Map<string, ExtractedFile>,
  refreshFromDisk: boolean,
): void {
  const actualFiles = refreshFromDisk ? collectFilesFromDisk(root) : extractedFiles
  const expectedPaths = new Set(manifest.payloadFiles.map((file) => file.path))
  expectedPaths.add(CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeManifestPath)
  expectedPaths.add(CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.provenancePath)

  if (actualFiles.size !== expectedPaths.size) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', 'Runtime pack file set does not match its manifest')
  }
  for (const expectedPath of expectedPaths) {
    if (!actualFiles.has(expectedPath)) {
      throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `Runtime pack file is missing: ${expectedPath}`)
    }
  }
  if (refreshFromDisk) {
    for (const metadataPath of [
      CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeManifestPath,
      CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.provenancePath,
    ]) {
      const baseline = extractedFiles.get(metadataPath)
      const actual = actualFiles.get(metadataPath)
      if (!baseline || !actual || baseline.sizeBytes !== actual.sizeBytes || baseline.sha256 !== actual.sha256) {
        throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `Runtime metadata changed during validation: ${metadataPath}`)
      }
    }
  }
  for (const payload of manifest.payloadFiles) {
    const actual = actualFiles.get(payload.path)
    if (!actual || actual.sizeBytes !== payload.sizeBytes || actual.sha256 !== payload.sha256) {
      throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `Runtime payload integrity mismatch: ${payload.path}`)
    }
    if (refreshFromDisk) {
      const actualMode = lstatSync(resolveInsideRoot(root, payload.path, 'payload path')).mode & 0o777
      if (actualMode !== parseMode(payload.mode, 'payload mode')) {
        throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `Runtime payload mode mismatch: ${payload.path}`)
      }
    }
  }
}

function parseRuntimeManifest(value: unknown, limits: RuntimePackValidationLimits): CodexRuntimePackManifest {
  const manifest = requireRecord(value, 'runtime manifest')
  assertExactKeys(manifest, ['schemaVersion', 'runtime', 'entrypoint', 'packageLayout', 'license', 'payloadFiles'], 'runtime manifest')
  requireLiteral(manifest.schemaVersion, CODEX_RUNTIME_PACK_SCHEMA_VERSION, 'runtime manifest schemaVersion')

  const runtime = requireRecord(manifest.runtime, 'runtime manifest runtime')
  assertExactKeys(runtime, ['kind', 'version', 'protocolVersion', 'adapterVersion', 'platform', 'arch', 'target'], 'runtime manifest runtime')
  requireLiteral(runtime.kind, 'codex-app-server', 'runtime kind')
  requireLiteral(runtime.version, '0.139.0', 'runtime version')
  requireLiteral(runtime.protocolVersion, '0.139.0-stable', 'runtime protocolVersion')
  requireLiteral(runtime.adapterVersion, '1', 'runtime adapterVersion')
  requireLiteral(runtime.platform, 'darwin', 'runtime platform')
  requireLiteral(runtime.arch, 'arm64', 'runtime arch')
  requireLiteral(runtime.target, 'aarch64-apple-darwin', 'runtime target')

  const packageLayout = requireRecord(manifest.packageLayout, 'runtime manifest packageLayout')
  assertExactKeys(packageLayout, ['layoutVersion', 'version', 'target', 'variant', 'entrypoint', 'resourcesDir', 'pathDir'], 'runtime manifest packageLayout')
  requireLiteral(packageLayout.layoutVersion, 1, 'package layoutVersion')
  requireLiteral(packageLayout.version, '0.139.0', 'package version')
  requireLiteral(packageLayout.target, 'aarch64-apple-darwin', 'package target')
  requireLiteral(packageLayout.variant, 'codex', 'package variant')

  const entrypoint = requireSafeRelativePath(manifest.entrypoint, 'runtime entrypoint')
  const packageEntrypoint = requireSafeRelativePath(packageLayout.entrypoint, 'package entrypoint')
  if (packageEntrypoint !== entrypoint) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', 'Runtime and package entrypoints differ')
  }

  const license = requireRecord(manifest.license, 'runtime manifest license')
  assertExactKeys(license, ['spdx', 'path', 'sha256'], 'runtime manifest license')
  requireLiteral(license.path, 'LICENSE', 'runtime license path')

  if (!Array.isArray(manifest.payloadFiles) || manifest.payloadFiles.length === 0 || manifest.payloadFiles.length > limits.maxEntries) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', 'Runtime payloadFiles count is invalid')
  }
  const payloadFiles = manifest.payloadFiles.map((item, index) => parsePayloadFile(item, index))
  if (new Set(payloadFiles.map((file) => file.path)).size !== payloadFiles.length) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', 'Runtime payloadFiles contains duplicate paths')
  }

  return {
    schemaVersion: CODEX_RUNTIME_PACK_SCHEMA_VERSION,
    runtime: {
      kind: 'codex-app-server',
      version: '0.139.0',
      protocolVersion: '0.139.0-stable',
      adapterVersion: '1',
      platform: 'darwin',
      arch: 'arm64',
      target: 'aarch64-apple-darwin',
    },
    entrypoint,
    packageLayout: {
      layoutVersion: 1,
      version: '0.139.0',
      target: 'aarch64-apple-darwin',
      variant: 'codex',
      entrypoint: packageEntrypoint,
      resourcesDir: requireSafeRelativeDirectory(packageLayout.resourcesDir, 'package resourcesDir'),
      pathDir: requireSafeRelativeDirectory(packageLayout.pathDir, 'package pathDir'),
    },
    license: {
      spdx: requireNonEmptyString(license.spdx, 'runtime license spdx', 100),
      path: 'LICENSE',
      sha256: requireSha256(license.sha256, 'runtime license sha256'),
    },
    payloadFiles,
  }
}

function parsePayloadFile(value: unknown, index: number): CodexRuntimePackPayloadFile {
  const field = `runtime payloadFiles[${index}]`
  const file = requireRecord(value, field)
  assertExactKeys(file, ['path', 'sizeBytes', 'mode', 'sha256'], field)
  const sizeBytes = file.sizeBytes
  if (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `${field} sizeBytes is invalid`)
  }
  const mode = requireNonEmptyString(file.mode, `${field} mode`, 4)
  parseMode(mode, `${field} mode`)
  return {
    path: requireSafeRelativePath(file.path, `${field} path`),
    sizeBytes,
    mode,
    sha256: requireSha256(file.sha256, `${field} sha256`),
  }
}

function parseRuntimeProvenance(value: unknown): CodexRuntimePackProvenance {
  const provenance = requireRecord(value, 'runtime provenance')
  assertExactKeys(provenance, ['schemaVersion', 'upstream', 'packager', 'entrypointSha256'], 'runtime provenance')
  requireLiteral(provenance.schemaVersion, CODEX_RUNTIME_PROVENANCE_SCHEMA_VERSION, 'runtime provenance schemaVersion')

  const upstream = requireRecord(provenance.upstream, 'runtime provenance upstream')
  assertExactKeys(upstream, ['owner', 'project', 'package', 'version', 'sourceUrl', 'sourceArtifactSha256'], 'runtime provenance upstream')
  requireLiteral(upstream.owner, 'openai', 'runtime provenance owner')
  requireLiteral(upstream.project, 'codex', 'runtime provenance project')
  requireLiteral(upstream.package, '@openai/codex', 'runtime provenance package')
  requireLiteral(upstream.version, '0.139.0', 'runtime provenance version')

  const packager = requireRecord(provenance.packager, 'runtime provenance packager')
  assertExactKeys(packager, ['name', 'formatVersion'], 'runtime provenance packager')
  requireLiteral(packager.name, 'Proma Codex runtime packager', 'runtime provenance packager name')
  requireLiteral(packager.formatVersion, 1, 'runtime provenance formatVersion')

  return {
    schemaVersion: CODEX_RUNTIME_PROVENANCE_SCHEMA_VERSION,
    upstream: {
      owner: 'openai',
      project: 'codex',
      package: '@openai/codex',
      version: '0.139.0',
      sourceUrl: requireHttpsUrl(upstream.sourceUrl, 'runtime provenance sourceUrl'),
      sourceArtifactSha256: requireSha256(upstream.sourceArtifactSha256, 'runtime provenance sourceArtifactSha256'),
    },
    packager: {
      name: 'Proma Codex runtime packager',
      formatVersion: 1,
    },
    entrypointSha256: requireSha256(provenance.entrypointSha256, 'runtime provenance entrypointSha256'),
  }
}

function assertManifestCompatibility(
  manifest: CodexRuntimePackManifest,
  artifact: RuntimeArtifactCatalogEntry,
): void {
  const compatible =
    artifact.runtimeId === 'codex' &&
    manifest.runtime.version === artifact.runtimeVersion &&
    manifest.runtime.protocolVersion === artifact.protocolVersion &&
    manifest.runtime.adapterVersion === artifact.adapterVersion &&
    `${manifest.runtime.platform}-${manifest.runtime.arch}` === artifact.platform &&
    manifest.entrypoint === artifact.entrypoint
  if (!compatible) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', 'Runtime pack tuple does not match the catalog artifact')
  }
}

export async function probeCodexRuntimeEntrypoint(options: {
  entrypointPath: string
  cwd: string
  runtimeVersion: string
  limits?: Partial<RuntimePackValidationLimits> | RuntimePackValidationLimits
  signal?: AbortSignal
}): Promise<void> {
  const limits = resolveValidationLimits(options.limits)
  assertRuntimeInstallNotAborted(options.signal)
  const probeRoot = await mkdtemp(path.join(tmpdir(), 'proma-codex-version-probe-'))
  try {
    await new Promise<void>((resolve, reject) => {
      execFile(options.entrypointPath, ['--version'], {
        cwd: probeRoot,
        encoding: 'utf-8',
        env: {
          CODEX_HOME: path.join(probeRoot, 'codex-home'),
          HOME: probeRoot,
          LANG: process.env.LANG,
          LC_ALL: process.env.LC_ALL,
          NO_COLOR: '1',
          PATH: process.env.PATH,
          TEMP: probeRoot,
          TMP: probeRoot,
          TMPDIR: probeRoot,
        },
        maxBuffer: limits.maxVersionOutputBytes,
        shell: false,
        signal: options.signal,
        timeout: limits.versionProbeTimeoutMs,
        windowsHide: true,
      }, (error, stdout) => {
        if (options.signal?.aborted) {
          reject(runtimeInstallCancelled(error))
          return
        }
        if (error) {
          reject(new CodexRuntimeArtifactError('VERSION_MISMATCH', 'Codex runtime version probe failed', {
            cause: error,
          }))
          return
        }
        const output = String(stdout).trim()
        const expected = `codex-cli ${options.runtimeVersion}`
        if (output !== expected) {
          reject(new CodexRuntimeArtifactError(
            'VERSION_MISMATCH',
            `Codex runtime version mismatch: expected ${expected}, actual ${output || '<empty>'}`,
          ))
          return
        }
        resolve()
      })
    })
  } finally {
    await rm(probeRoot, { recursive: true, force: true }).catch(() => undefined)
  }
}

function collectFilesFromDisk(root: string, relativeDirectory = ''): Map<string, ExtractedFile> {
  const files = new Map<string, ExtractedFile>()
  const directoryPath = relativeDirectory ? path.join(root, relativeDirectory) : root
  for (const entry of readdirSync(directoryPath, { withFileTypes: true })) {
    const relativePath = relativeDirectory
      ? `${relativeDirectory}/${entry.name}`
      : entry.name
    const entryPath = resolveInsideRoot(root, relativePath, 'installed payload path')
    const stats = lstatSync(entryPath)
    if (stats.isSymbolicLink() || (!stats.isDirectory() && !stats.isFile())) {
      throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `Runtime payload has an unsupported file type: ${relativePath}`)
    }
    if (stats.isDirectory()) {
      for (const [childPath, child] of collectFilesFromDisk(root, relativePath)) files.set(childPath, child)
      continue
    }
    const data = readFileSync(entryPath)
    files.set(relativePath, {
      sizeBytes: data.byteLength,
      sha256: createHash('sha256').update(data).digest('hex'),
    })
  }
  return files
}

function readJsonFile(root: string, relativePath: string): unknown {
  const filePath = resolveInsideRoot(root, relativePath, 'metadata path')
  if (!existsSync(filePath) || !lstatSync(filePath).isFile()) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `Runtime pack metadata is missing: ${relativePath}`)
  }
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8')) as unknown
  } catch (error) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `Runtime pack metadata is malformed: ${relativePath}`, {
      cause: error,
    })
  }
}

function normalizeArchivePath(value: string, directory: boolean): string {
  if (!value || value.includes('\0') || value.includes('\\')) {
    throw new CodexRuntimeArtifactError('UNSAFE_ARCHIVE', `Archive path is unsafe: ${value}`)
  }
  const withoutTrailingSlash = directory && value.endsWith('/') ? value.slice(0, -1) : value
  if (!withoutTrailingSlash || path.posix.isAbsolute(withoutTrailingSlash) || /^[A-Za-z]:/.test(withoutTrailingSlash)) {
    throw new CodexRuntimeArtifactError('UNSAFE_ARCHIVE', `Archive path is unsafe: ${value}`)
  }
  const segments = withoutTrailingSlash.split('/')
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    throw new CodexRuntimeArtifactError('UNSAFE_ARCHIVE', `Archive path is unsafe: ${value}`)
  }
  return segments.join('/')
}

function assertSupportedZipEntryType(entry: AdmZip.IZipEntry): void {
  const fileType = (entry.header.attr >>> 16) & 0o170000
  if (fileType === 0o120000) {
    throw new CodexRuntimeArtifactError('UNSAFE_ARCHIVE', `Archive symlink is not allowed: ${entry.entryName}`)
  }
  if (fileType !== 0 && fileType !== 0o100000 && fileType !== 0o040000) {
    throw new CodexRuntimeArtifactError('UNSAFE_ARCHIVE', `Archive special file is not allowed: ${entry.entryName}`)
  }
}

function resolveInsideRoot(root: string, relativePath: string, field: string): string {
  const resolvedRoot = path.resolve(root)
  const resolved = path.resolve(resolvedRoot, relativePath)
  const relative = path.relative(resolvedRoot, resolved)
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `${field} escapes the runtime root`)
  }
  return resolved
}

function requireSafeRelativePath(value: unknown, field: string): string {
  const candidate = requireNonEmptyString(value, field, 500).replaceAll('\\', '/')
  if (candidate.includes('\0') || path.posix.isAbsolute(candidate) || /^[A-Za-z]:/.test(candidate)) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `${field} must be a safe relative path`)
  }
  const normalized = path.posix.normalize(candidate)
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../') || normalized !== candidate) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `${field} must be a normalized relative path`)
  }
  return normalized
}

function requireSafeRelativeDirectory(value: unknown, field: string): string {
  if (value === '.') return '.'
  return requireSafeRelativePath(value, field)
}

function requireHttpsUrl(value: unknown, field: string): string {
  const candidate = requireNonEmptyString(value, field, 2_000)
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch (error) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `${field} is not a URL`, { cause: error })
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `${field} must be a credential-free HTTPS URL`)
  }
  return parsed.toString()
}

function requireSha256(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `${field} must be a lowercase SHA-256 digest`)
  }
  return value
}

function parseMode(value: string, field: string): number {
  if (!/^0[0-7]{3}$/.test(value)) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `${field} must be a four-digit octal mode`)
  }
  return Number.parseInt(value, 8)
}

function requireNonEmptyString(value: unknown, field: string, maxLength: number): string {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value !== value.trim() ||
    value.length > maxLength ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `${field} must be a non-empty string`)
  }
  return value
}

function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `${field} must be an object`)
  }
  return value as Record<string, unknown>
}

function requireLiteral<T extends string | number>(value: unknown, expected: T, field: string): void {
  if (value !== expected) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `${field} must be ${expected}`)
  }
}

function assertExactKeys(value: Record<string, unknown>, allowedKeys: readonly string[], field: string): void {
  const allowed = new Set(allowedKeys)
  const unknown = Object.keys(value).filter((key) => !allowed.has(key))
  if (unknown.length > 0) {
    throw new CodexRuntimeArtifactError('PACKAGE_INVALID', `${field} contains unknown fields: ${unknown.sort().join(', ')}`)
  }
}

function resolveValidationLimits(
  overrides: Partial<RuntimePackValidationLimits> | undefined,
): RuntimePackValidationLimits {
  const limits = { ...DEFAULT_RUNTIME_PACK_VALIDATION_LIMITS, ...overrides }
  requireInteger(limits.maxExtractedBytes, 1, 4 * 1024 * 1024 * 1024, 'maxExtractedBytes')
  requireInteger(limits.maxEntries, 1, 100_000, 'maxEntries')
  requireInteger(limits.versionProbeTimeoutMs, 1, 300_000, 'versionProbeTimeoutMs')
  requireInteger(limits.maxVersionOutputBytes, 1, 16 * 1024 * 1024, 'maxVersionOutputBytes')
  return limits
}

function requireInteger(value: number, min: number, max: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${field} must be an integer between ${min} and ${max}`)
  }
}
