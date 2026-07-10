#!/usr/bin/env bun
/**
 * End-to-end smoke for downloadable Host Apps.
 *
 * This runs Electron against an isolated simulator root, publishes a local
 * signed module catalog, installs OpenDesign/OpenScience fixture packages via
 * the renderer UI, and verifies card switching after install.
 *
 * Pass --real-open-design-package or --real-openscience-package to replace the
 * corresponding fixture with the real package builder output.
 *
 * OpenDesign real-package smoke requires a real Node.js 24 runtime tree. Set
 * PROMA_OPEN_DESIGN_NODE24_PATH to a Node 24 binary, bin directory, or runtime
 * root before running the smoke. Add --open-design-runtime-resource-pack to
 * externalize OpenDesign's pnpm virtual store as a resource pack during the
 * package smoke.
 *
 * Pass --real-openscience-package to replace the OpenScience fixture with the
 * package-openscience-host-app.ts output, then install and start that real
 * package from the isolated install root. By default this bundles node_modules
 * as a fallback; add --openscience-online-install to exercise installer-side
 * bun install materialization instead, --openscience-runtime-node-modules to
 * bundle only the runtime node_modules closure, --openscience-runtime-resource-pack
 * to externalize that closure as a resource pack, or --openscience-compiled-runtime
 * to package the compiled server binary.
 *
 * Add --exercise-update-rollback with --real-open-design-package to verify a
 * real package can be force-updated and rolled back through the renderer UI.
 *
 * Add --release-http-catalog with real packages to assemble a release directory,
 * serve it over local HTTP, refresh the signed catalog through
 * PROMA_HOST_APP_CATALOG_URL, and download module/resource zips through HTTP.
 */
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { chmodSync, copyFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path, { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import net from 'node:net'
import AdmZip from 'adm-zip'
import {
  createHostAppModuleArchive,
  HOST_APP_FIXTURE_REQUIRED_ARTIFACTS,
  type HostAppModuleArchiveFixture,
} from './host-app-package-fixtures'
import { waitForWorkspaceIframeFill } from './host-app-workspace-fill-smoke'
import { assembleHostAppRelease } from './assemble-host-app-release'

const electronDir = resolve(import.meta.dir, '..')
const loopbackHosts = ['127.0.0.1', '::1'] as const
const require = createRequire(import.meta.url)
const electronBinary = String(require('electron'))
const useRealOpenDesignPackage = process.argv.includes('--real-open-design-package')
const useOpenDesignLinkRuntimeNodeModules = process.argv.includes('--open-design-link-runtime-node-modules')
const useOpenDesignRuntimeResourcePack = process.argv.includes('--open-design-runtime-resource-pack') || useOpenDesignLinkRuntimeNodeModules
const useRealOpenSciencePackage = process.argv.includes('--real-openscience-package')
const useOpenScienceOnlineInstall = process.argv.includes('--openscience-online-install')
const useOpenScienceRuntimeNodeModules = process.argv.includes('--openscience-runtime-node-modules')
const useOpenScienceRuntimeResourcePack = process.argv.includes('--openscience-runtime-resource-pack')
const useOpenScienceCompiledRuntime = process.argv.includes('--openscience-compiled-runtime')
const exerciseUpdateRollback = process.argv.includes('--exercise-update-rollback')
const useReleaseHttpCatalog = process.argv.includes('--release-http-catalog')
const openDesignRootOverride = readArgValue('--open-design-root')
const openScienceRootOverride = readArgValue('--openscience-root')
const smokeLabel = resolveSmokeLabel()
const keepArtifacts = process.env.PROMA_SMOKE_KEEP_ARTIFACTS === '1'
let vitePort = 0
let cdpPort = 0
const smokeHome = mkdtempSync(resolve(tmpdir(), 'proma-host-apps-install-smoke-'))
const smokeUserData = resolve(smokeHome, 'user-data')
const simulatorRoot = path.join(smokeHome, 'simulator')
const hostStateDir = path.join(smokeHome, 'host-state')
const fixturesDir = path.join(smokeHome, 'fixtures')
const outputTails = new Map<ChildProcessWithoutNullStreams, string>()

let viteProcess: ChildProcessWithoutNullStreams | undefined
let electronProcess: ChildProcessWithoutNullStreams | undefined
let releaseHttpServer: Server | undefined
let failed = false

try {
  if (useOpenDesignRuntimeResourcePack && !useRealOpenDesignPackage) {
    throw new Error('--open-design-runtime-resource-pack and --open-design-link-runtime-node-modules require --real-open-design-package')
  }
  if (useOpenScienceOnlineInstall && !useRealOpenSciencePackage) {
    throw new Error('--openscience-online-install requires --real-openscience-package')
  }
  if (useOpenScienceRuntimeNodeModules && !useRealOpenSciencePackage) {
    throw new Error('--openscience-runtime-node-modules requires --real-openscience-package')
  }
  if (useOpenScienceRuntimeResourcePack && !useRealOpenSciencePackage) {
    throw new Error('--openscience-runtime-resource-pack requires --real-openscience-package')
  }
  if (useOpenScienceCompiledRuntime && !useRealOpenSciencePackage) {
    throw new Error('--openscience-compiled-runtime requires --real-openscience-package')
  }
  if (exerciseUpdateRollback && !useRealOpenDesignPackage) {
    throw new Error('--exercise-update-rollback requires --real-open-design-package')
  }
  if (useReleaseHttpCatalog && (!useRealOpenDesignPackage || !useRealOpenSciencePackage)) {
    throw new Error('--release-http-catalog requires --real-open-design-package and --real-openscience-package')
  }
  if ([useOpenScienceOnlineInstall, useOpenScienceRuntimeNodeModules, useOpenScienceRuntimeResourcePack, useOpenScienceCompiledRuntime].filter(Boolean).length > 1) {
    throw new Error('--openscience-online-install, --openscience-runtime-node-modules, --openscience-runtime-resource-pack, and --openscience-compiled-runtime are mutually exclusive')
  }

  const catalogFixture = await createSignedCatalogFixture()
  vitePort = await findFreePort(5173)
  cdpPort = await findFreePort(9333)
  await assertPortFree(vitePort, 'Vite renderer')

  console.log(`[${smokeLabel}] starting Vite on ${vitePort}`)
  viteProcess = startProcess('bun', ['run', 'dev:vite'], {
    ...process.env,
    PROMA_VITE_PORT: String(vitePort),
  })
  await waitForHttp(`http://localhost:${vitePort}`, () => isExited(viteProcess), 'Vite renderer')

  console.log(`[${smokeLabel}] starting Electron with CDP on ${cdpPort}`)
  const electronArgs = [
    ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
    `--remote-debugging-port=${cdpPort}`,
    '.',
  ]
  electronProcess = startProcess(electronBinary, electronArgs, {
    ...process.env,
    HOME: smokeHome,
    PROMA_DEV: '1',
    PROMA_RENDERER_DEV_URL: `http://localhost:${vitePort}`,
    PROMA_DEV_USER_DATA: smokeUserData,
    PROMA_SIMULATOR_ROOT: simulatorRoot,
    PROMA_HOST_STATE_DIR: hostStateDir,
    ...(catalogFixture.catalogUrl
      ? {
          PROMA_HOST_APP_CATALOG_URL: catalogFixture.catalogUrl,
          PROMA_HOST_APP_CATALOG_SIGNATURE_URL: catalogFixture.signatureUrl,
          PROMA_HOST_APP_CATALOG_TIMEOUT_MS: '30000',
        }
      : {
          PROMA_HOST_APP_CATALOG_PATH: catalogFixture.catalogPath,
          PROMA_HOST_APP_CATALOG_SIGNATURE_PATH: catalogFixture.signaturePath,
        }),
    PROMA_HOST_APP_CATALOG_PUBLIC_KEY_PATH: catalogFixture.publicKeyPath,
  })

  const target = await waitForPromaTarget(cdpPort, () => isExited(electronProcess))
  const result = await runCdpInstallSmoke(target.webSocketDebuggerUrl)

  if (useRealOpenDesignPackage) assertOpenDesignRealPackageInstalled()
  else if (!useRealOpenSciencePackage) assertInstalledFixture('open-design')
  if (useRealOpenSciencePackage) assertOpenScienceRealPackageInstalled()
  else if (!useRealOpenDesignPackage) {
    assertInstalledFixture('openscience')
    assertOpenScienceResourcePackInstalled()
  }
  console.log(`[${smokeLabel}] ${result.list}`)
  console.log(`[${smokeLabel}] ok`)
} catch (error) {
  failed = true
  console.error(`[${smokeLabel}] failed: ${error instanceof Error ? error.message : String(error)}`)
  printHostAppLogTail('open-design')
  printHostAppLogTail('openscience')
  printTail('vite', viteProcess)
  printTail('electron', electronProcess)
  process.exitCode = 1
} finally {
  await stopProcess(electronProcess)
  killProcessListeningOnPort(cdpPort)
  await stopProcess(viteProcess)
  await closeServer(releaseHttpServer)
  if (keepArtifacts || failed) {
    console.error(`[${smokeLabel}] keeping artifacts at ${smokeHome}`)
  } else {
    rmSync(smokeHome, { recursive: true, force: true })
  }
}

async function createSignedCatalogFixture(): Promise<{
  catalogPath: string
  signaturePath: string
  publicKeyPath: string
  catalogUrl?: string
  signatureUrl?: string
}> {
  mkdirSync(path.join(simulatorRoot, 'vendor', 'Proma'), { recursive: true })
  mkdirSync(fixturesDir, { recursive: true })
  if (useRealOpenDesignPackage) createNode24RuntimePackFixture()
  if (useRealOpenSciencePackage) createSystemBunRuntimePackFixture()

  const publicKeyPath = path.join(fixturesDir, 'host-app-catalog-public-key.pem')
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  writeFileSync(publicKeyPath, publicKey.export({ type: 'spki', format: 'pem' }), 'utf-8')

  const openDesignPackage = useRealOpenDesignPackage
    ? createOpenDesignRealCatalogPackageResult()
    : { entry: createCatalogPackage('open-design', createHostAppModuleArchive({ id: 'open-design', fixturesDir })) }
  const openSciencePackage = useRealOpenSciencePackage
    ? createOpenScienceRealCatalogPackageResult()
    : {
        entry: createCatalogPackage(
          'openscience',
          createHostAppModuleArchive({ id: 'openscience', fixturesDir }),
          createOpenScienceSkillsResourcePackFixture(),
        ),
      }

  if (useReleaseHttpCatalog) {
    if (!openDesignPackage.catalogPath || !openSciencePackage.catalogPath) {
      throw new Error('--release-http-catalog requires package builder catalog paths')
    }
    const releaseDir = path.join(fixturesDir, 'release-http')
    const server = await startStaticFileServer(releaseDir)
    releaseHttpServer = server.server
    const assembly = assembleHostAppRelease({
      catalogPaths: [openDesignPackage.catalogPath, openSciencePackage.catalogPath],
      reportPaths: [openDesignPackage.packageSizeReportPath, openSciencePackage.packageSizeReportPath]
        .filter((item): item is string => Boolean(item)),
      outDir: releaseDir,
      baseUrl: `${server.baseUrl}/`,
      platformArch: `${process.platform}-${process.arch}`,
      sourceRoots: {
        proma: path.resolve(electronDir, '../..'),
        'open-design': resolveOpenDesignSourceRoot(),
        openscience: resolveOpenScienceSourceRoot(),
      },
      buildInputs: resolveReleaseBuildInputs(),
    })
    for (const artifact of assembly.artifacts) {
      const flatAssetPath = path.join(releaseDir, path.basename(artifact.path))
      if (existsSync(flatAssetPath)) {
        throw new Error(`duplicate flattened release asset: ${path.basename(artifact.path)}`)
      }
      copyFileSync(artifact.path, flatAssetPath)
    }
    const catalogContent = readFileSync(assembly.catalogPath, 'utf-8')
    const signaturePath = `${assembly.catalogPath}.sig`
    writeFileSync(signaturePath, sign(null, Buffer.from(catalogContent, 'utf-8'), privateKey).toString('base64'), 'utf-8')
    console.log(`[${smokeLabel}] serving signed release catalog at ${server.baseUrl}/host-app-catalog.json`)
    return {
      catalogPath: assembly.catalogPath,
      signaturePath,
      publicKeyPath,
      catalogUrl: `${server.baseUrl}/host-app-catalog.json`,
      signatureUrl: `${server.baseUrl}/host-app-catalog.json.sig`,
    }
  }

  const catalog = {
    schemaVersion: 'host-app-module-catalog-v0',
    packages: [
      openDesignPackage.entry,
      openSciencePackage.entry,
    ],
  }
  const catalogContent = JSON.stringify(catalog)
  const catalogPath = path.join(fixturesDir, 'host-app-catalog.json')
  const signaturePath = path.join(fixturesDir, 'host-app-catalog.json.sig')

  writeFileSync(catalogPath, catalogContent, 'utf-8')
  writeFileSync(signaturePath, sign(null, Buffer.from(catalogContent, 'utf-8'), privateKey).toString('base64'), 'utf-8')
  return { catalogPath, signaturePath, publicKeyPath }
}

function createSystemBunRuntimePackFixture(): void {
  const binaryName = process.platform === 'win32' ? 'bun.exe' : 'bun'
  const runtimeSourceRoot = path.join(hostStateDir, 'runtime-pack-sources', 'bun')
  const sourceBinaryPath = path.join(runtimeSourceRoot, binaryName)
  rmSync(runtimeSourceRoot, { recursive: true, force: true })
  mkdirSync(runtimeSourceRoot, { recursive: true })
  copyFileSync(process.execPath, sourceBinaryPath)
  chmodSync(sourceBinaryPath, 0o755)

  const result = packageRuntimePackFixture({
    id: 'bun',
    name: 'Bun',
    sourceRoot: runtimeSourceRoot,
    binary: binaryName,
    errorPrefix: 'Bun runtime pack build failed',
  })
  const bundledBunPath = result.binaryPath && isBunExecutable(result.binaryPath)
    ? result.binaryPath
    : null
  if (!bundledBunPath) {
    throw new Error(`Packaged Bun runtime pack is not executable as Bun: ${result.runtimeRoot ?? runtimeSourceRoot}`)
  }
  console.log(`[${smokeLabel}] using Bun runtime pack for OpenScience: ${process.execPath} -> ${bundledBunPath}`)
}

function createNode24RuntimePackFixture(): void {
  const source = resolveNode24RuntimeSource()
  assertSafeNode24RuntimeRoot(source)
  const binaryRelativePath = normalizeRelativePath(path.relative(source.runtimeRoot, source.nodePath))
  const result = packageRuntimePackFixture({
    id: 'node24',
    name: 'Node.js 24',
    sourceRoot: source.runtimeRoot,
    binary: binaryRelativePath,
    errorPrefix: 'Node 24 runtime pack build failed',
  })

  const runtimeRoot = result.runtimeRoot
  if (!runtimeRoot) {
    throw new Error('Node 24 runtime pack builder did not return runtimeRoot')
  }
  const copiedNodePath = result.binaryPath && isNode24Executable(result.binaryPath)
    ? result.binaryPath
    : resolveCopiedNode24RuntimeBinary(runtimeRoot)
  if (!copiedNodePath) {
    throw new Error(`Packaged Node 24 runtime pack is not executable as Node 24: ${runtimeRoot}`)
  }
  console.log(`[${smokeLabel}] using Node 24 runtime pack for OpenDesign: ${source.nodePath} -> ${copiedNodePath}`)
}

function packageRuntimePackFixture(options: {
  id: string
  name: string
  sourceRoot: string
  binary: string
  errorPrefix: string
}): {
  runtimeRoot?: string
  binaryPath?: string
} {
  try {
    const output = execFileSync('bun', [
      'run',
      'scripts/package-host-app-runtime-pack.ts',
      '--id',
      options.id,
      '--name',
      options.name,
      '--source-root',
      options.sourceRoot,
      '--out-dir',
      path.join(hostStateDir, 'resources'),
      '--binary',
      options.binary,
      '--platform-arch',
      `${process.platform}-${process.arch}`,
    ], {
      cwd: electronDir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    return JSON.parse(output) as {
      runtimeRoot?: string
      binaryPath?: string
    }
  } catch (error) {
    throw new Error(`${options.errorPrefix}\n${formatExecError(error)}`)
  }
}

function createOpenDesignRealCatalogPackage(): unknown {
  return createOpenDesignRealCatalogPackageResult().entry
}

function createOpenDesignRealCatalogPackageResult(): {
  entry: unknown
  catalogPath: string
  packageSizeReportPath: string
} {
  const outDir = path.join(fixturesDir, 'open-design-real-package')
  const args = ['run', 'scripts/package-open-design-host-app.ts', '--out-dir', outDir]
  if (useOpenDesignLinkRuntimeNodeModules) args.push('--link-runtime-node-modules')
  else if (useOpenDesignRuntimeResourcePack) args.push('--externalize-runtime-node-modules')
  if (openDesignRootOverride) args.push('--open-design-root', openDesignRootOverride)

  console.log(`[${smokeLabel}] packaging real OpenDesign host app${formatOpenDesignPackageMode()}`)
  try {
    execFileSync('bun', args, {
      cwd: electronDir,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    throw new Error(`OpenDesign real package build failed\n${formatExecError(error)}`)
  }

  const catalogPath = path.join(outDir, 'host-app-catalog.open-design.json')
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf-8')) as {
    packages?: unknown[]
  }
  const entry = catalog.packages?.find((item) => (
    typeof item === 'object' &&
    item != null &&
    (item as { id?: unknown }).id === 'open-design'
  ))
  if (!entry) throw new Error(`OpenDesign real package catalog entry missing: ${catalogPath}`)
  return {
    entry,
    catalogPath,
    packageSizeReportPath: path.join(outDir, 'open-design-package-size-report.json'),
  }
}

function resolveOpenDesignSourceRoot(): string {
  return path.resolve(openDesignRootOverride ?? path.resolve(electronDir, '../../..', 'open-design'))
}

function formatOpenDesignPackageMode(): string {
  if (useOpenDesignLinkRuntimeNodeModules) return ' (linked pnpm store resource pack)'
  if (useOpenDesignRuntimeResourcePack) return ' (pnpm store resource pack)'
  return ''
}

function createOpenScienceRealCatalogPackage(): unknown {
  return createOpenScienceRealCatalogPackageResult().entry
}

function createOpenScienceRealCatalogPackageResult(): {
  entry: unknown
  catalogPath: string
  packageSizeReportPath: string
} {
  const outDir = path.join(fixturesDir, 'openscience-real-package')
  const args = ['run', 'scripts/package-openscience-host-app.ts', '--out-dir', outDir]
  if (useOpenScienceCompiledRuntime) args.push('--compiled-runtime')
  else if (useOpenScienceRuntimeNodeModules) args.push('--bundle-runtime-node-modules')
  else if (useOpenScienceRuntimeResourcePack) args.push('--externalize-runtime-node-modules')
  else if (!useOpenScienceOnlineInstall) args.push('--bundle-node-modules')
  if (openScienceRootOverride) args.push('--openscience-root', openScienceRootOverride)

  console.log(`[${smokeLabel}] packaging real OpenScience host app (${formatOpenSciencePackageMode()})`)
  try {
    execFileSync('bun', args, {
      cwd: electronDir,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    throw new Error(`OpenScience real package build failed\n${formatExecError(error)}`)
  }

  const catalogPath = path.join(outDir, 'host-app-catalog.openscience.json')
  const catalog = JSON.parse(readFileSync(catalogPath, 'utf-8')) as {
    packages?: unknown[]
  }
  const entry = catalog.packages?.find((item) => (
    typeof item === 'object' &&
    item != null &&
    (item as { id?: unknown }).id === 'openscience'
  ))
  if (!entry) throw new Error(`OpenScience real package catalog entry missing: ${catalogPath}`)
  return {
    entry,
    catalogPath,
    packageSizeReportPath: path.join(outDir, 'openscience-package-size-report.json'),
  }
}

function resolveOpenScienceSourceRoot(): string {
  return path.resolve(openScienceRootOverride ?? path.resolve(electronDir, '../../..', 'openscience'))
}

function resolveReleaseBuildInputs(): Record<string, string> {
  const explicitModelsDevApiSha256 = process.env.PROMA_OPENSCIENCE_MODELS_DEV_API_SHA256?.trim()
  const modelsDevApiJsonInput = explicitModelsDevApiSha256 ? undefined : resolveOpenScienceModelsDevApiJsonInput()
  const generatedModelsSnapshotSha256 = resolveOpenScienceModelsSnapshotSha256()
  return {
    ...(explicitModelsDevApiSha256
      ? { 'openscience.modelsDevApiSha256': explicitModelsDevApiSha256 }
      : {}),
    ...(modelsDevApiJsonInput
      ? { 'openscience.modelsDevApiSha256': modelsDevApiJsonInput.sha256 }
      : {}),
    ...(!explicitModelsDevApiSha256 && !modelsDevApiJsonInput && generatedModelsSnapshotSha256
      ? { 'openscience.modelsSnapshotSha256': generatedModelsSnapshotSha256 }
      : {}),
  }
}

interface OpenScienceModelsDevApiJsonInput {
  sha256: string
}

function resolveOpenScienceModelsDevApiJsonInput(): OpenScienceModelsDevApiJsonInput | undefined {
  const modelsDevApiJsonPath = resolveOpenScienceModelsDevApiJsonPath()
  if (!modelsDevApiJsonPath) return undefined
  const stagedPath = path.join(fixturesDir, 'release-inputs', 'openscience-models-dev-api.json')
  mkdirSync(path.dirname(stagedPath), { recursive: true })
  copyFileSync(modelsDevApiJsonPath, stagedPath)
  const sha256 = sha256File(stagedPath)
  console.log(`[${smokeLabel}] staged OpenScience models.dev API release input: ${path.relative(fixturesDir, stagedPath)} (${sha256})`)
  return { sha256 }
}

function resolveOpenScienceModelsDevApiJsonPath(): string | undefined {
  const override = process.env.PROMA_OPENSCIENCE_MODELS_DEV_API_JSON?.trim()
  const candidates = [
    ...(override ? [override] : []),
    path.join(resolveOpenScienceSourceRoot(), 'backend', 'cli', 'test', 'tool', 'fixtures', 'models-api.json'),
  ]
  return candidates
    .map((candidate) => path.resolve(candidate))
    .find((candidate) => existsSync(candidate) && statSync(candidate).isFile())
}

function resolveOpenScienceModelsSnapshotSha256(): string | undefined {
  const snapshotPath = path.join(resolveOpenScienceSourceRoot(), 'backend', 'cli', 'src', 'provider', 'models-snapshot.ts')
  if (!existsSync(snapshotPath) || !statSync(snapshotPath).isFile()) return undefined
  return sha256File(snapshotPath)
}

function formatOpenSciencePackageMode(): string {
  if (useOpenScienceOnlineInstall) return 'online install'
  if (useOpenScienceCompiledRuntime) return 'compiled runtime'
  if (useOpenScienceRuntimeNodeModules) return 'runtime node_modules closure'
  if (useOpenScienceRuntimeResourcePack) return 'runtime node_modules resource pack'
  return 'bundled node_modules'
}

interface Node24RuntimeSource {
  nodePath: string
  runtimeRoot: string
}

function resolveNode24RuntimeSource(): Node24RuntimeSource {
  const candidates = [
    ...resolveNode24RuntimeSourceCandidates(process.env.PROMA_OPEN_DESIGN_NODE24_PATH),
    ...splitPathList(process.env.PROMA_OPEN_DESIGN_RUNTIME_PATH_PREFIXES)
      .flatMap(resolveNode24RuntimeSourceCandidates),
    ...resolveBundledNode24RuntimeSourceCandidates(),
  ]
  for (const candidate of candidates) {
    if (isNode24Executable(candidate.nodePath)) return candidate
  }

  throw new Error([
    'OpenDesign real-package smoke requires a real Node.js 24 runtime tree.',
    'Set PROMA_OPEN_DESIGN_NODE24_PATH to a Node 24 binary, bin directory, or runtime root.',
    'The smoke packages that tree into hostStateDir/resources/runtimes/node24/<platform-arch> so catalog runtimeDependencies can resolve a Node 24 runtime pack.',
  ].join(' '))
}

function resolveNode24RuntimeSourceCandidates(value: string | undefined): Node24RuntimeSource[] {
  const trimmed = value?.trim()
  if (!trimmed) return []

  const resolved = path.resolve(trimmed)
  try {
    const stats = statSync(resolved)
    if (stats.isFile() && isNodeBinaryName(path.basename(resolved))) {
      const binDir = path.dirname(resolved)
      return [{
        nodePath: resolved,
        runtimeRoot: path.basename(binDir) === 'bin' ? path.dirname(binDir) : binDir,
      }]
    }
    if (stats.isDirectory()) {
      return [
        {
          nodePath: path.join(resolved, getNodeBinaryName()),
          runtimeRoot: path.basename(resolved) === 'bin' ? path.dirname(resolved) : resolved,
        },
        {
          nodePath: path.join(resolved, 'bin', getNodeBinaryName()),
          runtimeRoot: resolved,
        },
      ]
    }
  } catch {
    return []
  }
  return []
}

function resolveBundledNode24RuntimeSourceCandidates(): Node24RuntimeSource[] {
  const nodeBinaryName = getNodeBinaryName()
  const platformArch = `${process.platform}-${process.arch}`
  return [
    path.join(electronDir, 'dist', 'resources'),
    path.join(electronDir, 'resources'),
  ].flatMap((resourcesDir) => {
    const runtimeRoot = path.join(resourcesDir, 'runtimes', 'node24')
    return [
      {
        nodePath: path.join(runtimeRoot, platformArch, 'bin', nodeBinaryName),
        runtimeRoot: path.join(runtimeRoot, platformArch),
      },
      {
        nodePath: path.join(runtimeRoot, 'bin', nodeBinaryName),
        runtimeRoot,
      },
    ]
  })
}

function isNode24Executable(nodePath: string): boolean {
  try {
    const version = execFileSync(nodePath, ['--version'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return /^v?24\./.test(version)
  } catch {
    return false
  }
}

function isBunExecutable(bunPath: string): boolean {
  try {
    const version = execFileSync(bunPath, ['--version'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return /^\d+\.\d+\.\d+/.test(version)
  } catch {
    return false
  }
}

function assertSafeNode24RuntimeRoot(source: Node24RuntimeSource): void {
  const runtimeRoot = path.resolve(source.runtimeRoot)
  const unsafeRoots = new Set([
    path.parse(runtimeRoot).root,
    path.resolve('/usr'),
    path.resolve('/usr/local'),
    path.resolve('/opt'),
    path.resolve('/opt/homebrew'),
  ])
  if (unsafeRoots.has(runtimeRoot)) {
    throw new Error([
      `Refusing to copy broad Node 24 runtime root: ${runtimeRoot}.`,
      `Set PROMA_OPEN_DESIGN_NODE24_PATH to a versioned runtime directory or its bin/node, not a global install prefix.`,
      `Resolved Node binary: ${source.nodePath}`,
    ].join(' '))
  }
}

function resolveCopiedNode24RuntimeBinary(runtimeRoot: string): string | null {
  const binaryName = getNodeBinaryName()
  const candidates = [
    path.join(runtimeRoot, 'bin', binaryName),
    path.join(runtimeRoot, binaryName),
  ]
  return candidates.find((candidate) => isNode24Executable(candidate)) ?? null
}

function splitPathList(value: string | undefined): string[] {
  return value
    ?.split(path.delimiter)
    .map((item) => item.trim())
    .filter(Boolean) ?? []
}

function getNodeBinaryName(): string {
  return process.platform === 'win32' ? 'node.exe' : 'node'
}

function isNodeBinaryName(value: string): boolean {
  return value === getNodeBinaryName()
}

function normalizeRelativePath(value: string): string {
  return value.split(path.sep).join('/')
}

function resolveSmokeLabel(): string {
  if (
    useReleaseHttpCatalog &&
    useRealOpenDesignPackage &&
    useOpenDesignLinkRuntimeNodeModules &&
    useRealOpenSciencePackage &&
    useOpenScienceCompiledRuntime
  ) {
    return 'smoke:host-apps-release-catalog:combined:compiled'
  }
  if (useReleaseHttpCatalog) return 'smoke:host-apps-release-catalog'
  if (
    exerciseUpdateRollback &&
    useRealOpenDesignPackage &&
    useOpenDesignLinkRuntimeNodeModules &&
    useRealOpenSciencePackage &&
    useOpenScienceRuntimeResourcePack
  ) {
    return 'smoke:host-apps-package-start:combined:offline-resource-packs:update-rollback'
  }
  if (exerciseUpdateRollback && useRealOpenDesignPackage) {
    return 'smoke:host-apps-package-start:open-design:update-rollback'
  }
  if (
    useRealOpenDesignPackage &&
    useOpenDesignLinkRuntimeNodeModules &&
    useRealOpenSciencePackage &&
    useOpenScienceRuntimeResourcePack
  ) {
    return 'smoke:host-apps-package-start:combined:offline-resource-packs'
  }
  if (useRealOpenDesignPackage && useRealOpenSciencePackage) return 'smoke:host-apps-package-start:combined'
  if (useRealOpenDesignPackage && useOpenDesignLinkRuntimeNodeModules) return 'smoke:host-apps-package-start:open-design:offline-runtime-pack'
  if (useRealOpenDesignPackage && useOpenDesignRuntimeResourcePack) return 'smoke:host-apps-package-start:open-design:runtime-resource-pack'
  if (useRealOpenDesignPackage) return 'smoke:host-apps-package-start:open-design'
  if (!useRealOpenSciencePackage) return 'smoke:host-apps-install'
  if (useOpenScienceOnlineInstall) return 'smoke:host-apps-package-start:openscience:online-install'
  if (useOpenScienceCompiledRuntime) return 'smoke:host-apps-package-start:openscience:compiled-runtime'
  if (useOpenScienceRuntimeNodeModules) return 'smoke:host-apps-package-start:openscience:runtime-node-modules'
  if (useOpenScienceRuntimeResourcePack) return 'smoke:host-apps-package-start:openscience:runtime-resource-pack'
  return 'smoke:host-apps-package-start:openscience'
}

interface ResourcePackArchiveFixture {
  id: string
  name: string
  version: string
  archivePath: string
  sha256: string
  sizeBytes: number
  resourceDirectoryName: string
  manifestFileName: string
}

function createCatalogPackage(
  id: 'open-design' | 'openscience',
  archive: HostAppModuleArchiveFixture,
  resourcePack?: ResourcePackArchiveFixture,
): unknown {
  return {
    id,
    installation: {
      source: 'downloadable',
      installHint: `${id} fixture package for Host Apps install smoke.`,
      downloadUrl: pathToFileURL(archive.archivePath).toString(),
      archiveType: 'zip',
      sha256: archive.sha256,
      sizeBytes: archive.sizeBytes,
      expectedRootMarkers: archive.expectedRootMarkers,
      packageManifestPath: archive.packageManifestPath,
      runtimeManifestPath: archive.runtimeManifestPath,
      resourceDependencies: resourcePack
        ? [
            {
              id: resourcePack.id,
              name: resourcePack.name,
              version: `>=${resourcePack.version}`,
              required: true,
              delivery: 'resource-pack',
              downloadUrl: pathToFileURL(resourcePack.archivePath).toString(),
              archiveType: 'zip',
              sha256: resourcePack.sha256,
              sizeBytes: resourcePack.sizeBytes,
              resourceDirectoryName: resourcePack.resourceDirectoryName,
              manifestFileName: resourcePack.manifestFileName,
            },
          ]
        : undefined,
    },
  }
}

function createOpenScienceSkillsResourcePackFixture(): ResourcePackArchiveFixture {
  const id = 'openscience-skills'
  const version = '1.0.0'
  const resourceDirectoryName = id
  const manifestFileName = 'RESOURCE_PACK_MANIFEST.json'
  const zip = new AdmZip()

  zip.addFile(`${resourceDirectoryName}/${manifestFileName}`, Buffer.from(JSON.stringify({
    schemaVersion: 'host-app-resource-pack-v0',
    id,
    version,
  }, null, 2), 'utf-8'))
  zip.addFile(`${resourceDirectoryName}/skills/SMOKE_SKILL.md`, Buffer.from('# OpenScience smoke skill\n', 'utf-8'))

  const archivePath = path.join(fixturesDir, `${id}.zip`)
  zip.writeZip(archivePath)

  return {
    id,
    name: 'OpenScience skills',
    version,
    archivePath,
    sha256: sha256File(archivePath),
    sizeBytes: statSync(archivePath).size,
    resourceDirectoryName,
    manifestFileName,
  }
}

function assertInstalledFixture(id: 'open-design' | 'openscience'): void {
  const installedPackage = path.join(simulatorRoot, 'vendor', id, 'package.json')
  if (!existsSync(installedPackage)) {
    throw new Error(`Installed fixture package is missing: ${installedPackage}`)
  }
  if (id === 'open-design') assertOpenDesignRequiredArtifactsInstalled()
}

function assertOpenDesignRealPackageInstalled(): void {
  const installedRoot = path.join(simulatorRoot, 'vendor', 'open-design')
  const requiredPaths = [
    'SIMULATOR_MODULE_PACKAGE.json',
    'SIMULATOR_RUNTIME_MANIFEST.json',
    'SIMULATOR_DEPENDENCY_MATERIALIZATION.json',
    'apps/packaged/dist/headless.mjs',
    'apps/web/.next',
    'apps/daemon/bin/od.mjs',
    'node_modules',
  ]
  const missing = requiredPaths.filter((relativePath) => !existsSync(path.join(installedRoot, relativePath)))
  if (missing.length > 0) {
    throw new Error(`OpenDesign real package install is missing expected paths: ${missing.join(', ')}`)
  }
  if (useOpenDesignRuntimeResourcePack) assertOpenDesignRuntimeResourcePackInstalled(installedRoot)
}

function assertOpenDesignRuntimeResourcePackInstalled(installedRoot: string): void {
  const resourceRoot = path.join(
    hostStateDir,
    'resources',
    'resource-packs',
    'open-design-runtime-node-modules',
  )
  const mountedStore = path.join(installedRoot, 'node_modules', '.pnpm')
  const expectedStore = path.join(resourceRoot, 'node_modules', '.pnpm')
  const recordPath = path.join(hostStateDir, 'resource-pack-install-state', 'open-design-runtime-node-modules.json')
  if (!existsSync(recordPath)) {
    throw new Error(`OpenDesign runtime resource pack installed-state is missing: ${recordPath}`)
  }
  if (!existsSync(expectedStore)) {
    throw new Error(`OpenDesign runtime resource pack store is missing: ${expectedStore}`)
  }
  if (!existsSync(mountedStore)) {
    throw new Error(`OpenDesign installed runtime mount is missing: ${mountedStore}`)
  }
  if (realpathSync(mountedStore) !== realpathSync(expectedStore)) {
    throw new Error(`OpenDesign installed runtime mount points to the wrong store: ${mountedStore}`)
  }

  const runtimeManifest = JSON.parse(readFileSync(path.join(installedRoot, 'SIMULATOR_RUNTIME_MANIFEST.json'), 'utf-8')) as {
    dependencyMaterialization?: {
      nodeModulesBundled?: boolean
      pnpmVirtualStoreProvidedByResourcePack?: boolean
      pnpmVirtualStoreResourcePackId?: string
      packageSymlinksProvided?: boolean
    }
  }
  if (
    runtimeManifest.dependencyMaterialization?.pnpmVirtualStoreProvidedByResourcePack !== true ||
    runtimeManifest.dependencyMaterialization?.pnpmVirtualStoreResourcePackId !== 'open-design-runtime-node-modules'
  ) {
    throw new Error(`OpenDesign runtime resource-pack manifest metadata is invalid: ${JSON.stringify(runtimeManifest.dependencyMaterialization)}`)
  }
  if (useOpenDesignLinkRuntimeNodeModules && (
    runtimeManifest.dependencyMaterialization?.nodeModulesBundled !== true ||
    runtimeManifest.dependencyMaterialization?.packageSymlinksProvided !== true
  )) {
    throw new Error(`OpenDesign offline runtime-pack manifest metadata is invalid: ${JSON.stringify(runtimeManifest.dependencyMaterialization)}`)
  }
}

function assertOpenScienceResourcePackInstalled(): void {
  const skillPath = path.join(
    hostStateDir,
    'resources',
    'resource-packs',
    'openscience-skills',
    'skills',
    'SMOKE_SKILL.md',
  )
  if (!existsSync(skillPath)) {
    throw new Error(`OpenScience resource pack skill is missing: ${skillPath}`)
  }

  const recordPath = path.join(hostStateDir, 'resource-pack-install-state', 'openscience-skills.json')
  if (!existsSync(recordPath)) {
    throw new Error(`OpenScience resource pack installed-state is missing: ${recordPath}`)
  }

  const record = JSON.parse(readFileSync(recordPath, 'utf-8')) as { id?: string; version?: string; resourceRoot?: string }
  if (record.id !== 'openscience-skills' || record.version !== '1.0.0') {
    throw new Error(`OpenScience resource pack installed-state is invalid: ${JSON.stringify(record)}`)
  }
}

function assertOpenScienceRealPackageInstalled(): void {
  const installedRoot = path.join(simulatorRoot, 'vendor', 'openscience')
  const requiredPaths = useOpenScienceCompiledRuntime
    ? [
        'SIMULATOR_MODULE_PACKAGE.json',
        'SIMULATOR_RUNTIME_MANIFEST.json',
        'backend/cli/bin/openscience',
        'backend/cli/skills',
      ]
    : [
        'SIMULATOR_MODULE_PACKAGE.json',
        'SIMULATOR_RUNTIME_MANIFEST.json',
        'SIMULATOR_DEPENDENCY_MATERIALIZATION.json',
        'backend/cli/src/index.ts',
        'frontend/workspace/dist/index.html',
        'node_modules',
      ]
  const missing = requiredPaths.filter((relativePath) => !existsSync(path.join(installedRoot, relativePath)))
  if (missing.length > 0) {
    throw new Error(`OpenScience real package install is missing expected paths: ${missing.join(', ')}`)
  }
  if (useOpenScienceCompiledRuntime) {
    const executablePath = path.join(installedRoot, 'backend/cli/bin/openscience')
    if (process.platform !== 'win32' && (statSync(executablePath).mode & 0o111) === 0) {
      throw new Error(`OpenScience compiled binary is not executable after install: ${executablePath}`)
    }
    const runtimeManifest = JSON.parse(readFileSync(path.join(installedRoot, 'SIMULATOR_RUNTIME_MANIFEST.json'), 'utf-8')) as {
      dependencyMode?: string
      runtime?: {
        command?: string[]
      }
    }
    if (runtimeManifest.dependencyMode !== 'compiled-binary') {
      throw new Error(`OpenScience compiled package dependencyMode is invalid: ${String(runtimeManifest.dependencyMode)}`)
    }
    if (runtimeManifest.runtime?.command?.[0] !== './backend/cli/bin/openscience') {
      throw new Error(`OpenScience compiled package runtime command is invalid: ${JSON.stringify(runtimeManifest.runtime?.command)}`)
    }
  }
  if (useOpenScienceRuntimeResourcePack) assertOpenScienceRuntimeResourcePackInstalled(installedRoot)
}

function assertOpenScienceRuntimeResourcePackInstalled(installedRoot: string): void {
  const resourceRoot = path.join(
    hostStateDir,
    'resources',
    'resource-packs',
    'openscience-runtime-node-modules',
  )
  const mountedStore = path.join(installedRoot, 'node_modules', '.bun')
  const expectedStore = path.join(resourceRoot, 'node_modules', '.bun')
  const recordPath = path.join(hostStateDir, 'resource-pack-install-state', 'openscience-runtime-node-modules.json')
  if (!existsSync(recordPath)) {
    throw new Error(`OpenScience runtime resource pack installed-state is missing: ${recordPath}`)
  }
  if (!existsSync(expectedStore)) {
    throw new Error(`OpenScience runtime resource pack store is missing: ${expectedStore}`)
  }
  if (!existsSync(mountedStore)) {
    throw new Error(`OpenScience installed runtime mount is missing: ${mountedStore}`)
  }
  if (realpathSync(mountedStore) !== realpathSync(expectedStore)) {
    throw new Error(`OpenScience installed runtime mount points to the wrong store: ${mountedStore}`)
  }
  const runtimeManifest = JSON.parse(readFileSync(path.join(installedRoot, 'SIMULATOR_RUNTIME_MANIFEST.json'), 'utf-8')) as {
    dependencyMode?: string
    dependencyMaterialization?: {
      nodeModulesProvidedByResourcePack?: boolean
      nodeModulesResourcePackId?: string
    }
  }
  if (
    runtimeManifest.dependencyMode !== 'resource-pack-runtime-node-modules' ||
    runtimeManifest.dependencyMaterialization?.nodeModulesProvidedByResourcePack !== true ||
    runtimeManifest.dependencyMaterialization?.nodeModulesResourcePackId !== 'openscience-runtime-node-modules'
  ) {
    throw new Error(`OpenScience runtime resource-pack manifest metadata is invalid: ${JSON.stringify(runtimeManifest.dependencyMaterialization)}`)
  }
}

function assertOpenDesignRequiredArtifactsInstalled(): void {
  const missingArtifacts = HOST_APP_FIXTURE_REQUIRED_ARTIFACTS.filter((artifact) => (
    !existsSync(path.join(simulatorRoot, 'vendor', 'open-design', artifact))
  ))
  if (missingArtifacts.length > 0) {
    throw new Error(`Installed OpenDesign fixture is missing required artifacts: ${missingArtifacts.join(', ')}`)
  }
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function startProcess(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): ChildProcessWithoutNullStreams {
  const child = spawn(command, args, {
    cwd: electronDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  captureOutput(child)
  return child
}

function captureOutput(child: ChildProcessWithoutNullStreams): void {
  const append = (chunk: Buffer | string) => {
    const next = `${outputTails.get(child) ?? ''}${chunk.toString()}`
    outputTails.set(child, next.slice(-20_000))
  }
  child.stdout.on('data', append)
  child.stderr.on('data', append)
}

function printTail(label: string, child?: ChildProcessWithoutNullStreams): void {
  if (!child) return
  const tail = outputTails.get(child)?.trim()
  if (tail) console.error(`[${smokeLabel}] ${label} output tail:\n${tail}`)
}

function printHostAppLogTail(appId: 'open-design' | 'openscience'): void {
  const logPaths = [
    path.join(hostStateDir, 'logs', appId, 'latest.log'),
    ...findHostAppNestedLogPaths(appId),
  ]
  for (const logPath of logPaths) {
    if (!existsSync(logPath)) continue
    const tail = readFileSync(logPath, 'utf-8').slice(-12_000).trim()
    if (tail) console.error(`[${smokeLabel}] ${appId} log tail (${logPath}):\n${tail}`)
  }
}

function findHostAppNestedLogPaths(appId: 'open-design' | 'openscience'): string[] {
  const roots = [
    path.join(hostStateDir, appId),
    path.join(simulatorRoot, 'vendor', appId),
  ]
  const matches: string[] = []
  for (const root of roots) {
    findLogFiles(root, matches, 5)
  }
  return matches
}

function findLogFiles(root: string, matches: string[], maxDepth: number): void {
  if (maxDepth < 0 || !existsSync(root)) return
  let entries: import('node:fs').Dirent[]
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const entryPath = path.join(root, entry.name)
    if (entry.isFile() && entry.name.endsWith('.log')) {
      matches.push(entryPath)
      continue
    }
    if (entry.isDirectory()) {
      findLogFiles(entryPath, matches, maxDepth - 1)
    }
  }
}

function readArgValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag)
  if (index < 0) return undefined
  const value = process.argv[index + 1]
  if (!value || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`)
  }
  return value
}

function formatExecError(error: unknown): string {
  if (!error || typeof error !== 'object') return String(error)
  const value = error as {
    message?: unknown
    stdout?: unknown
    stderr?: unknown
  }
  const message = typeof value.message === 'string' ? value.message : ''
  const stdout = Buffer.isBuffer(value.stdout) ? value.stdout.toString('utf-8').trim() : ''
  const stderr = Buffer.isBuffer(value.stderr) ? value.stderr.toString('utf-8').trim() : ''
  return [message, stdout, stderr].filter(Boolean).join('\n')
}

async function waitForHttp(
  url: string,
  didExit: () => boolean,
  label: string,
  timeoutMs = 30_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (didExit()) throw new Error(`${label} exited before becoming ready`)
    try {
      const response = await fetchWithTimeout(url, 2000)
      if (response.ok) return
    } catch {
      // not ready yet
    }
    await sleep(250)
  }
  throw new Error(`${label} did not become ready within ${timeoutMs}ms`)
}

async function waitForPromaTarget(
  port: number,
  didExit: () => boolean,
  timeoutMs = 45_000,
): Promise<{ webSocketDebuggerUrl: string }> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (didExit()) throw new Error('Electron exited before exposing a Proma renderer target')
    try {
      const targets = await fetchWithTimeout(`http://127.0.0.1:${port}/json/list`, 2000).then((response) => response.json()) as Array<{
        type: string
        url: string
        webSocketDebuggerUrl?: string
      }>
      const target = targets.find((item) => (
        item.type === 'page' &&
        item.url === `http://localhost:${vitePort}/` &&
        item.webSocketDebuggerUrl
      ))
      if (target?.webSocketDebuggerUrl) return { webSocketDebuggerUrl: target.webSocketDebuggerUrl }
    } catch {
      // CDP not ready yet
    }
    await sleep(250)
  }
  throw new Error(`Proma renderer target was not available on CDP port ${port}`)
}

async function runCdpInstallSmoke(webSocketDebuggerUrl: string): Promise<{ list: string }> {
  const ws = new WebSocket(webSocketDebuggerUrl)
  let nextId = 1
  const pending = new Map<number, {
    resolve: (value: unknown) => void
    reject: (error: Error) => void
  }>()

  ws.addEventListener('message', (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number
      result?: unknown
      error?: unknown
    }
    if (message.id == null) return
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)))
    else entry.resolve(message.result)
  })

  await new Promise<void>((resolveOpen, rejectOpen) => {
    ws.addEventListener('open', () => resolveOpen(), { once: true })
    ws.addEventListener('error', () => rejectOpen(new Error('CDP websocket failed to open')), { once: true })
  })

  const call = (method: string, params: Record<string, unknown> = {}) => {
    const id = nextId++
    const promise = new Promise<unknown>((resolveCall, rejectCall) => {
      pending.set(id, { resolve: resolveCall, reject: rejectCall })
    })
    ws.send(JSON.stringify({ id, method, params }))
    return promise
  }

  const evaluate = async (expression: string, awaitPromise = false) => {
    const response = await call('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
    }) as {
      result?: { value?: unknown }
      exceptionDetails?: { text?: string }
    }
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.text ?? 'Runtime.evaluate failed')
    }
    return response.result?.value
  }

  await call('Runtime.enable')
  await call('Page.enable')
  await waitForHostAppsView(evaluate)

  await assertInitialDownloadableState(evaluate)
  if (useRealOpenDesignPackage || useRealOpenSciencePackage) {
    const expectedList = ['proma:active:available']
    if (useRealOpenDesignPackage) {
      await selectHostAppCard(evaluate, 'open-design')
      await installFromApi(evaluate, 'open-design', { timeoutMs: 600_000 })
      if (useOpenDesignRuntimeResourcePack) {
        await assertOpenDesignRuntimeResourcePackStatus(evaluate)
      }
      if (exerciseUpdateRollback) {
        await exerciseUpdateRollbackFromCard(evaluate, 'open-design')
        assertOpenDesignRealPackageInstalled()
        await selectHostAppCard(evaluate, 'open-design')
      }
      await startFromCard(evaluate, 'open-design', {
        expectedProfile: 'packaged-headless',
        assertFixtureMarker: false,
      })
      await assertOpenDesignRuntimeHealth(evaluate)
      await assertHostAppStageFrame(evaluate, 'open-design')
      await waitForWorkspaceIframeFill(evaluate, 'open-design', 'OpenDesign', { logPrefix: '[smoke:host-apps-install]' })
      await stopFromUi(evaluate, 'open-design')
      await selectHostAppCard(evaluate, 'open-design')
      expectedList.push('open-design:stopped:available')
    }

    if (useRealOpenSciencePackage) {
      await selectHostAppCard(evaluate, 'openscience')
      await installFromApi(evaluate, 'openscience', { timeoutMs: 600_000 })
      if (useOpenScienceRuntimeResourcePack) {
        await assertOpenScienceRuntimeResourcePackStatus(evaluate)
      } else {
        await assertOpenScienceBundledResourceStatus(evaluate)
      }
      await startFromCard(evaluate, 'openscience', {
        expectedProfile: 'cli-serve',
        assertFixtureMarker: false,
      })
      await assertOpenScienceRuntimeHealth(evaluate)
      await assertHostAppStageFrame(evaluate, 'openscience')
      await waitForWorkspaceIframeFill(evaluate, 'openscience', 'OpenScience', { logPrefix: '[smoke:host-apps-install]' })
      await stopFromUi(evaluate, 'openscience')
      await selectHostAppCard(evaluate, 'openscience')
      expectedList.push('openscience:stopped:available')
    }

    const list = await readHostAppList(evaluate, expectedList)
    await closeWebSocket(ws)
    return { list }
  }

  await installFromCard(evaluate, 'open-design')
  await updateFromCard(evaluate, 'open-design')
  await rollbackFromCard(evaluate, 'open-design')
  await installFromCard(evaluate, 'openscience')
  await assertOpenScienceResourcePackStatus(evaluate)
  await startInstalledRuntime(evaluate, 'open-design')
  await startInstalledRuntime(evaluate, 'openscience')
  await stopInstalledRuntime(evaluate, 'open-design')
  await stopInstalledRuntime(evaluate, 'openscience')
  await selectHostAppCard(evaluate, 'open-design')
  await selectHostAppCard(evaluate, 'openscience')

  const list = await readHostAppList(evaluate, [
    'proma:active:available',
    'open-design:stopped:available',
    'openscience:stopped:available',
  ])
  await closeWebSocket(ws)
  return { list }
}

async function waitForHostAppsView(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const readyState = await evaluate('document.readyState')
    const hasApi = await evaluate('Boolean(window.electronAPI && window.electronAPI.listHostApps && window.electronAPI.installHostApp)')
    const hasButton = await evaluate('Boolean(document.querySelector("button[aria-label=\\"工作区模块\\"]"))')
    if (readyState === 'complete' && hasApi === true && hasButton === true) break
    if (readyState === 'complete' && hasApi === true) {
      await dismissFirstRunOnboarding(evaluate)
    }
    if (attempt === 79) throw new Error(`renderer not ready: readyState=${String(readyState)} hasApi=${String(hasApi)} hasButton=${String(hasButton)}`)
    await sleep(250)
  }

  await evaluate('document.querySelector("button[aria-label=\\"工作区模块\\"]").click()')
  await sleep(700)
  const hasView = await evaluate(`document.body.innerText.includes('工作区模块') && document.body.innerText.includes('OpenDesign') && document.body.innerText.includes('OpenScience')`)
  if (hasView !== true) throw new Error('Host Apps view did not render install smoke labels')
}

async function dismissFirstRunOnboarding(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
): Promise<void> {
  const clicked = await evaluate(`(() => {
    if (!document.body.innerText.includes('欢迎使用 Proma')) return false
    const button = Array.from(document.querySelectorAll('button'))
      .find((item) => item.innerText.trim() === '开始使用')
    if (!button) return false
    button.click()
    return true
  })()`)
  if (clicked === true) await sleep(500)
}

async function assertInitialDownloadableState(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
): Promise<void> {
  let lastState: Record<string, string> | null = null
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const state = await evaluate(`window.electronAPI.listHostApps().then((result) => Object.fromEntries(
      result.apps.map((app) => [app.id, app.installation?.state + ':' + app.installation?.source])
    ))`, true) as Record<string, string>
    lastState = state
    if (state['open-design'] === 'not-installed:downloadable' && state.openscience === 'not-installed:downloadable') return
    await sleep(250)
  }
  throw new Error(`Unexpected initial downloadable state: ${JSON.stringify(lastState)}`)
}

