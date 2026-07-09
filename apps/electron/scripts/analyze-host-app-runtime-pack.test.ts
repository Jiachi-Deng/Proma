import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import AdmZip from 'adm-zip'

const scriptPath = path.join(import.meta.dir, 'analyze-host-app-runtime-pack.ts')
const tempDirs: string[] = []

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

describe('Host app runtime pack analyzer', () => {
  test('Given runtime resource pack zip When analyzer runs as JSON Then it aggregates pnpm packages by size', async () => {
    const root = makeTempDir('proma-runtime-pack-analysis-')
    const archivePath = path.join(root, 'runtime-pack.zip')
    const zip = new AdmZip()
    addText(zip, 'open-design-runtime-node-modules/RESOURCE_PACK_MANIFEST.json', '{"id":"open-design-runtime-node-modules"}\n')
    addJson(zip, 'open-design-runtime-node-modules/node_modules/.pnpm/next@16.2.6/node_modules/next/package.json', {
      name: 'next',
      version: '16.2.6',
    })
    addText(
      zip,
      'open-design-runtime-node-modules/node_modules/.pnpm/next@16.2.6/node_modules/next/dist/server.js',
      'module.exports = "next-runtime-payload"\n'.repeat(4),
    )
    addText(
      zip,
      'open-design-runtime-node-modules/node_modules/.pnpm/next@16.2.6/node_modules/next/LICENSE.md',
      'license\n',
    )
    addJson(
      zip,
      'open-design-runtime-node-modules/node_modules/.pnpm/@next+swc-darwin-arm64@16.2.6/node_modules/@next/swc-darwin-arm64/package.json',
      {
        name: '@next/swc-darwin-arm64',
        version: '16.2.6',
      },
    )
    addBinary(
      zip,
      'open-design-runtime-node-modules/node_modules/.pnpm/@next+swc-darwin-arm64@16.2.6/node_modules/@next/swc-darwin-arm64/next-swc.darwin-arm64.node',
      256,
    )
    addJson(
      zip,
      'open-design-runtime-node-modules/node_modules/.pnpm/lucide-react@0.544.0_react@18.3.1/node_modules/lucide-react/package.json',
      {
        name: 'lucide-react',
        version: '0.544.0',
      },
    )
    addText(
      zip,
      'open-design-runtime-node-modules/node_modules/.pnpm/lucide-react@0.544.0_react@18.3.1/node_modules/lucide-react/dist/icons.js',
      'export const Icon = null\n',
    )
    zip.writeZip(archivePath)

    const result = await runAnalyzerCli(['--zip', archivePath, '--json', '--top', '2'])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    const output = JSON.parse(result.stdout) as {
      schemaVersion: string
      resourceRoot: string
      packages: Array<{
        name: string
        version: string | null
        uncompressedBytes: number
        categorySummary: Array<{ category: string; uncompressedBytes: number }>
      }>
      unmanagedEntries: { fileCount: number }
      candidateNotes: Array<{ packageName: string; risk: string }>
    }
    expect(output.schemaVersion).toBe('host-app-runtime-pack-analysis-v0')
    expect(output.resourceRoot).toBe('open-design-runtime-node-modules')
    expect(output.packages.map((summary) => summary.name)).toEqual([
      '@next/swc-darwin-arm64',
      'next',
    ])
    expect(output.packages[0]?.version).toBe('16.2.6')
    expect(output.packages[0]?.categorySummary[0]?.category).toBe('native-binary')
    expect(output.packages[1]?.categorySummary.map((summary) => summary.category)).toContain('javascript')
    expect(output.packages[1]?.categorySummary.map((summary) => summary.category)).toContain('legal-doc')
    expect(output.unmanagedEntries.fileCount).toBe(1)
    expect(output.candidateNotes).toContainEqual(expect.objectContaining({
      packageName: '@next/swc-darwin-arm64',
      risk: 'high',
    }))
    expect(output.candidateNotes).toContainEqual(expect.objectContaining({
      packageName: 'next',
      risk: 'high',
    }))
  })

  test('Given runtime resource pack zip When analyzer runs as text Then it prints a readable summary', async () => {
    const root = makeTempDir('proma-runtime-pack-analysis-text-')
    const archivePath = path.join(root, 'runtime-pack.zip')
    const zip = new AdmZip()
    addJson(zip, 'runtime/node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/package.json', {
      name: 'node-pty',
      version: '1.1.0',
    })
    addBinary(zip, 'runtime/node_modules/.pnpm/node-pty@1.1.0/node_modules/node-pty/build/Release/pty.node', 32)
    zip.writeZip(archivePath)

    const result = await runAnalyzerCli(['--zip', archivePath, '--top', '1'])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('Host App Runtime Pack Analysis')
    expect(result.stdout).toContain('Top 1 packages by uncompressed size:')
    expect(result.stdout).toContain('1. node-pty@1.1.0')
    expect(result.stdout).toContain('node-pty [high]')
  })
})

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

function addJson(zip: AdmZip, entryName: string, value: unknown): void {
  addText(zip, entryName, `${JSON.stringify(value)}\n`)
}

function addText(zip: AdmZip, entryName: string, content: string): void {
  zip.addFile(entryName, Buffer.from(content, 'utf-8'))
}

function addBinary(zip: AdmZip, entryName: string, byteLength: number): void {
  zip.addFile(entryName, Buffer.alloc(byteLength, 1))
}
