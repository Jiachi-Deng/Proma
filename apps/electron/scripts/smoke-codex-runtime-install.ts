#!/usr/bin/env bun

import { createHash, generateKeyPairSync } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  chmod,
  lstat,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { createServer, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import AdmZip from 'adm-zip'
import {
  CODEX_RUNTIME_ARTIFACT_COMPATIBILITY,
  MAX_CODEX_RUNTIME_ARCHIVE_BYTES,
  RUNTIME_ARTIFACT_CATALOG_SCHEMA_VERSION,
  installCodexRuntimeArtifact,
  parseRuntimeArtifactCatalogJson,
  resolveVerifiedActiveCodexRuntime,
  selectCompatibleCodexRuntimeArtifact,
  type CodexRuntimeInstallStage,
  type RuntimeArtifactCatalog,
} from '../src/main/lib/agent-runtimes/codex/artifacts'
import { signCodexRuntimeArtifact } from './sign-codex-runtime'

const RESULT_SCHEMA_VERSION = 'codex-runtime-install-smoke-result-v1' as const
const DEFAULT_CODEX_VERSION = '0.139.0' as const
const DEFAULT_CODEX_PLATFORM = 'darwin-arm64' as const
const LOOPBACK_HOST = '127.0.0.1' as const
const LOOPBACK_REQUEST_TIMEOUT_MS = 15_000
const SIGNATURE_KEY_ID_PREFIX = 'proma-runtime:install-smoke'
const REQUIRED_INSTALL_STAGES: readonly CodexRuntimeInstallStage[] = [
  'downloading',
  'verifying',
  'extracting',
  'validating',
  'activating',
  'complete',
]

const ROUTES = Object.freeze({
  archive: '/codex-runtime.zip',
  license: '/LICENSE',
  signature: '/codex-runtime.zip.sig',
  catalog: '/catalog.json',
})

type ServedResource = keyof typeof ROUTES
type RequestCounts = Record<ServedResource, number>

export interface CodexRuntimeInstallSmokeOptions {
  archivePath: string
  runtimeRoot?: string
  runtimeVersion?: string
  platform?: string
}

export interface CodexRuntimeInstallSmokeResult {
  schemaVersion: typeof RESULT_SCHEMA_VERSION
  ok: true
  runtimeVersion: typeof DEFAULT_CODEX_VERSION
  platform: typeof DEFAULT_CODEX_PLATFORM
  archive: {
    path: string
    sha256: string
    sizeBytes: number
  }
  signing: {
    algorithm: 'ed25519'
    keyId: string
  }
  transport: {
    origin: string
    endpoints: Record<ServedResource, string>
    requestCounts: RequestCounts
  }
  installation: {
    rootDir: string
    rootMode: 'provided' | 'temporary'
    retained: boolean
    installPath: string
    entrypointPath: string
    entrypointSha256: string
    sourceUrl: string
    lastKnownGoodAvailable: boolean
    verifiedActiveEntrypoint: true
  }
  installerStages: CodexRuntimeInstallStage[]
}

interface ServedFixture {
  archivePath: string
  archiveSizeBytes: number
  catalog: Buffer
  license: Buffer
  signature: Buffer
}

interface LoopbackFixtureServer {
  origin: string
  endpoints: Record<ServedResource, string>
  requestCounts: RequestCounts
  publish(fixture: ServedFixture): void
  assertHealthy(): void
  close(): Promise<void>
}

export async function runCodexRuntimeInstallSmoke(
  options: CodexRuntimeInstallSmokeOptions,
): Promise<CodexRuntimeInstallSmokeResult> {
  const { runtimeVersion, platform } = resolveSupportedRuntimeTuple(
    options.runtimeVersion ?? DEFAULT_CODEX_VERSION,
    options.platform ?? DEFAULT_CODEX_PLATFORM,
  )

  const archivePath = await resolveArchivePath(options.archivePath)
  const archiveMetadata = await stat(archivePath)
  const archiveSha256 = await sha256File(archivePath)
  const license = readArchiveLicense(archivePath)
  const scratchRoot = await mkdtemp(path.join(tmpdir(), 'proma-codex-runtime-install-smoke-'))
  const rootWasProvided = options.runtimeRoot !== undefined
  const runtimeRoot = rootWasProvided
    ? path.resolve(requireNonEmpty(options.runtimeRoot, 'runtime-root'))
    : path.join(scratchRoot, 'runtime-root')
  let fixtureServer: LoopbackFixtureServer | undefined

  try {
    fixtureServer = await startLoopbackFixtureServer()
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const keyId = createPublicKeyId(publicKey.export({ type: 'spki', format: 'der' }))
    const privateKeyPath = path.join(scratchRoot, 'runtime-signing-key.pem')
    const catalogPath = path.join(scratchRoot, 'catalog.json')
    const signaturePath = path.join(scratchRoot, 'codex-runtime.zip.sig')
    await writeFile(
      privateKeyPath,
      privateKey.export({ type: 'pkcs8', format: 'pem' }),
      { encoding: 'utf-8', flag: 'wx', mode: 0o600 },
    )
    await chmod(privateKeyPath, 0o600)

    const catalog = createCatalog({
      runtimeVersion,
      platform,
      archiveUrl: fixtureServer.endpoints.archive,
      signatureUrl: fixtureServer.endpoints.signature,
      archiveSha256,
      archiveSizeBytes: archiveMetadata.size,
      keyId,
    })
    await writeFile(catalogPath, `${JSON.stringify(catalog, null, 2)}\n`, {
      encoding: 'utf-8',
      flag: 'wx',
      mode: 0o600,
    })
    await signCodexRuntimeArtifact({
      catalogPath,
      archivePath,
      privateKeyPath,
      outputPath: signaturePath,
    })

    fixtureServer.publish({
      archivePath,
      archiveSizeBytes: archiveMetadata.size,
      catalog: await readFile(catalogPath),
      license,
      signature: await readFile(signaturePath),
    })

    const servedCatalog = await fetchLoopbackResource(fixtureServer.endpoints.catalog)
    const parsedCatalog = parseRuntimeArtifactCatalogJson(servedCatalog.toString('utf-8'))
    const artifact = selectCompatibleCodexRuntimeArtifact(parsedCatalog)
    if (artifact.detachedSignature.keyId !== keyId) {
      throw new Error('Served runtime catalog does not reference the generated public key id')
    }
    const servedLicense = await fetchLoopbackResource(fixtureServer.endpoints.license)
    if (!servedLicense.equals(license)) {
      throw new Error('Served runtime license bytes differ from the runtime pack')
    }

    const installerStages: CodexRuntimeInstallStage[] = []
    const installed = await installCodexRuntimeArtifact({
      artifact,
      trustedPublicKeys: new Map([[keyId, publicKey]]),
      rootDir: runtimeRoot,
      onProgress(progress) {
        if (installerStages.at(-1) !== progress.stage) installerStages.push(progress.stage)
      },
    })
    assertInstallStages(installerStages)

    const verifiedActive = await resolveVerifiedActiveCodexRuntime(runtimeRoot)
    if (
      verifiedActive.entrypointPath !== installed.active.entrypointPath
      || verifiedActive.entrypointSha256 !== installed.active.entrypointSha256
    ) {
      throw new Error('Verified active Codex runtime differs from the installed runtime')
    }
    if (verifiedActive.sourceUrl !== fixtureServer.endpoints.archive) {
      throw new Error('Installed Codex runtime was not downloaded from the loopback archive service')
    }

    fixtureServer.assertHealthy()
    assertAllResourcesRequested(fixtureServer.requestCounts)

    return {
      schemaVersion: RESULT_SCHEMA_VERSION,
      ok: true,
      runtimeVersion,
      platform,
      archive: {
        path: archivePath,
        sha256: archiveSha256,
        sizeBytes: archiveMetadata.size,
      },
      signing: {
        algorithm: 'ed25519',
        keyId,
      },
      transport: {
        origin: fixtureServer.origin,
        endpoints: { ...fixtureServer.endpoints },
        requestCounts: { ...fixtureServer.requestCounts },
      },
      installation: {
        rootDir: runtimeRoot,
        rootMode: rootWasProvided ? 'provided' : 'temporary',
        retained: rootWasProvided,
        installPath: verifiedActive.installPath,
        entrypointPath: verifiedActive.entrypointPath,
        entrypointSha256: verifiedActive.entrypointSha256,
        sourceUrl: verifiedActive.sourceUrl,
        lastKnownGoodAvailable: installed.lastKnownGood !== null,
        verifiedActiveEntrypoint: true,
      },
      installerStages,
    }
  } finally {
    try {
      await fixtureServer?.close()
    } finally {
      await rm(scratchRoot, { recursive: true, force: true })
    }
  }
}

function createCatalog(options: {
  runtimeVersion: typeof DEFAULT_CODEX_VERSION
  platform: typeof DEFAULT_CODEX_PLATFORM
  archiveUrl: string
  signatureUrl: string
  archiveSha256: string
  archiveSizeBytes: number
  keyId: string
}): RuntimeArtifactCatalog {
  return {
    schemaVersion: RUNTIME_ARTIFACT_CATALOG_SCHEMA_VERSION,
    artifacts: [{
      runtimeId: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeId,
      runtimeVersion: options.runtimeVersion,
      protocolVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.protocolVersion,
      adapterVersion: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.adapterVersion,
      platform: options.platform,
      archiveUrl: options.archiveUrl,
      archiveType: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.archiveType,
      sha256: options.archiveSha256,
      sizeBytes: options.archiveSizeBytes,
      entrypoint: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.entrypoint,
      detachedSignature: {
        algorithm: 'ed25519',
        keyId: options.keyId,
        url: options.signatureUrl,
      },
      provenance: {
        path: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.provenancePath,
        sourceRepository: 'https://github.com/openai/codex',
        sourceRevision: `rust-v${options.runtimeVersion}`,
      },
      license: {
        path: CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.licensePath,
        spdxId: 'Apache-2.0',
      },
    }],
  }
}

async function startLoopbackFixtureServer(): Promise<LoopbackFixtureServer> {
  let fixture: ServedFixture | undefined
  let closed = false
  let serverError: Error | undefined
  const requestCounts: RequestCounts = {
    archive: 0,
    license: 0,
    signature: 0,
    catalog: 0,
  }
  const server = createServer((request, response) => {
    const method = request.method ?? 'GET'
    if (method !== 'GET' && method !== 'HEAD') {
      sendBuffer(response, 405, 'text/plain; charset=utf-8', Buffer.from('Method Not Allowed\n'))
      return
    }

    const route = resolveServedResource(request.url)
    if (!route) {
      sendBuffer(response, 404, 'text/plain; charset=utf-8', Buffer.from('Not Found\n'), method)
      return
    }
    requestCounts[route] += 1
    if (!fixture) {
      sendBuffer(response, 503, 'text/plain; charset=utf-8', Buffer.from('Fixture Not Ready\n'), method)
      return
    }

    if (route === 'archive') {
      response.writeHead(200, responseHeaders('application/zip', fixture.archiveSizeBytes))
      if (method === 'HEAD') {
        response.end()
        return
      }
      const stream = createReadStream(fixture.archivePath)
      stream.once('error', (error) => response.destroy(error))
      stream.pipe(response)
      return
    }

    const body = route === 'catalog'
      ? fixture.catalog
      : route === 'license'
        ? fixture.license
        : fixture.signature
    const contentType = route === 'license'
      ? 'text/plain; charset=utf-8'
      : 'application/json; charset=utf-8'
    sendBuffer(response, 200, contentType, body, method)
  })

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => reject(error)
    server.once('error', onError)
    server.listen(0, LOOPBACK_HOST, () => {
      server.off('error', onError)
      resolve()
    })
  })
  server.on('error', (error) => {
    serverError = error
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    await closeServer(server)
    throw new Error('Loopback runtime fixture server did not expose a TCP address')
  }
  const origin = `http://${LOOPBACK_HOST}:${(address as AddressInfo).port}`
  const endpoints = Object.fromEntries(
    Object.entries(ROUTES).map(([name, route]) => [name, `${origin}${route}`]),
  ) as Record<ServedResource, string>

  return {
    origin,
    endpoints,
    requestCounts,
    publish(nextFixture) {
      if (fixture) throw new Error('Loopback runtime fixture was already published')
      fixture = nextFixture
    },
    assertHealthy() {
      if (serverError) throw new Error('Loopback runtime fixture server failed', { cause: serverError })
    },
    async close() {
      if (closed) return
      closed = true
      await closeServer(server)
    },
  }
}

