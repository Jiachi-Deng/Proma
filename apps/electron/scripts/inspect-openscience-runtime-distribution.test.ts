import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const scriptPath = path.join(import.meta.dir, 'inspect-openscience-runtime-distribution.ts')
const tempDirs: string[] = []

type InspectionOutput = {
  schemaVersion: string
  releaseBuild: {
    exists: boolean
    supportsBunCompile: boolean
    supportsSinglePlatformBuild: boolean
    fetchesModelsDevApi: boolean
    acceptsModelsSnapshotOverride: boolean
    buildsWorkspaceWeb: boolean
    generatesEmbeddedWebAssets: boolean
    declaredTargetCount: number
  }
  localArtifacts: {
    compiledBinaryCandidates: Array<{
      relativePath: string
      currentPlatform: boolean
    }>
    currentPlatformBinaryCount: number
    workspaceDistIndexHtmlExists: boolean
    embeddedWebAssetsExists: boolean
  }
  promaPackaging: {
    usesSourceTsRuntime: boolean
    usesCompiledBinaryRuntime: boolean
  }
  readiness: {
    releaseBuildAvailable: boolean
    compiledArtifactReady: boolean
    promaCompiledLaunchReady: boolean
    sourceLayoutRuntimeStillActive: boolean
    requiresBunAtRuntime: boolean
    requiresSourceFilesAtRuntime: boolean
  }
  blockers: Array<{ id: string; severity: string }>
  warnings: Array<{ id: string; severity: string }>
  recommendedNextSteps: string[]
}

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

describe('OpenScience runtime distribution inspector', () => {
  test('Given source-layout Proma packaging and no compiled binary When inspector runs Then it reports compiled module blockers', async () => {
    const root = makeTempDir('proma-openscience-runtime-source-')
    const openScienceRoot = path.join(root, 'openscience')
    const promaPackageScript = path.join(root, 'package-openscience-host-app.ts')
    createOpenScienceRoot(openScienceRoot)
    writeText(
      promaPackageScript,
      [
        'const OPENSCIENCE_RUNTIME_COMMAND = [',
        "  'bun', 'run', '--cwd', 'backend/cli', 'src/index.ts',",
        ']',
      ].join('\n'),
    )

    const result = await runInspector(openScienceRoot, promaPackageScript)

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    const output = JSON.parse(result.stdout) as InspectionOutput
    expect(output.schemaVersion).toBe('openscience-runtime-distribution-inspection-v0')
    expect(output.releaseBuild).toMatchObject({
      exists: true,
      supportsBunCompile: true,
      supportsSinglePlatformBuild: true,
      fetchesModelsDevApi: true,
      acceptsModelsSnapshotOverride: true,
      buildsWorkspaceWeb: true,
      generatesEmbeddedWebAssets: true,
    })
    expect(output.releaseBuild.declaredTargetCount).toBeGreaterThan(0)
    expect(output.localArtifacts.currentPlatformBinaryCount).toBe(0)
    expect(output.localArtifacts.workspaceDistIndexHtmlExists).toBe(true)
    expect(output.localArtifacts.embeddedWebAssetsExists).toBe(true)
    expect(output.promaPackaging).toMatchObject({
      usesSourceTsRuntime: true,
      usesCompiledBinaryRuntime: false,
    })
    expect(output.readiness).toMatchObject({
      releaseBuildAvailable: true,
      compiledArtifactReady: false,
      promaCompiledLaunchReady: false,
      sourceLayoutRuntimeStillActive: true,
      requiresBunAtRuntime: true,
      requiresSourceFilesAtRuntime: true,
    })
    expect(output.blockers.map((issue) => issue.id)).toEqual(expect.arrayContaining([
      'no-current-platform-compiled-binary',
      'proma-package-uses-source-ts-runtime',
      'proma-package-does-not-reference-compiled-binary',
    ]))
    expect(output.warnings.map((issue) => issue.id)).toContain('release-build-script-fetches-network-models')
    expect(output.recommendedNextSteps.join('\n')).toContain('compiled-binary runtime command')
  })

  test('Given current-platform compiled binary and compiled Proma packaging When inspector runs Then it reports compiled launch readiness', async () => {
    const root = makeTempDir('proma-openscience-runtime-compiled-')
    const openScienceRoot = path.join(root, 'openscience')
    const promaPackageScript = path.join(root, 'package-openscience-host-app.ts')
    createOpenScienceRoot(openScienceRoot)
    const currentPlatformBinaryPath = createCurrentPlatformBinary(openScienceRoot)
    writeText(
      promaPackageScript,
      [
        'const OPENSCIENCE_BIN_PATH = "backend/cli/dist/@synsci/openscience-darwin-arm64/bin/openscience"',
        'const runtime = "compiled binary launch profile"',
      ].join('\n'),
    )

    const result = await runInspector(openScienceRoot, promaPackageScript)

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    const output = JSON.parse(result.stdout) as InspectionOutput
    expect(output.localArtifacts.compiledBinaryCandidates).toContainEqual(expect.objectContaining({
      relativePath: normalizePath(path.relative(openScienceRoot, currentPlatformBinaryPath)),
      currentPlatform: true,
    }))
    expect(output.localArtifacts.currentPlatformBinaryCount).toBe(1)
    expect(output.promaPackaging).toMatchObject({
      usesSourceTsRuntime: false,
      usesCompiledBinaryRuntime: true,
    })
    expect(output.readiness).toMatchObject({
      compiledArtifactReady: true,
      promaCompiledLaunchReady: true,
      sourceLayoutRuntimeStillActive: false,
      requiresBunAtRuntime: false,
      requiresSourceFilesAtRuntime: false,
    })
    expect(output.blockers.map((issue) => issue.id)).not.toContain('no-current-platform-compiled-binary')
    expect(output.blockers.map((issue) => issue.id)).not.toContain('proma-package-uses-source-ts-runtime')
  })

  test('Given compiled module is not ready When fail guard is enabled Then inspector exits nonzero', async () => {
    const root = makeTempDir('proma-openscience-runtime-guard-')
    const openScienceRoot = path.join(root, 'openscience')
    const promaPackageScript = path.join(root, 'package-openscience-host-app.ts')
    createOpenScienceRoot(openScienceRoot)
    writeText(promaPackageScript, "const OPENSCIENCE_RUNTIME_COMMAND = ['bun', 'src/index.ts']\n")

    const result = await runInspector(openScienceRoot, promaPackageScript, ['--fail-if-compiled-module-not-ready'])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('promaCompiledLaunchReady')
  })
})

