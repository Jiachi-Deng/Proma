#!/usr/bin/env bun
import { existsSync, readFileSync, statSync } from 'node:fs'

interface CliOptions {
  reportPaths: string[]
  json: boolean
}

export interface HostAppPackageSizeSummary {
  schemaVersion: 'host-app-package-size-summary-v0'
  reports: HostAppPackageSizeSummaryItem[]
}

export interface HostAppPackageSizeSummaryItem {
  id: string
  dependencyMode: string
  archiveSizeBytes: number | null
  resourcePackArchiveSizeBytes: number
  totalDownloadSizeBytes: number | null
  uncompressedBytes: number | null
  largestInputs: PackageSizeInputSummary[]
}

export interface PackageSizeInputSummary {
  category: string
  relativePath: string
  fileCount: number | null
  uncompressedBytes: number
  archiveSizeBytes: number | null
}

type JsonRecord = Record<string, unknown>

export function summarizeHostAppPackageSizeReports(reportPaths: string[]): HostAppPackageSizeSummary {
  return {
    schemaVersion: 'host-app-package-size-summary-v0',
    reports: reportPaths.map((reportPath) => summarizeReport(reportPath)),
  }
}

export function formatHostAppPackageSizeSummaryMarkdown(summary: HostAppPackageSizeSummary): string {
  const lines = [
    '| id | dependencyMode | archiveSizeBytes | resourcePackArchiveSizeBytes | totalDownloadSizeBytes | uncompressedBytes | largestInputs |',
    '| --- | --- | ---: | ---: | ---: | ---: | --- |',
    ...summary.reports.map((report) => [
      escapeMarkdownTableCell(report.id),
      escapeMarkdownTableCell(report.dependencyMode),
      formatNullableBytes(report.archiveSizeBytes),
      formatNullableBytes(report.resourcePackArchiveSizeBytes),
      formatNullableBytes(report.totalDownloadSizeBytes),
      formatNullableBytes(report.uncompressedBytes),
      escapeMarkdownTableCell(formatLargestInputs(report.largestInputs)),
    ].join(' | ')).map((row) => `| ${row} |`),
  ]

  return `${lines.join('\n')}\n`
}

function summarizeReport(reportPath: string): HostAppPackageSizeSummaryItem {
  const report = readJsonReport(reportPath)
  const totals = getRecord(report, 'totals')
  const archive = getRecord(report, 'archive')
  const resourcePacks = getObjectArray(report, 'resourcePacks')

  const archiveSizeBytes = getNumber(totals, 'archiveSizeBytes') ??
    getNumber(archive, 'sizeBytes') ??
    getNumber(report, 'archiveSizeBytes')
  const resourcePackArchiveSizeBytes = getNumber(totals, 'resourcePackArchiveSizeBytes') ??
    getNumber(report, 'resourcePackArchiveSizeBytes') ??
    sumResourcePackArchiveSizeBytes(resourcePacks)
  const totalDownloadSizeBytes = getNumber(totals, 'totalDownloadSizeBytes') ??
    getNumber(report, 'totalDownloadSizeBytes') ??
    deriveTotalDownloadSizeBytes(archiveSizeBytes, resourcePackArchiveSizeBytes)
  const uncompressedBytes = getNumber(totals, 'uncompressedBytes') ??
    getNumber(report, 'uncompressedBytes') ??
    sumInputUncompressedBytes(report)

  return {
    id: getString(report, 'id') ?? inferReportId(report),
    dependencyMode: getString(report, 'dependencyMode') ?? 'unknown',
    archiveSizeBytes,
    resourcePackArchiveSizeBytes,
    totalDownloadSizeBytes,
    uncompressedBytes,
    largestInputs: summarizeLargestInputs(report),
  }
}

function readJsonReport(reportPath: string): JsonRecord {
  if (!existsSync(reportPath)) throw new Error(`package size report not found: ${reportPath}`)
  if (!statSync(reportPath).isFile()) throw new Error(`package size report is not a file: ${reportPath}`)

  let value: unknown
  try {
    value = JSON.parse(readFileSync(reportPath, 'utf-8'))
  } catch (error) {
    throw new Error(`failed to parse package size report JSON: ${reportPath}: ${stringifyError(error)}`)
  }

  if (!isRecord(value)) throw new Error(`package size report must be a JSON object: ${reportPath}`)
  return value
}