function sendBuffer(
  response: ServerResponse,
  statusCode: number,
  contentType: string,
  body: Buffer,
  method = 'GET',
): void {
  response.writeHead(statusCode, responseHeaders(contentType, body.byteLength))
  response.end(method === 'HEAD' ? undefined : body)
}

function responseHeaders(contentType: string, contentLength: number): Record<string, string | number> {
  return {
    'Cache-Control': 'no-store',
    Connection: 'close',
    'Content-Length': contentLength,
    'Content-Type': contentType,
    'X-Content-Type-Options': 'nosniff',
  }
}

function resolveServedResource(requestUrl: string | undefined): ServedResource | undefined {
  if (!requestUrl) return undefined
  let pathname: string
  try {
    pathname = new URL(requestUrl, 'http://localhost').pathname
  } catch {
    return undefined
  }
  return (Object.entries(ROUTES) as Array<[ServedResource, string]>)
    .find(([, route]) => route === pathname)?.[0]
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve()
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

async function fetchLoopbackResource(url: string): Promise<Buffer> {
  const parsed = new URL(url)
  if (parsed.protocol !== 'http:' || parsed.hostname !== LOOPBACK_HOST) {
    throw new Error(`Refusing to fetch a non-loopback smoke resource: ${url}`)
  }
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), LOOPBACK_REQUEST_TIMEOUT_MS)
  try {
    const response = await fetch(parsed, { signal: controller.signal })
    if (!response.ok) {
      throw new Error(`Loopback smoke resource returned HTTP ${response.status}: ${parsed.pathname}`)
    }
    return Buffer.from(await response.arrayBuffer())
  } finally {
    clearTimeout(timeout)
  }
}

