#!/usr/bin/env bun
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const electronDir = path.resolve(import.meta.dir, '..')
const defaultOpenScienceRoot = path.resolve(electronDir, '..', '..', '..', 'openscience')
const defaultPromaPackageScript = path.join(import.meta.dir, 'package-openscience-host-app.ts')

interface CliOptions {
  openScienceRoot: string
  promaPackageScript: string
  json: boolean
  failIfCompiledModuleNotReady: boolean
}

interface OpenScienceRuntimeDistributionInspection {
  schemaVersion: 'openscience-runtime-distribution-inspection-v0'
  openScienceRoot: string
  promaPackageScript: string
  currentPlatform: {
    os: string
    arch: string
    binaryName: string
  }
  releaseBuild: {
    scriptPath: string
    exists: boolean
    supportsBunCompile: boolean
    supportsSinglePlatformBuild: boolean
    supportsSkipInstall: boolean
    acceptsModelsSnapshotOverride: boolean
    fetchesModelsDevApi: boolean
    buildsWorkspaceWeb: boolean
    generatesEmbeddedWebAssets: boolean
    mutatesModelsSnapshot: boolean
    declaredTargetCount: number
  }
  localArtifacts: {
    compiledBinaryCandidates: CompiledBinaryCandidate[]
    currentPlatformBinaryCount: number
    workspaceDistIndexHtmlExists: boolean
    workspaceDistPath: string
    embeddedWebAssetsExists: boolean
    skillsDirectoryExists: boolean
    cliPackageJsonExists: boolean
    sourceEntryExists: boolean
  }
  promaPackaging: {
    scriptPath: string
    exists: boolean
    usesSourceTsRuntime: boolean
    usesCompiledBinaryRuntime: boolean
    sourceRuntimeEvidence: string[]
    compiledRuntimeEvidence: string[]
  }
  readiness: {
    releaseBuildAvailable: boolean
    compiledArtifactReady: boolean
    promaCompiledLaunchReady: boolean
    sourceLayoutRuntimeStillActive: boolean
    requiresBunAtRuntime: boolean
    requiresSourceFilesAtRuntime: boolean
  }
  blockers: RuntimeDistributionIssue[]
  warnings: RuntimeDistributionIssue[]
  recommendedNextSteps: string[]
}

interface CompiledBinaryCandidate {
  relativePath: string
  bytes: number
  currentPlatform: boolean
}

interface RuntimeDistributionIssue {
  id:
    | 'no-current-platform-compiled-binary'
    | 'proma-package-uses-source-ts-runtime'
    | 'proma-package-does-not-reference-compiled-binary'
    | 'workspace-dist-missing'
    | 'embedded-web-assets-missing'
    | 'release-build-script-missing'
    | 'release-build-script-fetches-network-models'
  severity: 'blocking' | 'warning'
  reason: string
  evidence: string[]
  nextAction: string
}

function main(): void {
  const options = parseArgs(process.argv.slice(2))
  const inspection = inspectOpenScienceRuntimeDistribution(options.openScienceRoot, options.promaPackageScript)

  if (options.json) {
    console.log(JSON.stringify(inspection, null, 2))
  } else {
    console.log(formatTextReport(inspection))
  }

  if (options.failIfCompiledModuleNotReady && !inspection.readiness.promaCompiledLaunchReady) {
    process.exitCode = 1
  }
}