async function runInspector(openScienceRoot: string, promaPackageScript: string, extraArgs: string[] = []) {
  const proc = Bun.spawn({
    cmd: [
      'bun',
      scriptPath,
      '--openscience-root',
      openScienceRoot,
      '--proma-package-script',
      promaPackageScript,
      '--json',
      ...extraArgs,
    ],
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { exitCode, stdout, stderr }
}

function createOpenScienceRoot(openScienceRoot: string): void {
  writeText(
    path.join(openScienceRoot, 'backend/cli/script/build.ts'),
    [
      'const singleFlag = process.argv.includes("--single")',
      'const skipInstall = process.argv.includes("--skip-install")',
      'const modelsRaw = process.env.MODELS_DEV_API_JSON ?? await fetch("https://models.dev/api.json").then((x) => x.text())',
      'await Bun.write("src/provider/models-snapshot.ts", modelsRaw)',
      'const allTargets = [{ os: "darwin", arch: "arm64" }, { os: "linux", arch: "x64" }]',
      'await Bun.build({',
      '  entrypoints: ["./src/index.ts"],',
      '  compile: { target: "bun-darwin-arm64", outfile: "dist/@synsci/openscience-darwin-arm64/bin/openscience" },',
      '})',
      'await $`bun run build`.cwd("frontend/workspace")',
      'await $`bun run script/generate-web-assets.ts`',
    ].join('\n'),
  )
  writeText(path.join(openScienceRoot, 'backend/cli/src/index.ts'), 'export {}\n')
  writeText(path.join(openScienceRoot, 'backend/cli/src/web/assets.generated.ts'), 'export const assets = {}\n')
  writeText(path.join(openScienceRoot, 'frontend/workspace/dist/index.html'), '<div>OpenScience</div>\n')
  writeText(path.join(openScienceRoot, 'backend/cli/package.json'), '{"name":"@synsci/openscience"}\n')
  mkdirSync(path.join(openScienceRoot, 'backend/cli/skills'), { recursive: true })
}

function createCurrentPlatformBinary(openScienceRoot: string): string {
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
  const binaryName = process.platform === 'win32' ? 'openscience.exe' : 'openscience'
  const binaryPath = path.join(openScienceRoot, 'backend/cli/dist/@synsci', `openscience-${os}-${arch}`, 'bin', binaryName)
  writeText(binaryPath, '#!/usr/bin/env bun\n')
  return binaryPath
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content)
}

function normalizePath(value: string): string {
  return value.split(path.sep).join('/')
}
