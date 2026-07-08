import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'
import { OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS } from './host-app-package-fixtures'

const scriptPath = path.join(import.meta.dir, 'package-open-design-host-app.ts')
const tempDirs: string[] = []

afterEach(() => {
  for (const tempDir of tempDirs.splice(0)) {
    rmSync(tempDir, { recursive: true, force: true })
  }
})

describe('OpenDesign host app package builder', () => {
  test('Given OpenDesign required artifacts are missing When package CLI runs Then it fails with missing artifact details', async () => {
    const root = makeTempDir('proma-open-design-missing-')
    const openDesignRoot = path.join(root, 'open-design')
    const outDir = path.join(root, 'out')
    writeJson(path.join(openDesignRoot, 'package.json'), { name: 'open-design', private: true })

    const result = await runPackageCli(openDesignRoot, outDir)

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('OpenDesign packaged-headless build artifacts are missing.')
    expect(result.stderr).toContain('Missing:')
    expect(result.stderr).toContain(OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS[0])
    expect(existsSync(path.join(outDir, 'open-design-source-layout.zip'))).toBe(false)
    expect(existsSync(path.join(outDir, 'host-app-catalog.open-design.json'))).toBe(false)
  })

  test('Given minimal fake OpenDesign root with required markers When package CLI runs Then it writes catalog and source-layout zip', async () => {
    const root = makeTempDir('proma-open-design-package-')
    const openDesignRoot = path.join(root, 'open-design')
    const outDir = path.join(root, 'out')
    createMinimalOpenDesignRoot(openDesignRoot)

    const result = await runPackageCli(openDesignRoot, outDir)

    const archivePath = path.join(outDir, 'open-design-source-layout.zip')
    const catalogPath = path.join(outDir, 'host-app-catalog.open-design.json')
    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(existsSync(archivePath)).toBe(true)
    expect(existsSync(catalogPath)).toBe(true)

    const catalog = JSON.parse(readFileSync(catalogPath, 'utf-8')) as {
      packages: Array<{
        id: string
        installation: {
          downloadUrl: string
          archiveType: string
          sha256: string
          sizeBytes: number
          expectedRootMarkers: string[]
        }
      }>
    }
    const installation = catalog.packages[0]?.installation
    expect(catalog.packages[0]?.id).toBe('open-design')
    expect(installation?.downloadUrl).toBe(pathToFileURL(archivePath).toString())
    expect(installation?.archiveType).toBe('zip')
    expect(installation?.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(installation?.sizeBytes).toBeGreaterThan(0)
    expect(installation?.expectedRootMarkers).toContain('package.json')
    expect(installation?.expectedRootMarkers).toContain('pnpm-lock.yaml')
    expect(installation?.expectedRootMarkers).toContain('pnpm-workspace.yaml')
    expect(installation?.expectedRootMarkers).toContain('apps/daemon/bin/od.mjs')
    for (const artifact of OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS) {
      expect(installation?.expectedRootMarkers).toContain(artifact)
    }

    const entries = new AdmZip(archivePath).getEntries().map((entry) => entry.entryName)
    expect(entries.length).toBeGreaterThan(0)
    for (const entry of entries) {
      expect(entry.startsWith('open-design/')).toBe(true)
    }
    expect(entries).toContain('open-design/package.json')
    expect(entries).toContain('open-design/pnpm-lock.yaml')
    expect(entries).toContain('open-design/pnpm-workspace.yaml')
    expect(entries).toContain('open-design/apps/daemon/bin/od.mjs')
    expect(entries).toContain('open-design/apps/packaged/dist/headless.mjs')
    expect(entries).toContain('open-design/apps/web/.next/static/chunks/app.js')
    expect(entries).toContain('open-design/SIMULATOR_MODULE_PACKAGE.json')
  })
})

async function runPackageCli(
  openDesignRoot: string,
  outDir: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([
    process.execPath,
    scriptPath,
    '--open-design-root',
    openDesignRoot,
    '--out-dir',
    outDir,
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

function createMinimalOpenDesignRoot(openDesignRoot: string): void {
  writeJson(path.join(openDesignRoot, 'package.json'), { name: 'open-design', private: true })
  writeText(path.join(openDesignRoot, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  writeText(path.join(openDesignRoot, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n  - packages/*\n')
  writeText(path.join(openDesignRoot, 'apps/daemon/bin/od.mjs'), 'export {}\n')

  for (const artifact of OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS) {
    if (artifact === 'apps/web/.next/static') {
      writeText(path.join(openDesignRoot, artifact, 'chunks/app.js'), 'console.log("static fixture")\n')
      continue
    }
    writeText(path.join(openDesignRoot, artifact), `fixture marker: ${artifact}\n`)
  }
}

function writeJson(filePath: string, value: unknown): void {
  writeText(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf-8')
}
