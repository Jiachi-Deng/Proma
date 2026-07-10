#!/usr/bin/env bun
/**
 * Release-grade Host Apps quality gate.
 *
 * This intentionally collects the checks that prove downloadable modules still
 * install, launch through the real UI, fill the workspace stage, and stop back
 * to the module catalog.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const electronDir = path.resolve(import.meta.dir, '..')
const repoRoot = path.resolve(electronDir, '../..')
const workspaceVendorRoot = path.resolve(repoRoot, '..')
const openDesignRoot = resolveSourceRoot(
  process.env.PROMA_OPEN_DESIGN_ROOT,
  path.join(workspaceVendorRoot, 'open-design'),
)
const openScienceRoot = resolveSourceRoot(
  process.env.PROMA_OPENSCIENCE_ROOT,
  path.join(workspaceVendorRoot, 'openscience'),
)
const openScienceCompiledBinaryPath = process.env.PROMA_OPENSCIENCE_COMPILED_BINARY_PATH?.trim() ||
  resolveOpenScienceCompiledBinaryPath(openScienceRoot)
const node24 = resolveNode24RuntimeSource()
const gateEnv: NodeJS.ProcessEnv = {
  ...process.env,
  PROMA_OPEN_DESIGN_ROOT: openDesignRoot,
  PROMA_OPENSCIENCE_ROOT: openScienceRoot,
  ...(node24 ? { PROMA_OPEN_DESIGN_NODE24_PATH: node24.nodePath } : {}),
}

const steps: GateStep[] = [
  {
    label: 'host app package and installer tests',
    command: 'bun',
    args: [
      'test',
      'apps/electron/scripts/package-open-design-host-app.test.ts',
      'apps/electron/scripts/package-openscience-host-app.test.ts',
      'apps/electron/scripts/package-host-app-runtime-pack.test.ts',
      'apps/electron/scripts/package-host-app-resource-pack.test.ts',
      'apps/electron/scripts/analyze-host-app-runtime-pack.test.ts',
      'apps/electron/scripts/analyze-openscience-host-app-package.test.ts',
      'apps/electron/scripts/analyze-openscience-workspace-assets.test.ts',
      'apps/electron/scripts/assemble-host-app-release.test.ts',
      'apps/electron/scripts/inspect-host-app-release-readiness.test.ts',
      'apps/electron/scripts/sign-host-app-catalog.test.ts',
      'apps/electron/scripts/summarize-host-app-package-sizes.test.ts',
      'apps/electron/scripts/inspect-open-design-next-runtime.test.ts',
      'apps/electron/scripts/inspect-openscience-runtime-distribution.test.ts',
      'apps/electron/scripts/host-apps-functional-smoke-helpers.test.ts',
      'apps/electron/src/main/lib/simulator-core/host-apps-config.test.ts',
      'apps/electron/src/main/lib/host-apps/catalog.test.ts',
      'apps/electron/src/main/lib/host-apps/installer.test.ts',
      'apps/electron/src/main/lib/host-apps/resource-pack-installer.test.ts',
      'apps/electron/src/main/lib/host-apps/resource-packs.test.ts',
      'apps/electron/src/main/lib/host-apps/runtime-pack-installer.test.ts',
      'apps/electron/src/main/lib/host-apps/runtime-manager.test.ts',
      'apps/electron/src/main/lib/host-apps/runtime-packs.test.ts',
      'apps/electron/src/main/lib/host-apps/release-trust.test.ts',
      'apps/electron/src/main/lib/host-apps/process.test.ts',
      'apps/electron/src/main/lib/host-apps/security.test.ts',
      'apps/electron/src/main/lib/host-apps/version-policy.test.ts',
    ],
    env: createPackageBuilderTestEnv(),
  },
  {
    label: 'electron typecheck',
    command: 'bun',
    args: ['run', "--filter=@proma/electron", 'typecheck'],
  },
  {
    label: 'open-design host runtime broker/client/shim interop smoke',
    command: 'bun',
    args: ['run', "--filter=@proma/electron", 'smoke:open-design:host-runtime:interop'],
    requireNode24: true,
  },
  {
    label: 'functional fixture lifecycle and isolation smoke',
    command: 'bun',
    args: ['run', "--filter=@proma/electron", 'smoke:host-apps-functional'],
  },
  {
    label: 'openscience compiled runtime install/start smoke',
    command: 'bun',
    args: ['run', "--filter=@proma/electron", 'smoke:host-apps-package-start:openscience:compiled-runtime'],
  },
  {
    label: 'combined release catalog HTTP install/start smoke',
    command: 'bun',
    args: ['run', "--filter=@proma/electron", 'smoke:host-apps-release-catalog:combined:compiled'],
    requireNode24: true,
  },
  {
    label: 'combined open-design and openscience offline resource-pack update/rollback smoke',
    command: 'bun',
    args: ['run', "--filter=@proma/electron", 'smoke:host-apps-package-start:combined:offline-resource-packs:update-rollback'],
    requireNode24: true,
  },
]

console.log('[quality:host-apps] starting')
assertDirectoryHasPackageJson(openDesignRoot, 'OpenDesign')
assertDirectoryHasPackageJson(openScienceRoot, 'OpenScience')
assertFileExists(openScienceCompiledBinaryPath, 'OpenScience compiled binary')
console.log(`[quality:host-apps] OpenDesign root: ${openDesignRoot}`)
console.log(`[quality:host-apps] OpenScience root: ${openScienceRoot}`)
console.log(`[quality:host-apps] OpenScience compiled binary: ${openScienceCompiledBinaryPath}`)
if (node24) {
  console.log(`[quality:host-apps] Node 24 runtime for OpenDesign: ${node24.nodePath} (${node24.version})`)
} else {
  console.warn('[quality:host-apps] Node 24 runtime not found before gate start.')
  console.warn('[quality:host-apps] The OpenDesign offline smoke will fail unless PROMA_OPEN_DESIGN_NODE24_PATH or bundled runtime resources are available.')
}

for (const step of steps) {
  if (step.requireNode24 && !node24) {
    throw new Error([
      `${step.label} requires a safe Node.js 24 runtime.`,
      'Set PROMA_OPEN_DESIGN_NODE24_PATH to a Node 24 binary, bin directory, or runtime root.',
    ].join(' '))
  }
  runStep(step)
}

console.log('[quality:host-apps] ok')

function runStep(step: GateStep): void {
  const startedAt = Date.now()
  console.log(`[quality:host-apps] step: ${step.label}`)
  const result = spawnSync(step.command, step.args, {
    cwd: repoRoot,
    env: step.env ?? gateEnv,
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`[quality:host-apps] step failed: ${step.label} exit=${String(result.status)}`)
  }
  console.log(`[quality:host-apps] step ok: ${step.label} (${Date.now() - startedAt}ms)`)
}

function createPackageBuilderTestEnv(): NodeJS.ProcessEnv {
  const env = { ...gateEnv }
  for (const key of [
    'PROMA_OPEN_DESIGN_ROOT',
    'PROMA_OPEN_DESIGN_PACKAGE_OUT_DIR',
    'PROMA_OPEN_DESIGN_PACKAGE_DRY_RUN',
    'PROMA_OPEN_DESIGN_PACKAGE_EXTERNALIZE_RUNTIME_NODE_MODULES',
    'PROMA_OPEN_DESIGN_PACKAGE_LINK_RUNTIME_NODE_MODULES',
    'PROMA_OPENSCIENCE_ROOT',
    'PROMA_OPENSCIENCE_PACKAGE_OUT_DIR',
    'PROMA_OPENSCIENCE_PACKAGE_DRY_RUN',
    'PROMA_OPENSCIENCE_PACKAGE_BUNDLE_NODE_MODULES',
    'PROMA_OPENSCIENCE_PACKAGE_BUNDLE_RUNTIME_NODE_MODULES',
    'PROMA_OPENSCIENCE_PACKAGE_EXTERNALIZE_RUNTIME_NODE_MODULES',
    'PROMA_OPENSCIENCE_PACKAGE_COMPILED_RUNTIME',
    'PROMA_OPENSCIENCE_COMPILED_BINARY_PATH',
  ]) {
    delete env[key]
  }
  return env
}

function resolveSourceRoot(value: string | undefined, fallback: string): string {
  return path.resolve(value?.trim() || fallback)
}

function resolveOpenScienceCompiledBinaryPath(openScienceRoot: string): string {
  return path.join(
    openScienceRoot,
    'backend/cli/dist/@synsci',
    `openscience-${runtimePlatformName()}-${runtimeArchName()}`,
    'bin',
    process.platform === 'win32' ? 'openscience.exe' : 'openscience',
  )
}

function runtimePlatformName(): string {
  if (process.platform === 'win32') return 'windows'
  return process.platform
}

function runtimeArchName(): string {
  if (process.arch === 'x64') return 'x64'
  if (process.arch === 'arm64') return 'arm64'
  return process.arch
}

function assertDirectoryHasPackageJson(root: string, label: string): void {
  if (!existsSync(path.join(root, 'package.json'))) {
    throw new Error(`${label} package.json not found: ${path.join(root, 'package.json')}`)
  }
}

function assertFileExists(filePath: string, label: string): void {
  if (!existsSync(filePath)) {
    throw new Error(`${label} not found: ${filePath}`)
  }
  if (!statSync(filePath).isFile()) {
    throw new Error(`${label} is not a file: ${filePath}`)
  }
}

function resolveNode24RuntimeSource(): Node24RuntimeSource | null {
  const candidates = [
    ...resolveNode24Candidates(process.env.PROMA_OPEN_DESIGN_NODE24_PATH),
    ...splitPathList(process.env.PROMA_OPEN_DESIGN_RUNTIME_PATH_PREFIXES).flatMap(resolveNode24Candidates),
    ...resolveBundledNode24Candidates(),
    ...resolvePlaywrightGoNode24Candidates(),
  ]

  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (seen.has(candidate.nodePath)) continue
    seen.add(candidate.nodePath)
    const version = readNodeVersion(candidate.nodePath)
    if (version?.startsWith('v24.')) return { ...candidate, version }
  }
  return null
}

function resolveNode24Candidates(value: string | undefined): Node24RuntimeSourceCandidate[] {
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

function resolveBundledNode24Candidates(): Node24RuntimeSourceCandidate[] {
  const platformArch = `${process.platform}-${process.arch}`
  return [
    path.join(electronDir, 'dist', 'resources'),
    path.join(electronDir, 'resources'),
  ].flatMap((resourcesDir) => {
    const runtimeRoot = path.join(resourcesDir, 'runtimes', 'node24')
    return [
      {
        nodePath: path.join(runtimeRoot, platformArch, 'bin', getNodeBinaryName()),
        runtimeRoot: path.join(runtimeRoot, platformArch),
      },
      {
        nodePath: path.join(runtimeRoot, 'bin', getNodeBinaryName()),
        runtimeRoot,
      },
    ]
  })
}

function resolvePlaywrightGoNode24Candidates(): Node24RuntimeSourceCandidate[] {
  const roots = process.platform === 'darwin'
    ? [path.join(homedir(), 'Library', 'Caches', 'ms-playwright-go')]
    : [
        path.join(homedir(), '.cache', 'ms-playwright-go'),
        path.join(homedir(), 'AppData', 'Local', 'ms-playwright-go'),
      ]

  const candidates: Node24RuntimeSourceCandidate[] = []
  for (const root of roots) {
    if (!existsSync(root)) continue
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const runtimeRoot = path.join(root, entry.name)
      candidates.push({
        nodePath: path.join(runtimeRoot, getNodeBinaryName()),
        runtimeRoot,
      })
      candidates.push({
        nodePath: path.join(runtimeRoot, 'bin', getNodeBinaryName()),
        runtimeRoot,
      })
    }
  }
  return candidates.sort((a, b) => b.nodePath.localeCompare(a.nodePath))
}

function readNodeVersion(nodePath: string): string | null {
  try {
    if (!existsSync(nodePath)) return null
    return execFileSync(nodePath, ['--version'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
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

interface GateStep {
  label: string
  command: string
  args: string[]
  requireNode24?: boolean
  env?: NodeJS.ProcessEnv
}

interface Node24RuntimeSourceCandidate {
  nodePath: string
  runtimeRoot: string
}

interface Node24RuntimeSource extends Node24RuntimeSourceCandidate {
  version: string
}