async function installFromCard(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: 'open-design' | 'openscience',
  options: {
    timeoutMs?: number
  } = {},
): Promise<void> {
  await selectHostAppCard(evaluate, appId)
  const clickResult = await evaluate(`(() => {
    const card = document.querySelector(${JSON.stringify(`[data-host-app-card="${appId}"]`)})
    if (!card) return 'missing-card'
    const installButton = Array.from(card.querySelectorAll('button'))
      .find((button) => button.innerText.includes('安装'))
    if (!installButton) return 'missing-install-button'
    if (installButton.disabled) return 'disabled-install-button'
    installButton.click()
    return 'clicked'
  })()`)
  if (clickResult !== 'clicked') throw new Error(`Could not click install for ${appId}: ${String(clickResult)}`)
  await waitForInstalled(evaluate, appId, options.timeoutMs)
}

async function installFromApi(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: 'open-design' | 'openscience',
  options: {
    timeoutMs: number
  },
): Promise<void> {
  const result = await evaluate(`Promise.race([
    window.electronAPI.installHostApp(${JSON.stringify(appId)}).then((result) => ({
      ok: result.ok,
      error: result.error,
      app: result.app ? {
        id: result.app.id,
        status: result.app.status,
        installationState: result.app.installation?.state,
        installationSource: result.app.installation?.source,
        lastError: result.app.lastError,
      } : null,
    })),
    new Promise((resolve) => setTimeout(() => resolve({ ok: false, timeout: true }), ${JSON.stringify(options.timeoutMs)})),
  ])`, true) as {
    ok?: boolean
    timeout?: boolean
    error?: unknown
    app?: unknown
  }

  if (result.timeout) {
    throw new Error(`Host App install timed out: ${appId}`)
  }
  if (result.ok !== true) {
    throw new Error(`Host App install failed: ${appId} => ${JSON.stringify(result)}`)
  }
  await waitForInstalled(evaluate, appId, 10_000)
}