export function inspectOpenScienceRuntimeDistribution(
  openScienceRoot: string,
  promaPackageScript: string = defaultPromaPackageScript,
): OpenScienceRuntimeDistributionInspection {
  const resolvedOpenScienceRoot = path.resolve(openScienceRoot)
  const resolvedPromaPackageScript = path.resolve(promaPackageScript)
  const currentPlatform = getCurrentPlatform()
  const releaseBuild = inspectReleaseBuildScript(resolvedOpenScienceRoot)
  const localArtifacts = inspectLocalArtifacts(resolvedOpenScienceRoot, currentPlatform)
  const promaPackaging = inspectPromaPackaging(resolvedPromaPackageScript)
  const readiness = {
    releaseBuildAvailable: releaseBuild.exists && releaseBuild.supportsBunCompile && releaseBuild.supportsSinglePlatformBuild,
    compiledArtifactReady: localArtifacts.currentPlatformBinaryCount > 0,
    promaCompiledLaunchReady:
      localArtifacts.currentPlatformBinaryCount > 0 &&
      promaPackaging.usesCompiledBinaryRuntime,
    sourceLayoutRuntimeStillActive: promaPackaging.usesSourceTsRuntime,
    requiresBunAtRuntime: promaPackaging.usesSourceTsRuntime && !promaPackaging.usesCompiledBinaryRuntime,
    requiresSourceFilesAtRuntime: promaPackaging.usesSourceTsRuntime && !promaPackaging.usesCompiledBinaryRuntime,
  }
  const { blockers, warnings } = collectIssues({
    releaseBuild,
    localArtifacts,
    promaPackaging,
    readiness,
  })

  return {
    schemaVersion: 'openscience-runtime-distribution-inspection-v0',
    openScienceRoot: resolvedOpenScienceRoot,
    promaPackageScript: resolvedPromaPackageScript,
    currentPlatform,
    releaseBuild,
    localArtifacts,
    promaPackaging,
    readiness,
    blockers,
    warnings,
    recommendedNextSteps: createRecommendedNextSteps(readiness, blockers, warnings),
  }
}

