import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import AdmZip from 'adm-zip'

const scriptPath = path.join(import.meta.dir, 'analyze-openscience-host-app-package.ts')
const tempDirs: string[] = []

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

describe('OpenScience host app package analyzer', () => {
  test('Given source-layout and runtime pack zips When analyzer runs as JSON Then it reports package totals and category stats', async () => {
    const root = makeTempDir('proma-openscience-package-analysis-')
    const sourceZipPath = path.join(root, 'openscience-source-layout.zip')
    const runtimePackPath = path.join(root, 'openscience-runtime-node-modules.zip')

    const sourceZip = new AdmZip()
    addJson(sourceZip, 'openscience/package.json', { name: '@synsci/monorepo' })
    addText(sourceZip, 'openscience/backend/cli/src/index.ts', 'export const cli = true\n')
    addText(sourceZip, 'openscience/backend/cli/README.md', '# OpenScience CLI\n')
    addText(sourceZip, 'openscience/backend/cli/dist/index.js.map', '{"version":3}\n')
    addText(sourceZip, 'openscience/tooling/sdk/src/index.d.ts', 'export interface SdkFixture {}\n'.repeat(2))
    addText(sourceZip, 'openscience/frontend/workspace/dist/assets/index.js', 'console.log("workspace")\n'.repeat(3))
    addJson(sourceZip, 'openscience/node_modules/.bun/hono@4.10.7/node_modules/hono/package.json', {
      name: 'hono',
      version: '4.10.7',
    })
    addText(
      sourceZip,
      'openscience/node_modules/.bun/hono@4.10.7/node_modules/hono/dist/index.js',
      'export const hono = true\n',
    )
    addJson(sourceZip, 'openscience/node_modules/.bun/zod@4.1.8/node_modules/zod/package.json', {
      name: 'zod',
      version: '4.1.8',
    })
    addText(
      sourceZip,
      'openscience/node_modules/.bun/zod@4.1.8/node_modules/zod/index.d.ts',
      'export type ZodFixture = string\n'.repeat(8),
    )
    sourceZip.writeZip(sourceZipPath)

    const runtimeZip = new AdmZip()
    addJson(runtimeZip, 'openscience-runtime-node-modules/RESOURCE_PACK_MANIFEST.json', {
      id: 'openscience-runtime-node-modules',
    })
    addJson(
      runtimeZip,
      'openscience-runtime-node-modules/node_modules/.bun/@actions+http-client@1.0.0/node_modules/@actions/http-client/package.json',
      {
        name: '@actions/http-client',
        version: '1.0.0',
      },
    )
    addText(
      runtimeZip,
      'openscience-runtime-node-modules/node_modules/.bun/@actions+http-client@1.0.0/node_modules/@actions/http-client/index.js',
      'module.exports = {}\n'.repeat(20),
    )
    addJson(
      runtimeZip,
      'openscience-runtime-node-modules/node_modules/.bun/node_modules/direct/package.json',
      {
        name: 'direct',
        version: '0.1.0',
      },
    )
    addText(
      runtimeZip,
      'openscience-runtime-node-modules/node_modules/.bun/node_modules/direct/index.js',
      'export default 1\n',
    )
    runtimeZip.writeZip(runtimePackPath)

    const result = await runAnalyzerCli([
      '--source-zip',
      sourceZipPath,
      '--resource-zip',
      runtimePackPath,
      '--json',
      '--top',
      '3',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    const output = JSON.parse(result.stdout) as {
      schemaVersion: string
      totals: {
        archiveCount: number
        archiveSizeBytes: number
        fileCount: number
        uncompressedBytes: number
      }
      source: ArchiveOutput
      resourcePacks: ArchiveOutput[]
      largestTopLevelEntries: Array<{ name: string; archiveRole: string; uncompressedBytes: number }>
      largestBunPackages: Array<{ name: string; version: string | null; archiveRole: string }>
    }
    expect(output.schemaVersion).toBe('openscience-host-app-package-analysis-v0')
    expect(output.totals.archiveCount).toBe(2)
    expect(output.totals.archiveSizeBytes).toBeGreaterThan(0)
    expect(output.totals.fileCount).toBe(output.source.fileCount + output.resourcePacks[0]!.fileCount)
    expect(output.totals.uncompressedBytes).toBe(output.source.uncompressedBytes + output.resourcePacks[0]!.uncompressedBytes)
    expect(output.source.root).toBe('openscience')
    expect(output.resourcePacks[0]?.root).toBe('openscience-runtime-node-modules')
    expect(output.source.topLevelEntries[0]?.name).toBe('node_modules')
    expect(output.source.bunPackages.map((summary) => summary.name)).toEqual(['zod', 'hono'])
    expect(output.source.bunPackages[0]?.version).toBe('4.1.8')
    expect(output.resourcePacks[0]?.bunPackages[0]?.name).toBe('@actions/http-client')
    expect(output.resourcePacks[0]?.bunPackages[0]?.version).toBe('1.0.0')
    expect(output.resourcePacks[0]?.bunPackages.map((summary) => summary.bunKey)).toContain('direct-node_modules')
    expect(output.largestTopLevelEntries[0]?.name).toBe('node_modules')
    expect(output.largestBunPackages[0]).toMatchObject({
      name: '@actions/http-client',
      version: '1.0.0',
      archiveRole: 'resource-pack',
    })

    const sourceCategories = toCategoryMap(output.source.categorySummary)
    expect(sourceCategories.source?.fileCount).toBe(3)
    expect(sourceCategories.docs?.fileCount).toBe(1)
    expect(sourceCategories.maps?.fileCount).toBe(1)
    expect(sourceCategories.types?.fileCount).toBe(2)
  })

  test('Given source-layout zip When analyzer runs as text Then it prints a readable package report', async () => {
    const root = makeTempDir('proma-openscience-package-analysis-text-')
    const sourceZipPath = path.join(root, 'openscience-source-layout.zip')
    const sourceZip = new AdmZip()
    addJson(sourceZip, 'openscience/package.json', { name: '@synsci/monorepo' })
    addText(sourceZip, 'openscience/backend/cli/src/index.ts', 'export {}\n')
    addText(sourceZip, 'openscience/backend/cli/README.md', '# Docs\n')
    sourceZip.writeZip(sourceZipPath)

    const result = await runAnalyzerCli(['--zip', sourceZipPath, '--top', '1'])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('OpenScience Host App Package Analysis')
    expect(result.stdout).toContain('Total archive size:')
    expect(result.stdout).toContain('Largest top-level directories/packages across archives:')
    expect(result.stdout).toContain('Largest node_modules/.bun packages across archives:')
    expect(result.stdout).toContain('Top 1 files:')
    expect(result.stdout).toContain('openscience/package.json')
    expect(result.stdout).toContain('Source/docs/maps/types categories:')
    expect(result.stdout).toContain('- source:')
    expect(result.stdout).toContain('- docs:')
  })
})

interface ArchiveOutput {
  root: string | null
  fileCount: number
  uncompressedBytes: number
  topLevelEntries: Array<{ name: string; uncompressedBytes: number }>
  bunPackages: Array<{ name: string; version: string | null; bunKey: string; uncompressedBytes: number }>
  categorySummary: Array<{ category: string; fileCount: number; uncompressedBytes: number }>
}

async function runAnalyzerCli(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([
    process.execPath,
    scriptPath,
    ...args,
  ], {
    cwd: path.resolve(import.meta.dir, '..'),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

function makeTempDir(prefix: string): string {
  const tempDir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(tempDir)
  return tempDir
}

function toCategoryMap(
  summary: Array<{ category: string; fileCount: number; uncompressedBytes: number }>,
): Record<string, { fileCount: number; uncompressedBytes: number }> {
  return Object.fromEntries(summary.map((item) => [item.category, {
    fileCount: item.fileCount,
    uncompressedBytes: item.uncompressedBytes,
  }]))
}

function addJson(zip: AdmZip, entryName: string, value: unknown): void {
  addText(zip, entryName, `${JSON.stringify(value)}\n`)
}

function addText(zip: AdmZip, entryName: string, content: string): void {
  zip.addFile(entryName, Buffer.from(content, 'utf-8'))
}