async function updateFromCard(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: 'open-design' | 'openscience',
  options: {
    timeoutMs?: number
  } = {},
): Promise<void> {
  await selectHostAppCard(evaluate, appId)
  const clickResult = await waitAndClickHostAppActionButton(
    evaluate,
    appId,
    'update',
    '重新安装',
    options.timeoutMs ?? 30_000,
  )
  if (clickResult !== 'clicked') throw new Error(`Could not click update for ${appId}: ${String(clickResult)}`)
  await waitForRollbackAvailability(evaluate, appId, true, options.timeoutMs)
  await waitForCardAction(evaluate, appId, 'rollback', true)
}

async function rollbackFromCard(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: 'open-design' | 'openscience',
  options: {
    timeoutMs?: number
  } = {},
): Promise<void> {
  await selectHostAppCard(evaluate, appId)
  const clickResult = await waitAndClickHostAppActionButton(
    evaluate,
    appId,
    'rollback',
    '回滚',
    options.timeoutMs ?? 30_000,
  )
  if (clickResult !== 'clicked') throw new Error(`Could not click rollback for ${appId}: ${String(clickResult)}`)
  await waitForRollbackAvailability(evaluate, appId, false, options.timeoutMs)
  await waitForCardAction(evaluate, appId, 'rollback', false)
}

