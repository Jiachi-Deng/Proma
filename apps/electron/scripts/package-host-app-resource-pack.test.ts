import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'
import { resolveResourcePackDependencies } from '../src/main/lib/host-apps/resource-packs'

const scriptPath = path.join(import.meta.dir, 'package-host-app-resource-pack.ts')
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const tempDir = tempDirs.pop()
    if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  }
})

describe('Host app resource pack package builder', () => {
  test('Given resource source directory When package CLI runs Then it writes a resource pack directory and archive', async () => {
    const root = makeTempDir('proma-resource-pack-')
    const sourceDir = path.join(root, 'source')
    const outDir = path.join(root, 'out')
    writeFile(path.join(sourceDir, 'templates', 'brief.json'), '{"title":"Brief"}\n')
    writeFile(path.join(sourceDir, 'skills', 'design.md'), '# Design\n')

    const result = await runPackageCli([
      '--id',
      'open-design-resources',
      '--name',
      'OpenDesign resources',
      '--version',
      '1.2.0',
      '--source-dir',
      sourceDir,
      '--out-dir',
      outDir,
    ])

    expect(result.exitCode).toBe(0)
    const output = JSON.parse(result.stdout) as {
      id: string
      version: string
      resourceDirectoryName: string
      resourceRoot: string
      manifestPath: string
      archivePath: string
      sha256: string
      sizeBytes: number
      fileCount: number
      uncompressedBytes: number
      dependency: {
        id: string
        name?: string
        version: string
        required: true
        delivery: 'resource-pack'
        downloadUrl: string
        archiveType: 'zip'
        sha256: string
        sizeBytes: number
        resourceDirectoryName: string
        manifestFileName: 'RESOURCE_PACK_MANIFEST.json'
      }
    }
    expect(output).toMatchObject({
      id: 'open-design-resources',
      version: '1.2.0',
      resourceDirectoryName: 'open-design-resources',
      resourceRoot: path.join(outDir, 'resource-packs', 'open-design-resources'),
      manifestPath: path.join(outDir, 'resource-packs', 'open-design-resources', 'RESOURCE_PACK_MANIFEST.json'),
      archivePath: path.join(outDir, 'open-design-resources.zip'),
      fileCount: 3,
    })
    expect(output.sha256).toBe(sha256File(output.archivePath))
    expect(output.sizeBytes).toBeGreaterThan(0)
    expect(output.uncompressedBytes).toBeGreaterThan(0)
    expect(output.dependency).toEqual({
      id: 'open-design-resources',
      name: 'OpenDesign resources',
      version: '1.2.0',
      required: true,
      delivery: 'resource-pack',
      downloadUrl: pathToFileURL(output.archivePath).href,
      archiveType: 'zip',
      sha256: output.sha256,
      sizeBytes: output.sizeBytes,
      resourceDirectoryName: 'open-design-resources',
      manifestFileName: 'RESOURCE_PACK_MANIFEST.json',
    })

    const manifest = JSON.parse(readFileSync(output.manifestPath, 'utf-8')) as {
      schemaVersion: string
      id: string
      name: string
      version: string
      fileCount: number
    }
    expect(manifest).toMatchObject({
      schemaVersion: 'host-app-resource-pack-v0',
      id: 'open-design-resources',
      name: 'OpenDesign resources',
      version: '1.2.0',
      fileCount: 2,
    })
    expect(existsSync(path.join(output.resourceRoot, 'templates', 'brief.json'))).toBe(true)
    expect(existsSync(path.join(output.resourceRoot, 'skills', 'design.md'))).toBe(true)

    const archiveEntries = new AdmZip(output.archivePath).getEntries().map((entry) => entry.entryName).sort()
    expect(archiveEntries).toEqual([
      'open-design-resources/RESOURCE_PACK_MANIFEST.json',
      'open-design-resources/skills/design.md',
      'open-design-resources/templates/brief.json',
    ])

    const resolution = resolveResourcePackDependencies([
      {
        id: 'open-design-resources',
        name: 'OpenDesign resources',
        version: '>=1.0.0 <2.0.0',
        required: true,
        delivery: 'resource-pack',
      },
    ], {
      resourcesDirs: [outDir],
    })
    expect(resolution.missingRequired).toEqual([])
    expect(resolution.availableResourceRoots).toEqual([output.resourceRoot])
  })

  test('Given resource source contains escaping symlink When package CLI runs Then it rejects the resource pack', async () => {
    const root = makeTempDir('proma-resource-pack-symlink-')
    const sourceDir = path.join(root, 'source')
    const outDir = path.join(root, 'out')
    const outsideFile = path.join(root, 'secret.txt')
    writeFile(path.join(sourceDir, 'README.md'), 'safe\n')
    writeFile(outsideFile, 'secret\n')
    symlinkSync(outsideFile, path.join(sourceDir, 'secret-link.txt'))

    const result = await runPackageCli([
      '--id',
      'openscience-skills',
      '--version',
      '1.0.0',
      '--source-dir',
      sourceDir,
      '--out-dir',
      outDir,
    ])

    expect(result.exitCode).not.toBe(0)
    expect(result.stderr).toContain('resource symlink escapes source dir')
    expect(existsSync(path.join(outDir, 'openscience-skills.zip'))).toBe(false)
  })
})

async function runPackageCli(args: string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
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

function writeFile(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf-8')
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}
