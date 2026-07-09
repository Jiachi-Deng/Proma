import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const scriptPath = path.join(import.meta.dir, 'summarize-host-app-package-sizes.ts')
const tempDirs: string[] = []

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

describe('Host app package size report summarizer', () => {
  test('Given OpenDesign and old OpenScience reports When CLI runs as JSON Then it emits stable summary fields', async () => {
    const root = makeTempDir('proma-host-app-package-size-summary-json-')
    const openDesignReportPath = path.join(root, 'open-design-package-size.json')
    const openScienceReportPath = path.join(root, 'openscience-package-size-old.json')

    writeJson(openDesignReportPath, {
      schemaVersion: 'simulator-open-design-package-size-report-v0',
      id: 'open-design',
      dependencyMode: 'linked-runtime-node-modules',
      archive: { sizeBytes: 100, compressionRatio: 0.1 },
      resourcePacks: [
        { id: 'open-design-runtime-node-modules', sizeBytes: 40, fileCount: 8, uncompressedBytes: 400 },
      ],
      totals: {
        archiveSizeBytes: 100,
        resourcePackArchiveSizeBytes: 40,
        totalDownloadSizeBytes: 140,
        uncompressedBytes: 1000,
      },
      largestInputs: [
        { category: 'source-directory', relativePath: 'apps/web/.next/standalone', fileCount: 12, uncompressedBytes: 500 },
        { category: 'resource-pack', relativePath: 'open-design-runtime-node-modules', fileCount: 8, uncompressedBytes: 400, archiveSizeBytes: 40 },
        { category: 'generated-metadata', relativePath: 'SIMULATOR_RUNTIME_MANIFEST.json', fileCount: 1, uncompressedBytes: 80 },
        { category: 'source-file', relativePath: 'package.json', fileCount: 1, uncompressedBytes: 20 },
      ],
    })
    writeJson(openScienceReportPath, {
      schemaVersion: 'simulator-openscience-package-size-report-v0',
      id: 'openscience',
      dependencyMode: 'externalized-runtime-node-modules',
      archive: { sizeBytes: 200, compressionRatio: 0.25 },
      resourcePacks: [
        { id: 'openscience-runtime-node-modules', sizeBytes: 75, fileCount: 10, uncompressedBytes: 600 },
      ],
      totals: {
        archiveSizeBytes: 200,
        uncompressedBytes: 1200,
      },
      inputs: [
        { category: 'source-directory', relativePath: 'backend/cli/src', fileCount: 4, uncompressedBytes: 150 },
        { category: 'resource-pack', relativePath: 'openscience-runtime-node-modules', fileCount: 10, uncompressedBytes: 600, archiveSizeBytes: 75 },
        { category: 'source-directory', relativePath: 'frontend/workspace/dist', fileCount: 3, uncompressedBytes: 450 },
      ],
    })

    const result = await runSummarizerCli([
      '--report',
      openDesignReportPath,
      '--report',
      openScienceReportPath,
      '--json',
    ])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    const output = JSON.parse(result.stdout) as {
      schemaVersion: string
      reports: Array<{
        id: string
        dependencyMode: string
        archiveSizeBytes: number | null
        resourcePackArchiveSizeBytes: number
        totalDownloadSizeBytes: number | null
        uncompressedBytes: number | null
        largestInputs: Array<{ category: string; relativePath: string; uncompressedBytes: number; archiveSizeBytes: number | null }>
      }>
    }
    expect(output).toEqual({
      schemaVersion: 'host-app-package-size-summary-v0',
      reports: [
        {
          id: 'open-design',
          dependencyMode: 'linked-runtime-node-modules',
          archiveSizeBytes: 100,
          resourcePackArchiveSizeBytes: 40,
          totalDownloadSizeBytes: 140,
          uncompressedBytes: 1000,
          largestInputs: [
            {
              category: 'source-directory',
              relativePath: 'apps/web/.next/standalone',
              fileCount: 12,
              uncompressedBytes: 500,
              archiveSizeBytes: null,
            },
            {
              category: 'resource-pack',
              relativePath: 'open-design-runtime-node-modules',
              fileCount: 8,
              uncompressedBytes: 400,
              archiveSizeBytes: 40,
            },
            {
              category: 'generated-metadata',
              relativePath: 'SIMULATOR_RUNTIME_MANIFEST.json',
              fileCount: 1,
              uncompressedBytes: 80,
              archiveSizeBytes: null,
            },
          ],
        },
        {
          id: 'openscience',
          dependencyMode: 'externalized-runtime-node-modules',
          archiveSizeBytes: 200,
          resourcePackArchiveSizeBytes: 75,
          totalDownloadSizeBytes: 275,
          uncompressedBytes: 1200,
          largestInputs: [
            {
              category: 'resource-pack',
              relativePath: 'openscience-runtime-node-modules',
              fileCount: 10,
              uncompressedBytes: 600,
              archiveSizeBytes: 75,
            },
            {
              category: 'source-directory',
              relativePath: 'frontend/workspace/dist',
              fileCount: 3,
              uncompressedBytes: 450,
              archiveSizeBytes: null,
            },
            {
              category: 'source-directory',
              relativePath: 'backend/cli/src',
              fileCount: 4,
              uncompressedBytes: 150,
              archiveSizeBytes: null,
            },
          ],
        },
      ],
    })
  })

  test('Given package size report When CLI runs without JSON Then it prints a Markdown table', async () => {
    const root = makeTempDir('proma-host-app-package-size-summary-markdown-')
    const reportPath = path.join(root, 'open-design-package-size.json')
    writeJson(reportPath, {
      schemaVersion: 'simulator-open-design-package-size-report-v0',
      id: 'open-design',
      dependencyMode: 'source-dev-online-materialized',
      archive: { sizeBytes: 300, compressionRatio: 0.3 },
      resourcePacks: [],
      totals: {
        archiveSizeBytes: 300,
        resourcePackArchiveSizeBytes: 0,
        totalDownloadSizeBytes: 300,
        uncompressedBytes: 1000,
      },
      largestInputs: [
        { category: 'source-directory', relativePath: 'apps/web', fileCount: 9, uncompressedBytes: 700 },
        { category: 'generated-metadata', relativePath: 'SIMULATOR_PACKAGE_SIZE_REPORT.json', fileCount: 1, uncompressedBytes: 120 },
      ],
    })

    const result = await runSummarizerCli(['--report', reportPath])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.stdout).toBe([
      '| id | dependencyMode | archiveSizeBytes | resourcePackArchiveSizeBytes | totalDownloadSizeBytes | uncompressedBytes | largestInputs |',
      '| --- | --- | ---: | ---: | ---: | ---: | --- |',
      '| open-design | source-dev-online-materialized | 300 | 0 | 300 | 1000 | source-directory:apps/web=700; generated-metadata:SIMULATOR_PACKAGE_SIZE_REPORT.json=120 |',
      '',
    ].join('\n'))
  })
})

async function runSummarizerCli(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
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

function writeJson(filePath: string, value: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`)
}