async function exerciseUpdateRollbackFromCard(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: 'open-design' | 'openscience',
): Promise<void> {
  console.log(`[${smokeLabel}] exercising real package update/rollback for ${appId}`)
  await updateFromCard(evaluate, appId, { timeoutMs: 600_000 })
  await rollbackFromCard(evaluate, appId, { timeoutMs: 600_000 })
}

async function startFromCard(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: 'open-design' | 'openscience',
  options: {
    expectedProfile?: string
    assertFixtureMarker?: boolean
  } = {},
): Promise<void> {
  await selectHostAppCard(evaluate, appId)
  const clickResult = await waitAndClickHostAppActionButton(evaluate, appId, 'start', '启动', 30_000)
  if (clickResult !== 'clicked') throw new Error(`Could not click start for ${appId}: ${String(clickResult)}`)
  await waitForHostAppStatus(evaluate, appId, 'running', options.expectedProfile ?? 'standalone-fixture')
  if (options.assertFixtureMarker !== false) await waitForRuntimeMarker(appId)
}

async function startInstalledRuntime(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: 'open-design' | 'openscience',
  options: {
    expectedProfile?: string
    assertFixtureMarker?: boolean
  } = {},
): Promise<void> {
  const result = await evaluate(`window.electronAPI.startHostApp({ id: ${JSON.stringify(appId)} }).then((result) => ({
    ok: result.ok,
    status: result.app?.status,
    error: result.error?.code,
    details: result.error?.details,
  }))`, true) as {
    ok?: boolean
    status?: string
    error?: string
    details?: string
  }

  if (result.ok !== true) {
    throw new Error(`Host App fixture failed to start: ${appId} => ${JSON.stringify(result)}`)
  }

  await waitForHostAppStatus(evaluate, appId, 'running', options.expectedProfile ?? 'standalone-fixture')
  if (options.assertFixtureMarker !== false) await waitForRuntimeMarker(appId)
}