function summarizeLargestInputs(report: JsonRecord): PackageSizeInputSummary[] {
  const explicitLargestInputs = getObjectArray(report, 'largestInputs')
  const fallbackInputs = getObjectArray(report, 'inputs')
  const inputs = explicitLargestInputs.length > 0
    ? explicitLargestInputs
    : [...fallbackInputs].sort(compareInputsByUncompressedBytes)

  return inputs.slice(0, 3).map((input) => ({
    category: getString(input, 'category') ?? 'unknown',
    relativePath: getString(input, 'relativePath') ?? getString(input, 'path') ?? '(unknown)',
    fileCount: getNumber(input, 'fileCount'),
    uncompressedBytes: getNumber(input, 'uncompressedBytes') ?? 0,
    archiveSizeBytes: getNumber(input, 'archiveSizeBytes'),
  }))
}

function compareInputsByUncompressedBytes(left: JsonRecord, right: JsonRecord): number {
  const sizeDiff = (getNumber(right, 'uncompressedBytes') ?? 0) - (getNumber(left, 'uncompressedBytes') ?? 0)
  if (sizeDiff !== 0) return sizeDiff
  return (getString(left, 'relativePath') ?? '').localeCompare(getString(right, 'relativePath') ?? '')
}

function sumResourcePackArchiveSizeBytes(resourcePacks: JsonRecord[]): number {
  return resourcePacks.reduce(
    (total, resourcePack) => total + (getNumber(resourcePack, 'sizeBytes') ?? getNumber(resourcePack, 'archiveSizeBytes') ?? 0),
    0,
  )
}

function deriveTotalDownloadSizeBytes(archiveSizeBytes: number | null, resourcePackArchiveSizeBytes: number): number | null {
  if (archiveSizeBytes !== null || resourcePackArchiveSizeBytes > 0) return (archiveSizeBytes ?? 0) + resourcePackArchiveSizeBytes
  return null
}

function sumInputUncompressedBytes(report: JsonRecord): number | null {
  const inputs = getObjectArray(report, 'inputs')
  if (inputs.length === 0) return null
  return inputs.reduce((total, input) => total + (getNumber(input, 'uncompressedBytes') ?? 0), 0)
}

function inferReportId(report: JsonRecord): string {
  const schemaVersion = getString(report, 'schemaVersion') ?? ''
  if (schemaVersion.includes('open-design')) return 'open-design'
  if (schemaVersion.includes('openscience')) return 'openscience'
  return 'unknown'
}

function formatLargestInputs(inputs: PackageSizeInputSummary[]): string {
  if (inputs.length === 0) return 'n/a'
  return inputs.map((input) => {
    const archiveSuffix = input.archiveSizeBytes === null ? '' : `/archive=${input.archiveSizeBytes}`
    return `${input.category}:${input.relativePath}=${input.uncompressedBytes}${archiveSuffix}`
  }).join('; ')
}

function formatNullableBytes(value: number | null): string {
  return value === null ? 'n/a' : String(value)
}

function escapeMarkdownTableCell(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ')
}

function getRecord(record: JsonRecord, key: string): JsonRecord | null {
  const value = record[key]
  return isRecord(value) ? value : null
}

function getObjectArray(record: JsonRecord, key: string): JsonRecord[] {
  const value = record[key]
  if (!Array.isArray(value)) return []
  return value.filter(isRecord)
}

function getString(record: JsonRecord | null, key: string): string | null {
  const value = record?.[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function getNumber(record: JsonRecord | null, key: string): number | null {
  const value = record?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringifyError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseArgs(args: string[]): CliOptions {
  const reportPaths: string[] = []
  let json = false

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--report') {
      reportPaths.push(readArgValue(args, index, '--report'))
      index += 1
      continue
    }
    if (arg?.startsWith('--report=')) {
      const value = arg.slice('--report='.length)
      if (!value) throw new Error('missing value for --report')
      reportPaths.push(value)
      continue
    }
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      printHelpAndExit()
    }
    throw new Error(`unknown argument: ${String(arg)}`)
  }

  if (reportPaths.length === 0) throw new Error('--report is required and can be repeated')
  return { reportPaths, json }
}

function readArgValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`missing value for ${flag}`)
  return value
}

function printHelpAndExit(): never {
  console.log([
    'Summarizes OpenDesign/OpenScience host app package size reports.',
    '',
    'Usage:',
    '  bun run scripts/summarize-host-app-package-sizes.ts --report <report.json> [--report <report.json>] [--json]',
  ].join('\n'))
  process.exit(0)
}

if (import.meta.main) {
  try {
    const options = parseArgs(process.argv.slice(2))
    const summary = summarizeHostAppPackageSizeReports(options.reportPaths)
    if (options.json) {
      console.log(JSON.stringify(summary, null, 2))
    } else {
      process.stdout.write(formatHostAppPackageSizeSummaryMarkdown(summary))
    }
  } catch (error) {
    console.error(stringifyError(error))
    process.exit(1)
  }
}
