#!/usr/bin/env bun
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

interface CliOptions {
  manifestPath: string
  requiredModules: string[]
  maxTotalArtifactBytes?: number
  json: boolean
  failIfNotReady: boolean
}

interface ReadinessCheck {
  id: string
  status: 'pass' | 'warn' | 'fail'
  message: string
}

interface ReleaseReadinessReport {
  schemaVersion: 'host-app-release-readiness-report-v0'
  manifestPath: string
  ready: boolean
  requiredModules: string[]
  moduleIds: string[]
  artifactCount: number
  totalArtifactBytes: number
  checks: ReadinessCheck[]
}

type JsonRecord = Record<string, unknown>

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  const report = inspectReleaseReadiness(options)
  if (options.json) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(formatReport(report))
  }
  if (options.failIfNotReady && !report.ready) process.exit(1)
}

export function inspectReleaseReadiness(options: {
  manifestPath: string
  requiredModules?: string[]
  maxTotalArtifactBytes?: number
}): ReleaseReadinessReport {
  const manifestPath = path.resolve(options.manifestPath)
  const requiredModules = [...new Set(options.requiredModules ?? [])].sort()
  const checks: ReadinessCheck[] = []
  const manifest = readJsonRecord(manifestPath)

  addCheck(checks, manifest.schemaVersion === 'host-app-release-assembly-v0', 'manifest.schemaVersion', 'release manifest schema is valid')

  const catalogPath = typeof manifest.catalogPath === 'string' ? manifest.catalogPath : ''
  const catalogSha256 = typeof manifest.catalogSha256 === 'string' ? manifest.catalogSha256 : ''
  const catalog = catalogPath ? readOptionalJsonRecord(catalogPath) : null
  addCheck(checks, Boolean(catalog), 'catalog.exists', catalogPath ? `catalog exists: ${catalogPath}` : 'catalogPath is missing')
  if (catalogPath && catalogSha256 && existsSync(catalogPath)) {
    addCheck(checks, sha256File(catalogPath) === catalogSha256, 'catalog.sha256', 'catalog sha256 matches manifest')
  } else {
    addCheck(checks, false, 'catalog.sha256', 'catalog sha256 cannot be verified')
  }

  const catalogPackages = Array.isArray(catalog?.packages) ? catalog.packages.filter(isRecord) : []
  const catalogModuleIds = catalogPackages
    .map((entry) => typeof entry.id === 'string' ? entry.id : '')
    .filter(Boolean)
    .sort()

  const artifacts = Array.isArray(manifest.artifacts) ? manifest.artifacts.filter(isRecord) : []
  const moduleArtifacts = artifacts.filter((artifact) => artifact.role === 'module-package')
  const moduleIds = [...new Set(moduleArtifacts
    .map((artifact) => typeof artifact.ownerId === 'string' ? artifact.ownerId : '')
    .filter(Boolean))].sort()
  const resourcePackArtifacts = artifacts.filter((artifact) => artifact.role === 'resource-pack')

  for (const requiredModule of requiredModules) {
    addCheck(
      checks,
      moduleIds.includes(requiredModule),
      `module.${requiredModule}.artifact`,
      `${requiredModule} module package artifact is present`,
    )
    addCheck(
      checks,
      catalogModuleIds.includes(requiredModule),
      `module.${requiredModule}.catalog`,
      `${requiredModule} catalog entry is present`,
    )
  }

  for (const catalogPackage of catalogPackages) {
    const moduleId = typeof catalogPackage.id === 'string' ? catalogPackage.id : 'unknown'
    const installation = isRecord(catalogPackage.installation) ? catalogPackage.installation : {}
    const resourceDependencies = Array.isArray(installation.resourceDependencies)
      ? installation.resourceDependencies.filter(isRecord).filter(shouldInspectResourceDependency)
      : []
    for (const dependency of resourceDependencies) {
      const dependencyId = typeof dependency.id === 'string' ? dependency.id : ''
      const checkPrefix = `module.${formatCheckSegment(moduleId)}.resourceDependency.${formatCheckSegment(dependencyId || 'unknown')}`
      addCheck(checks, Boolean(dependencyId), `${checkPrefix}.id`, `${moduleId} resource dependency id is present`)
      if (!dependencyId) continue
      const artifact = resourcePackArtifacts.find((candidate) =>
        candidate.ownerId === moduleId && candidate.dependencyId === dependencyId,
      )
      addCheck(
        checks,
        Boolean(artifact),
        `${checkPrefix}.artifact`,
        `${moduleId} resource dependency ${dependencyId} release artifact is present`,
      )
      if (!artifact) continue
      addCheck(
        checks,
        typeof dependency.downloadUrl === 'string' && artifact.url === dependency.downloadUrl,
        `${checkPrefix}.downloadUrl`,
        `${moduleId} resource dependency ${dependencyId} catalog URL matches release artifact`,
      )
      addCheck(
        checks,
        typeof dependency.sha256 === 'string' && artifact.sha256 === dependency.sha256,
        `${checkPrefix}.sha256`,
        `${moduleId} resource dependency ${dependencyId} catalog sha256 matches release artifact`,
      )
      addCheck(
        checks,
        typeof dependency.sizeBytes === 'number' && artifact.sizeBytes === dependency.sizeBytes,
        `${checkPrefix}.size`,
        `${moduleId} resource dependency ${dependencyId} catalog size matches release artifact`,
      )
    }
  }

  let totalArtifactBytes = 0
  for (const artifact of artifacts) {
    const label = formatArtifactLabel(artifact)
    const artifactPath = typeof artifact.path === 'string' ? artifact.path : ''
    const expectedSha256 = typeof artifact.sha256 === 'string' ? artifact.sha256 : ''
    const expectedSize = typeof artifact.sizeBytes === 'number' ? artifact.sizeBytes : undefined
    if (!artifactPath || !existsSync(artifactPath) || !statSync(artifactPath).isFile()) {
      addCheck(checks, false, `artifact.${label}.exists`, `${label} artifact file exists`)
      continue
    }
    const actualSize = statSync(artifactPath).size
    totalArtifactBytes += actualSize
    addCheck(checks, actualSize === expectedSize, `artifact.${label}.size`, `${label} artifact size matches manifest`)
    addCheck(checks, sha256File(artifactPath) === expectedSha256, `artifact.${label}.sha256`, `${label} artifact sha256 matches manifest`)
  }
  if (options.maxTotalArtifactBytes !== undefined) {
    addCheck(
      checks,
      totalArtifactBytes <= options.maxTotalArtifactBytes,
      'artifacts.totalSizeBudget',
      `total artifact bytes are within budget: ${totalArtifactBytes} <= ${options.maxTotalArtifactBytes}`,
    )
  }

  const provenance = isRecord(manifest.provenance) ? manifest.provenance : {}
  const sources = Array.isArray(provenance.sources) ? provenance.sources.filter(isRecord) : []
  for (const requiredModule of requiredModules) {
    const source = sources.find((candidate) => candidate.id === requiredModule)
    addCheck(
      checks,
      Boolean(source),
      `module.${requiredModule}.provenance`,
      `${requiredModule} release provenance source is present`,
    )
    addCheck(
      checks,
      isRecord(source?.packageProvenance) &&
        source?.packageProvenance.schemaVersion === 'simulator-host-app-package-provenance-v0',
      `module.${requiredModule}.packageProvenance`,
      `${requiredModule} package provenance is present`,
    )
  }

  const sizeSummary = isRecord(manifest.packageSizeSummary) ? manifest.packageSizeSummary : null
  if (sizeSummary) {
    const reports = Array.isArray(sizeSummary.reports) ? sizeSummary.reports.filter(isRecord) : []
    for (const requiredModule of requiredModules) {
      addCheck(
        checks,
        reports.some((report) => report.id === requiredModule && typeof report.totalDownloadSizeBytes === 'number'),
        `module.${requiredModule}.sizeSummary`,
        `${requiredModule} size summary is present`,
      )
    }
  } else {
    addWarning(checks, 'sizeSummary.missing', 'package size summary is not present in release manifest')
  }

  const releaseWarnings = Array.isArray(provenance.warnings) ? provenance.warnings : []
  if (releaseWarnings.length > 0) {
    addWarning(checks, 'provenance.warnings', `release provenance contains ${releaseWarnings.length} warning(s)`)
  }

  return {
    schemaVersion: 'host-app-release-readiness-report-v0',
    manifestPath,
    ready: checks.every((check) => check.status !== 'fail'),
    requiredModules,
    moduleIds,
    artifactCount: artifacts.length,
    totalArtifactBytes,
    checks,
  }
}