async function stopFromUi(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: 'open-design' | 'openscience',
): Promise<void> {
  const clickResult = await waitAndClickHostAppActionButton(evaluate, appId, 'stop', '停止', 30_000)
  if (clickResult !== 'clicked') throw new Error(`Could not click stop for ${appId}: ${String(clickResult)}`)
  await waitForHostAppStatus(evaluate, appId, 'stopped')
  await waitForCatalogView(evaluate)
}

async function stopInstalledRuntime(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: 'open-design' | 'openscience',
): Promise<void> {
  const result = await evaluate(`window.electronAPI.stopHostApp({ id: ${JSON.stringify(appId)} }).then((result) => ({
    ok: result.ok,
    status: result.app?.status,
    error: result.error?.code,
  }))`, true) as {
    ok?: boolean
    status?: string
    error?: string
  }

  if (result.ok !== true) {
    throw new Error(`Host App fixture failed to stop: ${appId} => ${JSON.stringify(result)}`)
  }

  await waitForHostAppStatus(evaluate, appId, 'stopped')
}

async function waitForHostAppStatus(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: 'open-design' | 'openscience',
  status: 'running' | 'stopped',
  expectedProfile?: string,
): Promise<void> {
  let lastState: unknown = null
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const snapshot = await evaluate(`window.electronAPI.listHostApps().then((result) => {
      const app = result.apps.find((item) => item.id === ${JSON.stringify(appId)})
      return app ? {
        state: app.status + ':' + app.installation?.state + ':' + app.manifest?.adapter?.profile,
        lastError: app.lastError,
        logPath: app.runtime?.logPath,
        url: app.runtime?.url,
      } : { state: 'missing' }
    })`, true)
    lastState = snapshot
    const state = typeof snapshot === 'object' && snapshot != null && 'state' in snapshot
      ? String((snapshot as { state?: unknown }).state)
      : String(snapshot)
    if (
      (
        (expectedProfile ? state.startsWith(`${status}:available:${expectedProfile}`) : state.startsWith(`${status}:available:`)) ||
        (status === 'stopped' && state.startsWith('stopped:available:'))
      )
    ) {
      return
    }
    if (attempt === 79) {
      const logPath = typeof lastState === 'object' && lastState != null && 'logPath' in lastState
        ? (lastState as { logPath?: unknown }).logPath
        : undefined
      const logTail = typeof logPath === 'string' && existsSync(logPath)
        ? readFileSync(logPath, 'utf-8').slice(-8000)
        : undefined
      throw new Error(`Host App fixture did not reach ${status}: ${appId} => ${JSON.stringify({
        state: lastState,
        logTail,
      })}`)
    }
    await sleep(250)
  }
}