function inspectReleaseBuildScript(openScienceRoot: string): OpenScienceRuntimeDistributionInspection['releaseBuild'] {
  const scriptPath = path.join(openScienceRoot, 'backend/cli/script/build.ts')
  const content = readOptionalText(scriptPath)

  return {
    scriptPath,
    exists: content !== null,
    supportsBunCompile: Boolean(content?.includes('Bun.build') && content.includes('compile:')),
    supportsSinglePlatformBuild: Boolean(content?.includes('singleFlag') && content.includes('--single')),
    supportsSkipInstall: Boolean(content?.includes('skipInstall') && content.includes('--skip-install')),
    acceptsModelsSnapshotOverride: Boolean(content?.includes('MODELS_DEV_API_JSON')),
    fetchesModelsDevApi: Boolean(content?.includes('models.dev/api.json')),
    buildsWorkspaceWeb: Boolean(content?.includes('frontend/workspace') && content.includes('bun run build')),
    generatesEmbeddedWebAssets: Boolean(content?.includes('generate-web-assets')),
    mutatesModelsSnapshot: Boolean(content?.includes('models-snapshot.ts')),
    declaredTargetCount: countMatches(content ?? '', /\bos:\s*["']/g),
  }
}

function inspectLocalArtifacts(
  openScienceRoot: string,
  currentPlatform: OpenScienceRuntimeDistributionInspection['currentPlatform'],
): OpenScienceRuntimeDistributionInspection['localArtifacts'] {
  const distPath = path.join(openScienceRoot, 'backend/cli/dist')
  const compiledBinaryCandidates = existsSync(distPath)
    ? collectFiles(distPath)
      .filter((filePath) => path.basename(filePath) === currentPlatform.binaryName)
      .map((filePath): CompiledBinaryCandidate => {
        const relativePath = normalizePath(path.relative(openScienceRoot, filePath))
        return {
          relativePath,
          bytes: statSync(filePath).size,
          currentPlatform: isCurrentPlatformBinaryPath(relativePath, currentPlatform),
        }
      })
      .sort((left, right) => left.relativePath.localeCompare(right.relativePath))
    : []
  const workspaceDistPath = path.join(openScienceRoot, 'frontend/workspace/dist')

  return {
    compiledBinaryCandidates,
    currentPlatformBinaryCount: compiledBinaryCandidates.filter((candidate) => candidate.currentPlatform).length,
    workspaceDistIndexHtmlExists: existsSync(path.join(workspaceDistPath, 'index.html')),
    workspaceDistPath,
    embeddedWebAssetsExists: existsSync(path.join(openScienceRoot, 'backend/cli/src/web/assets.generated.ts')),
    skillsDirectoryExists: existsSync(path.join(openScienceRoot, 'backend/cli/skills')),
    cliPackageJsonExists: existsSync(path.join(openScienceRoot, 'backend/cli/package.json')),
    sourceEntryExists: existsSync(path.join(openScienceRoot, 'backend/cli/src/index.ts')),
  }
}

function inspectPromaPackaging(scriptPath: string): OpenScienceRuntimeDistributionInspection['promaPackaging'] {
  const content = readOptionalText(scriptPath)
  const sourceRuntimeEvidence = content ? extractLineMatches(content, ['OPENSCIENCE_RUNTIME_COMMAND', 'src/index.ts', '--cwd']) : []
  const compiledRuntimeEvidence = content ? extractLineMatches(content, [
    'OPENSCIENCE_COMPILED_RUNTIME_COMMAND',
    '--compiled-runtime',
    'compiled binary',
    'compiled-binary',
  ]) : []

  return {
    scriptPath,
    exists: content !== null,
    usesSourceTsRuntime: Boolean(content?.includes('OPENSCIENCE_RUNTIME_COMMAND') && content.includes('src/index.ts')),
    usesCompiledBinaryRuntime: Boolean(
      content?.includes('OPENSCIENCE_COMPILED_RUNTIME_COMMAND') ||
      content?.includes('--compiled-runtime') ||
      content?.includes('compiled binary') ||
      content?.includes('compiled-binary'),
    ),
    sourceRuntimeEvidence,
    compiledRuntimeEvidence,
  }
}

function collectIssues(input: {
  releaseBuild: OpenScienceRuntimeDistributionInspection['releaseBuild']
  localArtifacts: OpenScienceRuntimeDistributionInspection['localArtifacts']
  promaPackaging: OpenScienceRuntimeDistributionInspection['promaPackaging']
  readiness: OpenScienceRuntimeDistributionInspection['readiness']
}): { blockers: RuntimeDistributionIssue[]; warnings: RuntimeDistributionIssue[] } {
  const blockers: RuntimeDistributionIssue[] = []
  const warnings: RuntimeDistributionIssue[] = []

  if (!input.releaseBuild.exists) {
    blockers.push({
      id: 'release-build-script-missing',
      severity: 'blocking',
      reason: 'OpenScience does not expose a CLI release build script at backend/cli/script/build.ts.',
      evidence: [input.releaseBuild.scriptPath],
      nextAction: 'Keep the current source-layout package until a release build entry exists.',
    })
  }
  if (input.localArtifacts.currentPlatformBinaryCount === 0) {
    blockers.push({
      id: 'no-current-platform-compiled-binary',
      severity: 'blocking',
      reason: 'No current-platform compiled openscience binary exists under backend/cli/dist.',
      evidence: input.localArtifacts.compiledBinaryCandidates.map((candidate) => candidate.relativePath),
      nextAction: 'Run backend/cli/script/build.ts with --single and a pinned MODELS_DEV_API_JSON, then package the current-platform binary.',
    })
  }
  if (input.promaPackaging.usesSourceTsRuntime && !input.promaPackaging.usesCompiledBinaryRuntime) {
    blockers.push({
      id: 'proma-package-uses-source-ts-runtime',
      severity: 'blocking',
      reason: 'Proma OpenScience package still launches Bun against backend/cli/src/index.ts.',
      evidence: input.promaPackaging.sourceRuntimeEvidence,
      nextAction: 'Add a compiled-binary launch profile before treating OpenScience as a compiled module package.',
    })
  }
  if (!input.promaPackaging.usesCompiledBinaryRuntime) {
    blockers.push({
      id: 'proma-package-does-not-reference-compiled-binary',
      severity: 'blocking',
      reason: 'Proma OpenScience package builder does not yet reference OPENSCIENCE_BIN_PATH or a compiled binary launch profile.',
      evidence: [input.promaPackaging.scriptPath],
      nextAction: 'Teach the package builder to emit a compiled runtime manifest and catalog entry.',
    })
  }
  if (!input.localArtifacts.workspaceDistIndexHtmlExists) {
    blockers.push({
      id: 'workspace-dist-missing',
      severity: 'blocking',
      reason: 'OpenScience workspace dist/index.html is missing.',
      evidence: [input.localArtifacts.workspaceDistPath],
      nextAction: 'Run the OpenScience workspace web build before packaging a runtime module.',
    })
  }
  if (!input.localArtifacts.embeddedWebAssetsExists) {
    blockers.push({
      id: 'embedded-web-assets-missing',
      severity: 'blocking',
      reason: 'The generated embedded web asset manifest is missing.',
      evidence: ['backend/cli/src/web/assets.generated.ts'],
      nextAction: 'Run backend/cli/script/generate-web-assets.ts after building frontend/workspace.',
    })
  }
  if (input.releaseBuild.fetchesModelsDevApi) {
    warnings.push({
      id: 'release-build-script-fetches-network-models',
      severity: 'warning',
      reason: 'The OpenScience release build script fetches models.dev/api.json unless MODELS_DEV_API_JSON is provided.',
      evidence: ['backend/cli/script/build.ts references models.dev/api.json'],
      nextAction: 'Use a pinned local MODELS_DEV_API_JSON in Proma packaging smoke so release builds are reproducible and do not depend on network.',
    })
  }

  return { blockers, warnings }
}

function createRecommendedNextSteps(
  readiness: OpenScienceRuntimeDistributionInspection['readiness'],
  blockers: RuntimeDistributionIssue[],
  warnings: RuntimeDistributionIssue[],
): string[] {
  const steps: string[] = []
  if (!readiness.compiledArtifactReady) {
    steps.push('Build the current-platform OpenScience binary with backend/cli/script/build.ts --single using a pinned MODELS_DEV_API_JSON fixture.')
  }
  if (blockers.some((issue) => issue.id === 'proma-package-uses-source-ts-runtime')) {
    steps.push('Add a Proma package-builder mode that emits a compiled-binary runtime command instead of bun run backend/cli/src/index.ts.')
  }
  if (warnings.some((issue) => issue.id === 'release-build-script-fetches-network-models')) {
    steps.push('Make the Proma smoke path pass MODELS_DEV_API_JSON to avoid a network-dependent release build.')
  }
  if (readiness.promaCompiledLaunchReady) {
    steps.push('Run an isolated install-root smoke using the compiled OpenScience binary and /global/health.')
  }
  return steps
}

function parseArgs(args: string[]): CliOptions {
  let openScienceRoot = process.env.PROMA_OPENSCIENCE_ROOT?.trim() || defaultOpenScienceRoot
  let promaPackageScript = process.env.PROMA_OPENSCIENCE_PACKAGE_SCRIPT?.trim() || defaultPromaPackageScript
  let json = false
  let failIfCompiledModuleNotReady = false

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--fail-if-compiled-module-not-ready') {
      failIfCompiledModuleNotReady = true
      continue
    }
    if (arg === '--openscience-root') {
      openScienceRoot = readArgValue(args, index, arg)
      index += 1
      continue
    }
    if (arg === '--proma-package-script') {
      promaPackageScript = readArgValue(args, index, arg)
      index += 1
      continue
    }
    if (arg === '--help' || arg === '-h') printHelpAndExit()
    throw new Error(`unknown argument: ${arg}`)
  }

  return { openScienceRoot, promaPackageScript, json, failIfCompiledModuleNotReady }
}