function addCheck(checks: ReadinessCheck[], condition: boolean, id: string, message: string): void {
  checks.push({ id, status: condition ? 'pass' : 'fail', message })
}

function addWarning(checks: ReadinessCheck[], id: string, message: string): void {
  checks.push({ id, status: 'warn', message })
}

function shouldInspectResourceDependency(dependency: JsonRecord): boolean {
  return dependency.delivery === 'resource-pack' || typeof dependency.downloadUrl === 'string'
}

function formatArtifactLabel(artifact: JsonRecord): string {
  const ownerId = typeof artifact.ownerId === 'string' ? artifact.ownerId : 'unknown'
  const role = typeof artifact.role === 'string' ? artifact.role : 'artifact'
  const dependencyId = typeof artifact.dependencyId === 'string' ? `.${artifact.dependencyId}` : ''
  return `${ownerId}.${role}${dependencyId}`.replace(/[^a-zA-Z0-9._-]/g, '-')
}

function formatCheckSegment(value: string): string {
  return (value || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '-')
}

function readJsonRecord(filePath: string): JsonRecord {
  const value = JSON.parse(readFileSync(filePath, 'utf-8')) as unknown
  if (!isRecord(value)) throw new Error(`JSON root is not an object: ${filePath}`)
  return value
}