async function waitForRuntimeMarker(appId: 'open-design' | 'openscience'): Promise<void> {
  const markerPath = path.join(hostStateDir, `${appId}-fixture-runtime.txt`)
  const expectedCwd = realpathSync(path.join(simulatorRoot, 'vendor', appId))

  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (existsSync(markerPath)) {
      const actualCwd = readFileSync(markerPath, 'utf-8').trim()
      if (actualCwd !== expectedCwd) {
        throw new Error(`Host App fixture started with wrong cwd: ${appId} => ${actualCwd}, expected ${expectedCwd}`)
      }
      return
    }
    await sleep(250)
  }

  throw new Error(`Host App fixture runtime marker was not written: ${markerPath}`)
}

async function waitForInstalled(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: 'open-design' | 'openscience',
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastState: unknown = null
  while (Date.now() < deadline) {
    const snapshot = await evaluate(`window.electronAPI.listHostApps().then((result) => {
      const app = result.apps.find((item) => item.id === ${JSON.stringify(appId)})
      const card = document.querySelector(${JSON.stringify(`[data-host-app-card="${appId}"]`)})
      return app ? {
        state: app.status + ':' + app.installation?.state + ':' + app.installation?.source,
        errorCode: app.lastError?.code,
        errorMessage: app.lastError?.message,
        errorDetails: app.lastError?.details,
        installMessage: app.installation?.message,
        cardText: card?.textContent,
      } : { state: 'missing' }
    })`, true)
    lastState = snapshot
    if (isInstallSnapshot(snapshot) && snapshot.state === 'stopped:available:downloadable') return
    if (isInstallSnapshot(snapshot) && snapshot.errorCode && snapshot.errorCode !== 'HOST_APP_NOT_INSTALLED') {
      throw new Error(`Host App install failed: ${appId} => ${JSON.stringify(snapshot)}`)
    }
    await sleep(250)
  }
  throw new Error(`Host App did not install: ${appId} => ${JSON.stringify(lastState)}`)
}