function formatTextReport(inspection: OpenScienceRuntimeDistributionInspection): string {
  const blockerLines = inspection.blockers.length > 0
    ? inspection.blockers.map((issue) => `  - ${issue.id}: ${issue.reason}`)
    : ['  - none']
  const warningLines = inspection.warnings.length > 0
    ? inspection.warnings.map((issue) => `  - ${issue.id}: ${issue.reason}`)
    : ['  - none']
  const binaryLines = inspection.localArtifacts.compiledBinaryCandidates.length > 0
    ? inspection.localArtifacts.compiledBinaryCandidates.map((candidate) => (
        `  - ${candidate.relativePath} (${formatBytes(candidate.bytes)}${candidate.currentPlatform ? ', current platform' : ''})`
      ))
    : ['  - none']

  return [
    'OpenScience runtime distribution inspection',
    `root: ${inspection.openScienceRoot}`,
    `current platform: ${inspection.currentPlatform.os}/${inspection.currentPlatform.arch}`,
    '',
    'Release build:',
    `  script exists: ${inspection.releaseBuild.exists}`,
    `  bun compile: ${inspection.releaseBuild.supportsBunCompile}`,
    `  single-platform build: ${inspection.releaseBuild.supportsSinglePlatformBuild}`,
    `  builds workspace web: ${inspection.releaseBuild.buildsWorkspaceWeb}`,
    `  generates embedded web assets: ${inspection.releaseBuild.generatesEmbeddedWebAssets}`,
    `  models snapshot override: ${inspection.releaseBuild.acceptsModelsSnapshotOverride}`,
    '',
    'Local artifacts:',
    ...binaryLines,
    `  workspace dist/index.html: ${inspection.localArtifacts.workspaceDistIndexHtmlExists}`,
    `  embedded web assets: ${inspection.localArtifacts.embeddedWebAssetsExists}`,
    `  skills directory: ${inspection.localArtifacts.skillsDirectoryExists}`,
    '',
    'Proma packaging:',
    `  source TS runtime: ${inspection.promaPackaging.usesSourceTsRuntime}`,
    `  compiled binary runtime: ${inspection.promaPackaging.usesCompiledBinaryRuntime}`,
    '',
    'Readiness:',
    `  release build available: ${inspection.readiness.releaseBuildAvailable}`,
    `  compiled artifact ready: ${inspection.readiness.compiledArtifactReady}`,
    `  Proma compiled launch ready: ${inspection.readiness.promaCompiledLaunchReady}`,
    `  requires Bun at runtime: ${inspection.readiness.requiresBunAtRuntime}`,
    `  requires source files at runtime: ${inspection.readiness.requiresSourceFilesAtRuntime}`,
    '',
    'Blockers:',
    ...blockerLines,
    '',
    'Warnings:',
    ...warningLines,
    '',
    'Recommended next steps:',
    ...(inspection.recommendedNextSteps.length > 0
      ? inspection.recommendedNextSteps.map((step) => `  - ${step}`)
      : ['  - none']),
  ].join('\n')
}