function readArchiveLicense(archivePath: string): Buffer {
  let zip: AdmZip
  try {
    zip = new AdmZip(archivePath)
  } catch (error) {
    throw new Error('Runtime archive is not a readable zip', { cause: error })
  }
  const matches = zip.getEntries().filter((entry) => (
    !entry.isDirectory && entry.entryName === CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.licensePath
  ))
  if (matches.length !== 1) {
    throw new Error('Runtime archive must contain exactly one top-level LICENSE file')
  }
  try {
    return matches[0]!.getData()
  } catch (error) {
    throw new Error('Runtime archive LICENSE cannot be read', { cause: error })
  }
}

async function resolveArchivePath(value: string): Promise<string> {
  const archivePath = path.resolve(requireNonEmpty(value, 'archive'))
  const metadata = await lstat(archivePath).catch((error: unknown) => {
    throw new Error(`--archive is unavailable: ${archivePath}`, { cause: error })
  })
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error('--archive must reference a regular, non-symlink file')
  }
  const canonicalPath = await realpath(archivePath)
  const canonicalMetadata = await stat(canonicalPath)
  if (canonicalMetadata.size <= 0 || canonicalMetadata.size > MAX_CODEX_RUNTIME_ARCHIVE_BYTES) {
    throw new Error(
      `--archive size must be between 1 and ${MAX_CODEX_RUNTIME_ARCHIVE_BYTES} bytes`,
    )
  }
  return canonicalPath
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