function readOptionalJsonRecord(filePath: string): JsonRecord | null {
  try {
    return readJsonRecord(filePath)
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function formatReport(report: ReleaseReadinessReport): string {
  return [
    `ready: ${report.ready}`,
    `manifest: ${report.manifestPath}`,
    `modules: ${report.moduleIds.join(', ') || '(none)'}`,
    `artifacts: ${report.artifactCount}`,
    `artifactBytes: ${report.totalArtifactBytes}`,
    ...report.checks.map((check) => `${check.status.toUpperCase()} ${check.id}: ${check.message}`),
  ].join('\n')
}

function parseArgs(args: string[]): CliOptions {
  let manifestPath = ''
  const requiredModules: string[] = []
  let maxTotalArtifactBytes: number | undefined
  let json = false
  let failIfNotReady = false

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--manifest') {
      manifestPath = readArgValue(args, index, '--manifest')
      index += 1
      continue
    }
    if (arg?.startsWith('--manifest=')) {
      manifestPath = readEqualsArgValue(arg, '--manifest=')
      continue
    }
    if (arg === '--require-module') {
      requiredModules.push(readArgValue(args, index, '--require-module'))
      index += 1
      continue
    }
    if (arg?.startsWith('--require-module=')) {
      requiredModules.push(readEqualsArgValue(arg, '--require-module='))
      continue
    }
    if (arg === '--max-total-artifact-mib') {
      maxTotalArtifactBytes = parseMiB(readArgValue(args, index, '--max-total-artifact-mib'), '--max-total-artifact-mib')
      index += 1
      continue
    }
    if (arg?.startsWith('--max-total-artifact-mib=')) {
      maxTotalArtifactBytes = parseMiB(readEqualsArgValue(arg, '--max-total-artifact-mib='), '--max-total-artifact-mib')
      continue
    }
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--fail-if-not-ready') {
      failIfNotReady = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      printHelpAndExit()
    }
    throw new Error(`unknown argument: ${String(arg)}`)
  }

  if (!manifestPath) throw new Error('--manifest is required')
  return { manifestPath, requiredModules, maxTotalArtifactBytes, json, failIfNotReady }
}

function readArgValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`missing value for ${flag}`)
  return value
}

function readEqualsArgValue(arg: string, prefix: string): string {
  const value = arg.slice(prefix.length)
  if (!value) throw new Error(`missing value for ${prefix.slice(0, -1)}`)
  return value
}

function parseMiB(value: string, flag: string): number {
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${flag} expects a non-negative number`)
  }
  return Math.floor(parsed * 1024 * 1024)
}

function printHelpAndExit(): never {
  console.log([
    'Inspects a Host App release manifest for release-readiness signals.',
    '',
    'Usage:',
    '  bun run scripts/inspect-host-app-release-readiness.ts --manifest <host-app-release-manifest.json> [--require-module <id>] [--max-total-artifact-mib <mib>] [--json] [--fail-if-not-ready]',
  ].join('\n'))
  process.exit(0)
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
