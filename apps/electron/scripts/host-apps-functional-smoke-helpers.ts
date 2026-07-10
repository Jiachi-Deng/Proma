import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs'
import path from 'node:path'

export type SmokeStatus = 'PASS' | 'SKIP' | 'BLOCKED' | 'FAIL'

export interface SmokeCheck {
  id: string
  status: SmokeStatus
  reason?: string
  evidence?: Record<string, unknown>
}

export interface LaunchMetrics {
  label: 'first-launch' | 'second-launch'
  durationMs: number
  downloadBytes: number | null
  diskBytes: number
  artifactRoot: string | null
}

export function extractArtifactRoot(output: string): string | null {
  const matches = [...output.matchAll(/keeping artifacts at (.+)$/gm)]
  return matches.at(-1)?.[1]?.trim() || null
}

export function outputChecks(output: string): SmokeCheck[] {
  const ok = /\[smoke:host-apps-install[^\]]*\] ok/.test(output)
  const list = output.match(/proma:active:available[^\n]*/)?.[0]
  return [
    {
      id: 'proma-remains-available',
      status: ok && Boolean(list?.includes('proma:active:available')) ? 'PASS' : 'FAIL',
      reason: ok ? undefined : 'existing install smoke did not complete successfully',
      evidence: list ? { list } : undefined,
    },
    {
      id: 'open-design-install-start-iframe-stop',
      status: ok && Boolean(list?.includes('open-design:stopped:available')) ? 'PASS' : 'FAIL',
      reason: ok ? undefined : 'OpenDesign lifecycle/iframe assertions did not complete',
    },
    {
      id: 'openscience-install-start-iframe-stop',
      status: ok && Boolean(list?.includes('openscience:stopped:available')) ? 'PASS' : 'FAIL',
      reason: ok ? undefined : 'OpenScience lifecycle/iframe assertions did not complete',
    },
  ]
}

export function assertIsolatedLayout(root: string): SmokeCheck[] {
  const resolvedRoot = realpathSync(root)
  const expected = {
    userData: path.join(resolvedRoot, 'user-data'),
    hostState: path.join(resolvedRoot, 'host-state'),
    simulator: path.join(resolvedRoot, 'simulator'),
    promaConfig: path.join(resolvedRoot, '.proma-dev'),
  }
  const checks: SmokeCheck[] = []

  for (const [name, candidate] of Object.entries(expected)) {
    const present = existsSync(candidate)
    const contained = path.relative(resolvedRoot, path.resolve(candidate)).split(path.sep)[0] !== '..'
    checks.push({
      id: `isolated-${name}`,
      status: present && contained ? 'PASS' : 'FAIL',
      reason: present ? (contained ? undefined : 'path escapes smoke root') : 'expected isolated path was not created',
      evidence: { path: candidate },
    })
  }

  const moduleRoot = path.join(expected.simulator, 'vendor')
  for (const id of ['open-design', 'openscience']) {
    const candidate = path.join(moduleRoot, id)
    checks.push({
      id: `isolated-module-data-${id}`,
      status: existsSync(candidate) ? 'PASS' : 'FAIL',
      reason: existsSync(candidate) ? undefined : 'installed module directory is missing',
      evidence: { path: candidate },
    })
  }

  const configSeparated = path.relative(expected.hostState, expected.promaConfig).split(path.sep)[0] === '..'
    && path.relative(moduleRoot, expected.promaConfig).split(path.sep)[0] === '..'
  checks.push({
    id: 'proma-agent-config-session-separated-from-modules',
    status: configSeparated ? 'PASS' : 'FAIL',
    reason: configSeparated ? undefined : 'Proma config/session root overlaps Host App state or module data',
    evidence: { promaConfig: expected.promaConfig, hostState: expected.hostState, moduleRoot },
  })
  return checks
}

export function directorySize(root: string): number {
  if (!existsSync(root)) return 0
  const info = lstatSync(root)
  if (info.isSymbolicLink()) return 0
  if (info.isFile()) return statSync(root).size
  return readdirSync(root).reduce((sum, name) => sum + directorySize(path.join(root, name)), 0)
}