function createPublicKeyId(publicKeyDer: Buffer): string {
  const fingerprint = createHash('sha256').update(publicKeyDer).digest('hex').slice(0, 24)
  return `${SIGNATURE_KEY_ID_PREFIX}:${fingerprint}`
}

function resolveSupportedRuntimeTuple(
  runtimeVersion: string,
  platform: string,
): {
  runtimeVersion: typeof DEFAULT_CODEX_VERSION
  platform: typeof DEFAULT_CODEX_PLATFORM
} {
  if (runtimeVersion !== DEFAULT_CODEX_VERSION) {
    throw new Error(`--runtime-version must be ${DEFAULT_CODEX_VERSION}`)
  }
  if (platform !== DEFAULT_CODEX_PLATFORM) {
    throw new Error(`--platform must be ${DEFAULT_CODEX_PLATFORM}`)
  }
  if (
    runtimeVersion !== CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.runtimeVersion
    || platform !== CODEX_RUNTIME_ARTIFACT_COMPATIBILITY.platform
  ) {
    throw new Error('Smoke defaults no longer match the Installer compatibility tuple')
  }
  return { runtimeVersion, platform }
}

function assertInstallStages(actual: readonly CodexRuntimeInstallStage[]): void {
  if (
    actual.length !== REQUIRED_INSTALL_STAGES.length
    || actual.some((stage, index) => stage !== REQUIRED_INSTALL_STAGES[index])
  ) {
    throw new Error(`Installer did not complete the expected stage sequence: ${actual.join(',')}`)
  }
}

