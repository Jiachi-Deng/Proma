#!/usr/bin/env bun
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import path from 'node:path'
import {
  assertIsolatedLayout,
  directorySize,
  extractArtifactRoot,
  outputChecks,
  type LaunchMetrics,
  type SmokeCheck,
} from './host-apps-functional-smoke-helpers'

const script = path.join(import.meta.dir, 'smoke-host-apps-install.ts')
const realPackages = process.argv.includes('--real-packages')
const forwardedArgs = realPackages
  ? ['--real-open-design-package', '--real-openscience-package', '--release-http-catalog']
  : []

const checks: SmokeCheck[] = []
const metrics: LaunchMetrics[] = []
const artifactRoots: string[] = []

for (const label of ['first-launch', 'second-launch'] as const) {
  const startedAt = performance.now()
  const run = await executeInstallSmoke(forwardedArgs)
  const durationMs = Math.round(performance.now() - startedAt)
  const artifactRoot = extractArtifactRoot(run.output)
  if (artifactRoot) artifactRoots.push(artifactRoot)
  checks.push(...outputChecks(run.output).map((check) => ({ ...check, id: `${label}:${check.id}` })))
  if (artifactRoot) checks.push(...assertIsolatedLayout(artifactRoot).map((check) => ({ ...check, id: `${label}:${check.id}` })))
  else checks.push({ id: `${label}:isolated-layout`, status: 'FAIL', reason: 'install smoke did not report an artifact root' })
  metrics.push({
    label,
    durationMs,
    downloadBytes: realPackages ? readDownloadedBytes(artifactRoot) : 0,
    diskBytes: artifactRoot ? directorySize(artifactRoot) : 0,
    artifactRoot,
  })
  if (run.exitCode !== 0) checks.push({ id: `${label}:process-exit`, status: 'FAIL', reason: `install smoke exited ${run.exitCode}` })
}

checks.push({
  id: 'same-state-stop-restart-recovery',
  status: 'BLOCKED',
  reason: 'smoke-host-apps-install.ts owns a fresh temporary root per invocation and has no state-root injection; two isolated launches are measured, but are not reported as same-state recovery',
})
checks.push({
  id: 'product-generation-and-research-flow',
  status: 'SKIP',
  reason: 'requires product credentials and deterministic product-level assertions that are not available to this smoke',
})
if (!realPackages) {
  checks.push({
    id: 'real-release-download',
    status: 'SKIP',
    reason: 'run with --real-packages to build, serve, download, install, and start real OpenDesign/OpenScience release packages',
  })
}

const result = {
  schemaVersion: 'host-apps-functional-smoke-result-v1',
  generatedAt: new Date().toISOString(),
  mode: realPackages ? 'real-release' : 'fixture',
  checks,
  metrics: {
    downloadBytes: metrics.reduce((sum, metric) => sum + (metric.downloadBytes ?? 0), 0),
    diskBytes: metrics.map(({ label, diskBytes }) => ({ label, diskBytes })),
    firstLaunchMs: metrics[0]?.durationMs ?? null,
    secondLaunchMs: metrics[1]?.durationMs ?? null,
    launches: metrics,
  },
}

console.log(JSON.stringify(result, null, 2))
if (checks.some((check) => check.status === 'FAIL')) process.exitCode = 1
if (process.env.PROMA_FUNCTIONAL_SMOKE_KEEP_ARTIFACTS !== '1') {
  for (const artifactRoot of artifactRoots) rmSync(artifactRoot, { recursive: true, force: true })
}

async function executeInstallSmoke(args: string[]): Promise<{ exitCode: number; output: string }> {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: path.resolve(import.meta.dir, '..'),
      env: { ...process.env, PROMA_SMOKE_KEEP_ARTIFACTS: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (chunk) => { output += String(chunk) })
    child.stderr.on('data', (chunk) => { output += String(chunk) })
    child.once('error', reject)
    child.once('close', (code) => resolve({ exitCode: code ?? 1, output }))
  })
}

function readDownloadedBytes(root: string | null): number | null {
  if (!root) return null
  const releaseRoot = path.join(root, 'fixtures', 'release-http')
  return directorySize(releaseRoot)
}