function isInstallSnapshot(value: unknown): value is {
  state: string
  errorCode?: string
  errorMessage?: string
  errorDetails?: string
  installMessage?: string
  cardText?: string
} {
  return Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as { state?: unknown }).state === 'string'
}

async function assertOpenScienceResourcePackStatus(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const state = await evaluate(`window.electronAPI.listHostApps().then((result) => {
      const app = result.apps.find((item) => item.id === 'openscience')
      const status = app?.installation?.resourceDependencyStatuses?.[0]
      if (!status) return 'missing-resource-status'
      return [
        status.id,
        String(status.available),
        status.installedVersion ?? '',
        status.resourceRoot?.includes('/resource-packs/openscience-skills') ? 'root-ok' : 'root-missing',
      ].join(':')
    })`, true)

    if (state === 'openscience-skills:true:1.0.0:root-ok') break
    if (attempt === 79) {
      throw new Error(`OpenScience resource pack status did not become available: ${String(state)}`)
    }
    await sleep(250)
  }

  await selectHostAppCard(evaluate, 'openscience')
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const hasLabel = await evaluate(`(() => {
      const card = document.querySelector('[data-host-app-card="openscience"]')
      return Boolean(card?.textContent?.includes('资源包 1/1'))
    })()`)
    if (hasLabel === true) return
    if (attempt === 79) throw new Error('OpenScience resource pack UI label did not render')
    await sleep(250)
  }
}

async function assertOpenScienceBundledResourceStatus(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const state = await evaluate(`window.electronAPI.listHostApps().then((result) => {
      const app = result.apps.find((item) => item.id === 'openscience')
      const statuses = app?.installation?.resourceDependencyStatuses ?? []
      return statuses
        .map((status) => [status.id, status.delivery, String(status.available)].join(':'))
        .sort()
        .join(',')
    })`, true)

    if (state === 'openscience-skills:bundled:true,openscience-workspace-web:bundled:true') break
    if (attempt === 79) {
      throw new Error(`OpenScience bundled resource status did not become available: ${String(state)}`)
    }
    await sleep(250)
  }

  await selectHostAppCard(evaluate, 'openscience')
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const hasLabel = await evaluate(`(() => {
      const card = document.querySelector('[data-host-app-card="openscience"]')
      return Boolean(card?.textContent?.includes('资源包 2/2'))
    })()`)
    if (hasLabel === true) return
    if (attempt === 79) throw new Error('OpenScience bundled resource UI label did not render')
    await sleep(250)
  }
}

async function assertOpenDesignRuntimeResourcePackStatus(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const state = await evaluate(`window.electronAPI.listHostApps().then((result) => {
      const app = result.apps.find((item) => item.id === 'open-design')
      const statuses = app?.installation?.resourceDependencyStatuses ?? []
      return statuses
        .map((status) => [
          status.id,
          status.delivery,
          String(status.available),
          status.resourceRoot?.includes('/resource-packs/open-design-runtime-node-modules') ? 'runtime-root-ok' : '',
        ].filter(Boolean).join(':'))
        .sort()
        .join(',')
    })`, true)

    if (state === [
      'open-design-resources:bundled:true',
      'open-design-runtime-node-modules:resource-pack:true:runtime-root-ok',
    ].sort().join(',')) break
    if (attempt === 79) {
      throw new Error(`OpenDesign runtime resource pack status did not become available: ${String(state)}`)
    }
    await sleep(250)
  }
}

async function assertOpenScienceRuntimeResourcePackStatus(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const state = await evaluate(`window.electronAPI.listHostApps().then((result) => {
      const app = result.apps.find((item) => item.id === 'openscience')
      const statuses = app?.installation?.resourceDependencyStatuses ?? []
      return statuses
        .map((status) => [
          status.id,
          status.delivery,
          String(status.available),
          status.resourceRoot?.includes('/resource-packs/openscience-runtime-node-modules') ? 'runtime-root-ok' : '',
        ].filter(Boolean).join(':'))
        .sort()
        .join(',')
    })`, true)

    if (state === [
      'openscience-runtime-node-modules:resource-pack:true:runtime-root-ok',
      'openscience-skills:bundled:true',
      'openscience-workspace-web:bundled:true',
    ].sort().join(',')) break
    if (attempt === 79) {
      throw new Error(`OpenScience runtime resource pack status did not become available: ${String(state)}`)
    }
    await sleep(250)
  }

  await selectHostAppCard(evaluate, 'openscience')
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const hasLabel = await evaluate(`(() => {
      const card = document.querySelector('[data-host-app-card="openscience"]')
      return Boolean(card?.textContent?.includes('资源包 3/3'))
    })()`)
    if (hasLabel === true) return
    if (attempt === 79) throw new Error('OpenScience runtime resource pack UI label did not render')
    await sleep(250)
  }
}

async function assertHostAppStageFrame(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: 'open-design' | 'openscience',
): Promise<void> {
  let lastState: unknown = null
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const state = await evaluate(`(async () => {
      const normalizeUrl = (value) => {
        if (!value) return null
        try {
          return new URL(value).href
        } catch {
          return value
        }
      }
      const result = await window.electronAPI.listHostApps()
      const app = result.apps.find((item) => item.id === ${JSON.stringify(appId)})
      const frame = document.querySelector('[data-host-app-stage="${appId}"] iframe')
      const runtimeUrl = app?.runtime?.url ?? null
      const frameSrc = frame instanceof HTMLIFrameElement ? frame.src : null
      return {
        runtimeUrl,
        runtimeHref: normalizeUrl(runtimeUrl),
        frameSrc,
        frameHref: normalizeUrl(frameSrc),
        stageExists: Boolean(document.querySelector('[data-host-app-stage="${appId}"]')),
      }
    })()`, true)
    lastState = state
    if (
      typeof state === 'object' &&
      state != null &&
      (state as { runtimeHref?: unknown }).runtimeHref &&
      (state as { frameHref?: unknown }).frameHref === (state as { runtimeHref?: unknown }).runtimeHref
    ) {
      return
    }
    await sleep(250)
  }

  throw new Error(`Host App stage iframe did not render for ${appId}: ${JSON.stringify(lastState)}`)
}

async function assertOpenScienceRuntimeHealth(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
): Promise<void> {
  const url = await evaluate(`window.electronAPI.listHostApps().then((result) => {
    const app = result.apps.find((item) => item.id === 'openscience')
    return app?.runtime?.url ?? null
  })`, true)
  if (typeof url !== 'string' || !url) {
    throw new Error(`OpenScience real package did not report a runtime URL: ${String(url)}`)
  }
  await waitForHttp(`${url}/global/health`, () => false, 'OpenScience real package health')
}

async function assertOpenDesignRuntimeHealth(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
): Promise<void> {
  const url = await evaluate(`window.electronAPI.listHostApps().then((result) => {
    const app = result.apps.find((item) => item.id === 'open-design')
    return app?.runtime?.url ?? null
  })`, true)
  if (typeof url !== 'string' || !url.startsWith('http://127.0.0.1:')) {
    throw new Error(`OpenDesign real package did not report a loopback runtime URL: ${String(url)}`)
  }
  const response = await fetchWithTimeout(url, 10_000)
  if (!response.ok) {
    throw new Error(`OpenDesign real package health failed: HTTP ${response.status}`)
  }
}

async function waitForRollbackAvailability(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: 'open-design' | 'openscience',
  expected: boolean,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastState: unknown = null
  while (Date.now() < deadline) {
    const rollbackState = await evaluate(`window.electronAPI.listHostApps().then((result) => {
      const app = result.apps.find((item) => item.id === ${JSON.stringify(appId)})
      return app ? app.status + ':' + app.installation?.state + ':' + app.installation?.source + ':' + String(app.installation?.rollbackAvailable === true) : 'missing'
    })`, true)
    lastState = rollbackState
    if (rollbackState === `stopped:available:downloadable:${String(expected)}`) return
    await sleep(250)
  }
  throw new Error(`Host App rollback availability did not become ${String(expected)}: ${appId} => ${String(lastState)}`)
}