function assertAllResourcesRequested(requestCounts: RequestCounts): void {
  const missing = (Object.keys(requestCounts) as ServedResource[])
    .filter((resource) => requestCounts[resource] < 1)
  if (missing.length > 0) {
    throw new Error(`Loopback smoke did not request: ${missing.join(', ')}`)
  }
}

function parseArgs(args: string[]): CodexRuntimeInstallSmokeOptions {
  const allowed = new Set(['archive', 'runtime-root', 'runtime-version', 'platform'])
  const values = new Map<string, string>()
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (!argument?.startsWith('--')) throw new Error(`Unknown argument: ${String(argument)}`)
    const key = argument.slice(2)
    if (!allowed.has(key)) throw new Error(`Unknown argument: --${key}`)
    if (values.has(key)) throw new Error(`--${key} must be provided once`)
    const value = args[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`Missing value for --${key}`)
    values.set(key, value)
    index += 1
  }

  return {
    archivePath: requireMapValue(values, 'archive'),
    ...(values.has('runtime-root')
      ? { runtimeRoot: requireMapValue(values, 'runtime-root') }
      : {}),
    runtimeVersion: values.get('runtime-version') ?? DEFAULT_CODEX_VERSION,
    platform: values.get('platform') ?? DEFAULT_CODEX_PLATFORM,
  }
}

function requireMapValue(values: ReadonlyMap<string, string>, key: string): string {
  return requireNonEmpty(values.get(key), key)
}

function requireNonEmpty(value: string | undefined, name: string): string {
  const normalized = value?.trim()
  if (!normalized) throw new Error(`--${name} is required`)
  return normalized
}

function errorResult(error: unknown): {
  schemaVersion: typeof RESULT_SCHEMA_VERSION
  ok: false
  error: { name: string; message: string; code?: string }
} {
  const normalized = error instanceof Error ? error : new Error(String(error))
  const code = 'code' in normalized && typeof normalized.code === 'string'
    ? normalized.code
    : undefined
  return {
    schemaVersion: RESULT_SCHEMA_VERSION,
    ok: false,
    error: {
      name: normalized.name,
      message: normalized.message,
      ...(code ? { code } : {}),
    },
  }
}

if (import.meta.main) {
  try {
    const result = await runCodexRuntimeInstallSmoke(parseArgs(process.argv.slice(2)))
    console.log(JSON.stringify(result, null, 2))
  } catch (error) {
    console.error(JSON.stringify(errorResult(error), null, 2))
    process.exitCode = 1
  }
}
