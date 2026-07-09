import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const scriptPath = path.join(import.meta.dir, 'analyze-openscience-workspace-assets.ts')
const tempDirs: string[] = []

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

describe('OpenScience workspace asset analyzer', () => {
  test('Given workspace dist assets When analyzer runs as JSON Then it reports references, categories, and heavy signals', async () => {
    const dist = createFixtureDist()

    const result = await runAnalyzerCli([
      '--dist',
      dist,
      '--json',
      '--top',
      '10',
      '--max-unreferenced-files',
      '1',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')

    const output = JSON.parse(result.stdout) as {
      schemaVersion: string
      totals: {
        assetFileCount: number
        referencedAssetFileCount: number
        unreferencedAssetFileCount: number
      }
      largestFiles: Array<{ relativePath: string; category: string }>
      largestAssets: Array<{ relativePath: string; referencedBy: string[] }>
      unreferencedAssets: Array<{ relativePath: string }>
      categorySummary: Array<{ category: string; fileCount: number }>
      heavyAssetSignals: Array<{ id: string; fileCount: number }>
      thresholdFailures: Array<{ id: string }>
    }

    expect(output.schemaVersion).toBe('openscience-workspace-asset-analysis-v0')
    expect(output.totals.assetFileCount).toBe(8)
    expect(output.totals.referencedAssetFileCount).toBe(7)
    expect(output.totals.unreferencedAssetFileCount).toBe(1)
    expect(output.largestFiles[0]?.relativePath).toBe('assets/RDKit_minimal-testhash.wasm')
    expect(output.largestFiles[0]?.category).toBe('wasm')
    expect(output.largestAssets.find((asset) => asset.relativePath === 'assets/RDKit_minimal-testhash.wasm')?.referencedBy)
      .toContain('assets/index-testhash.js')
    expect(output.unreferencedAssets).toEqual([
      expect.objectContaining({ relativePath: 'assets/orphan-testhash.js' }),
    ])
    expect(output.categorySummary).toContainEqual(expect.objectContaining({
      category: 'font',
      fileCount: 1,
    }))
    expect(output.heavyAssetSignals).toContainEqual(expect.objectContaining({
      id: 'rdkit',
      fileCount: 1,
    }))
    expect(output.heavyAssetSignals).toContainEqual(expect.objectContaining({
      id: 'nerd-font',
      fileCount: 1,
    }))
    expect(output.thresholdFailures).toEqual([])
  })

  test('Given thresholds are exceeded When analyzer runs Then it exits nonzero and prints failures', async () => {
    const dist = createFixtureDist()

    const result = await runAnalyzerCli([
      '--dist',
      dist,
      '--top',
      '3',
      '--max-total-mib',
      '0.001',
      '--max-file-mib',
      '0.001',
      '--max-unreferenced-files',
      '0',
    ])

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toBe('')
    expect(result.stdout).toContain('OpenScience Workspace Asset Analysis')
    expect(result.stdout).toContain('Threshold failures:')
    expect(result.stdout).toContain('total-size')
    expect(result.stdout).toContain('max-file-size')
    expect(result.stdout).toContain('unreferenced-files')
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

function createFixtureDist(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'proma-openscience-workspace-assets-'))
  tempDirs.push(root)

  writeText(path.join(root, 'index.html'), [
    '<div id="root"></div>',
    '<script type="module" src="/assets/index-testhash.js"></script>',
  ].join('\n'))
  writeText(path.join(root, 'assets/index-testhash.js'), [
    'import "./chunk-testhash.js";',
    'const rdkit = "RDKit_minimal-testhash.wasm";',
    'const igv = "igv.esm-testhash.js";',
    'const worker = "pdf.worker.min-testhash.mjs";',
    'const terminal = "ghostty-web-testhash.js";',
    'const font = "IosevkaNerdFontMono-Regular-testhash.woff2";',
  ].join('\n'))
  writeText(path.join(root, 'assets/chunk-testhash.js'), 'console.log("chunk")\n')
  writeText(path.join(root, 'assets/orphan-testhash.js'), 'console.log("orphan")\n')
  writeBinary(path.join(root, 'assets/RDKit_minimal-testhash.wasm'), 8192)
  writeText(path.join(root, 'assets/igv.esm-testhash.js'), 'export const igv = true\n'.repeat(8))
  writeText(path.join(root, 'assets/pdf.worker.min-testhash.mjs'), 'export const worker = true\n'.repeat(8))
  writeText(path.join(root, 'assets/ghostty-web-testhash.js'), 'export const ghostty = true\n'.repeat(8))
  writeBinary(path.join(root, 'assets/IosevkaNerdFontMono-Regular-testhash.woff2'), 2048)

  return root
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf-8')
}

function writeBinary(filePath: string, bytes: number): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, Buffer.alloc(bytes, 1))
}