function getCurrentPlatform(): OpenScienceRuntimeDistributionInspection['currentPlatform'] {
  const platformMap: Record<string, string> = {
    darwin: 'darwin',
    linux: 'linux',
    win32: 'windows',
  }
  const archMap: Record<string, string> = {
    arm64: 'arm64',
    x64: 'x64',
    arm: 'arm',
  }
  const os = platformMap[process.platform] ?? process.platform
  const arch = archMap[process.arch] ?? process.arch
  return {
    os,
    arch,
    binaryName: process.platform === 'win32' ? 'openscience.exe' : 'openscience',
  }
}

function isCurrentPlatformBinaryPath(
  relativePath: string,
  currentPlatform: OpenScienceRuntimeDistributionInspection['currentPlatform'],
): boolean {
  const normalizedPath = relativePath.toLowerCase()
  return normalizedPath.includes(`${currentPlatform.os}-${currentPlatform.arch}`) &&
    normalizedPath.endsWith(`/bin/${currentPlatform.binaryName.toLowerCase()}`)
}

function collectFiles(root: string): string[] {
  const result: string[] = []
  const pending = [root]
  while (pending.length > 0) {
    const current = pending.pop()!
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const absolutePath = path.join(current, entry.name)
      if (entry.isDirectory()) {
        pending.push(absolutePath)
      } else if (entry.isFile()) {
        result.push(absolutePath)
      }
    }
  }
  return result
}

function readOptionalText(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf-8')
  } catch {
    return null
  }
}

function extractLineMatches(content: string, needles: readonly string[]): string[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => needles.some((needle) => line.includes(needle)))
    .slice(0, 12)
}

function readArgValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`missing value for ${flag}`)
  return value
}

function countMatches(content: string, pattern: RegExp): number {
  return content.match(pattern)?.length ?? 0
}

function normalizePath(value: string): string {
  return value.split(path.sep).join('/')
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`
}

function printHelpAndExit(): never {
  console.log([
    'Inspects whether OpenScience is ready to be packaged as a compiled Proma Host App runtime.',
    '',
    'Usage:',
    '  bun run scripts/inspect-openscience-runtime-distribution.ts [--openscience-root <path>] [--proma-package-script <path>] [--json]',
    '',
    'Guard options:',
    '  --fail-if-compiled-module-not-ready',
    '',
    'Defaults:',
    `  openscience root: ${defaultOpenScienceRoot}`,
    `  proma package script: ${defaultPromaPackageScript}`,
    `  temp dir: ${tmpdir()}`,
  ].join('\n'))
  process.exit(0)
}

if (import.meta.main) main()