async function waitForCardAction(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: 'open-design' | 'openscience',
  action: string,
  expected: boolean,
): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const hasAction = await evaluate(`(() => {
      const card = document.querySelector(${JSON.stringify(`[data-host-app-card="${appId}"]`)})
      return Boolean(card?.querySelector(${JSON.stringify(`button[data-host-app-action="${action}"]`)}))
    })()`)
    if (hasAction === expected) return
    if (attempt === 79) {
      throw new Error(`Host App card action ${action} expected ${String(expected)}: ${appId} => ${String(hasAction)}`)
    }
    await sleep(250)
  }
}

async function waitForCatalogView(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
): Promise<void> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const hasCatalog = await evaluate(`Boolean(document.querySelector('[data-host-app-card]'))`)
    if (hasCatalog === true) return
    if (attempt === 79) throw new Error('Host Apps catalog view did not return after UI stop')
    await sleep(250)
  }
}

async function clickHostAppActionButton(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: 'open-design' | 'openscience',
  action: string,
  label: string,
): Promise<string> {
  return await evaluate(`(() => {
    const card = document.querySelector(${JSON.stringify(`[data-host-app-card="${appId}"]`)})
    if (!card) {
      const stage = document.querySelector(${JSON.stringify(`[data-host-app-stage="${appId}"]`)})
      const stageButton = stage?.querySelector(${JSON.stringify(`button[data-host-app-action="${action}"]`)})
      if (!stageButton) {
        const workspaceButton = document.querySelector('button[aria-label="工作区模块"]')
        if (!stage || !workspaceButton) return 'missing-card'
        workspaceButton.click()
        return 'opened-catalog'
      }
      if (stageButton.disabled) return 'disabled-button:' + ${JSON.stringify(label)}
      stageButton.click()
      return 'clicked'
    }

    const button = card.querySelector(${JSON.stringify(`button[data-host-app-action="${action}"]`)}) ||
      Array.from(card.querySelectorAll('button')).find((item) => item.innerText.includes(${JSON.stringify(label)}))
    if (!button) return 'missing-button:' + ${JSON.stringify(label)}
    if (button.disabled) return 'disabled-button:' + ${JSON.stringify(label)}
    button.click()
    return 'clicked'
  })()`) as string
}

async function waitAndClickHostAppActionButton(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: 'open-design' | 'openscience',
  action: string,
  label: string,
  timeoutMs = 10_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs
  let lastResult = 'not-attempted'

  while (Date.now() < deadline) {
    lastResult = await clickHostAppActionButton(evaluate, appId, action, label)
    if (lastResult === 'clicked') return lastResult
    await sleep(250)
  }

  return lastResult
}

async function readHostAppList(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  expectedEntries: readonly string[],
): Promise<string> {
  const list = await evaluate(
    "window.electronAPI.listHostApps().then((result) => result.apps.map((app) => app.id + ':' + app.status + ':' + app.installation?.state).join(','))",
    true,
  ) as string
  if (!expectedEntries.every((entry) => list.includes(entry))) {
    throw new Error(`Host Apps install smoke returned unexpected list: ${list}`)
  }
  return list
}

async function selectHostAppCard(
  evaluate: (expression: string, awaitPromise?: boolean) => Promise<unknown>,
  appId: string,
): Promise<void> {
  const selector = `[data-host-app-card="${appId}"]`
  const selected = await evaluate(`(() => {
    const activeStage = document.querySelector('[data-host-app-stage]')
    if (activeStage) {
      const workspaceButton = document.querySelector('button[aria-label="工作区模块"]')
      if (!workspaceButton) return 'missing-workspace-button'
      workspaceButton.click()
      return 'opened-catalog'
    }
    const card = document.querySelector(${JSON.stringify(selector)})
    if (!card) return 'missing'
    card.click()
    return card.getAttribute('aria-pressed')
  })()`)
  if (selected === 'missing') throw new Error(`Host App card was not found: ${appId}`)
  if (selected === 'missing-workspace-button') throw new Error('Workspace modules sidebar button was not found')

  if (selected === 'opened-catalog') {
    await sleep(300)
    await selectHostAppCard(evaluate, appId)
    return
  }

  for (let attempt = 0; attempt < 20; attempt += 1) {
    const active = await evaluate(`document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-pressed')`)
    if (active === 'true') return
    await sleep(250)
  }
  const active = await evaluate(`document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-pressed')`)
  throw new Error(`Host App card did not become active: ${appId} => ${String(active)}`)
}

async function assertPortFree(port: number, label: string): Promise<void> {
  const issues = await findLoopbackPortIssues(port)
  if (issues.length === 0) return

  const inUse = issues.filter((issue) => issue.code === 'EADDRINUSE')
  if (inUse.length > 0) {
    throw new Error(`${label} port ${port} is already in use on ${formatPortIssues(inUse)}`)
  }

  throw new Error(`${label} port ${port} is unavailable on ${formatPortIssues(issues)}`)
}

async function findFreePort(startPort: number): Promise<number> {
  for (let port = startPort; port < startPort + 50; port += 1) {
    if (await canListen(port)) return port
  }
  throw new Error(`Could not find a free CDP port starting at ${startPort}`)
}

async function canListen(port: number): Promise<boolean> {
  return (await findLoopbackPortIssues(port)).length === 0
}

async function findLoopbackPortIssues(port: number): Promise<PortListenIssue[]> {
  const issues: PortListenIssue[] = []
  for (const host of loopbackHosts) {
    const issue = await getPortListenIssue(port, host)
    if (issue) issues.push(issue)
  }
  return issues
}

function getPortListenIssue(port: number, host: LoopbackHost): Promise<PortListenIssue | null> {
  return new Promise((resolveListen) => {
    const server = net.createServer()
    server.once('error', (error: NodeJS.ErrnoException) => {
      if (isOptionalLoopbackHostFailure(host, error)) {
        resolveListen(null)
        return
      }
      resolveListen({
        host,
        port,
        code: error.code ?? 'LISTEN_ERROR',
      })
    })
    server.once('listening', () => {
      server.close(() => resolveListen(null))
    })
    server.listen(port, host)
  })
}

function isOptionalLoopbackHostFailure(host: LoopbackHost, error: NodeJS.ErrnoException): boolean {
  return host === '::1' && (error.code === 'EADDRNOTAVAIL' || error.code === 'EAFNOSUPPORT')
}

function formatPortIssues(issues: PortListenIssue[]): string {
  return issues
    .map((issue) => {
      const suffix = issue.code && issue.code !== 'EADDRINUSE' ? ` (${issue.code})` : ''
      return `${formatHostPort(issue.host, issue.port)}${suffix}`
    })
    .join(', ')
}

function formatHostPort(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

type LoopbackHost = typeof loopbackHosts[number]

interface PortListenIssue {
  host: LoopbackHost
  port: number
  code: string
}

async function startStaticFileServer(root: string): Promise<{ server: Server; baseUrl: string }> {
  mkdirSync(root, { recursive: true })
  const resolvedRoot = path.resolve(root)
  const server = createServer((req, res) => {
    const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1')
    const relativePath = decodeURIComponent(requestUrl.pathname.replace(/^\/+/, ''))
    const filePath = path.resolve(resolvedRoot, relativePath)
    if (!isPathInside(filePath, resolvedRoot)) {
      sendHttpStatus(res, 403, 'forbidden')
      return
    }
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      sendHttpStatus(res, 404, 'not found')
      return
    }

    const stats = statSync(filePath)
    res.statusCode = 200
    res.setHeader('content-length', String(stats.size))
    res.setHeader('content-type', contentTypeForPath(filePath))
    createReadStream(filePath).pipe(res)
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('static file server did not bind to a TCP port')
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
  }
}

function sendHttpStatus(res: ServerResponse, status: number, body: string): void {
  res.statusCode = status
  res.setHeader('content-type', 'text/plain; charset=utf-8')
  res.end(body)
}

function contentTypeForPath(filePath: string): string {
  if (filePath.endsWith('.json')) return 'application/json; charset=utf-8'
  if (filePath.endsWith('.sig')) return 'text/plain; charset=utf-8'
  if (filePath.endsWith('.zip')) return 'application/zip'
  return 'application/octet-stream'
}

function isPathInside(filePath: string, root: string): boolean {
  const relativePath = path.relative(root, filePath)
  return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath))
}

async function closeServer(server?: Server): Promise<void> {
  if (!server || !server.listening) return
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
}

async function fetchWithTimeout(url: string, timeoutMs: number): Promise<Response> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { signal: controller.signal })
  } finally {
    clearTimeout(timeout)
  }
}

async function stopProcess(child?: ChildProcessWithoutNullStreams): Promise<void> {
  if (!child || isExited(child)) return
  child.kill('SIGINT')
  if (await waitForExit(child, 3000)) return
  child.kill('SIGTERM')
  if (await waitForExit(child, 2000)) return
  child.kill('SIGKILL')
  await waitForExit(child, 2000)
}

function killProcessListeningOnPort(port: number): void {
  if (process.platform === 'win32') return

  try {
    const output = execFileSync('lsof', ['-tiTCP:' + String(port), '-sTCP:LISTEN'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    for (const pid of output.split('\n').map((value) => value.trim()).filter(Boolean)) {
      try {
        process.kill(Number(pid), 'SIGKILL')
      } catch {
        // already gone
      }
    }
  } catch {
    // port is free or lsof is unavailable
  }
}

function closeWebSocket(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve()

  return new Promise((resolveClose) => {
    const timer = setTimeout(() => resolveClose(), 1000)
    ws.addEventListener('close', () => {
      clearTimeout(timer)
      resolveClose()
    }, { once: true })
    ws.close()
  })
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
  if (isExited(child)) return Promise.resolve(true)
  return new Promise((resolveExit) => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit)
      resolveExit(false)
    }, timeoutMs)
    const onExit = () => {
      clearTimeout(timer)
      resolveExit(true)
    }
    child.once('exit', onExit)
  })
}

function isExited(child?: ChildProcessWithoutNullStreams): boolean {
  return !child || child.exitCode !== null || child.signalCode !== null
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}
