import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'
import { OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS } from './host-app-package-fixtures'

const scriptPath = path.join(import.meta.dir, 'package-open-design-host-app.ts')
const tempDirs: string[] = []

type DryRunPackageOutput = {
  runtimeManifest: {
    standalone: boolean
    dependencyMode: string
    runtime: { command: string[]; node: string | null; packageManager: string | null }
    dependencyLayout: {
      portable: boolean
      symlinkDependencyCount: number
      nonPortableReasons: string[]
      dependencies: Array<{
        name: string
        linkType: string
        linkTarget?: string
      }>
      copyPlan: {
        mode: string
        ready: boolean
        reason: string
        uniqueSourceCount: number
        blockedBy: string[]
        entries: Array<{
          name: string
          sourceKind: string
          sourcePath?: string
          destinationPath: string
          linkPath: string
          originalLinkTarget?: string
        }>
      }
    }
    standaloneReadiness: {
      status: string
      launchFromInstalledRoot: boolean
      installRootContract: {
        cwd: string
        command: string[]
        node: string | null
        dependencyModeRequired: string
      }
      copyPlanReady: boolean
      blockers: string[]
      nextSteps: string[]
    }
    unresolvedDependencies: {
      externalNodeModulesRequired: boolean
      reason: string
      copyPlanReady: boolean
      blockedBy: string[]
      nextSteps: string[]
      workspaceDependencies: string[]
      externalDependencies: string[]
    }
  }
  runtimeManifestSummary: {
    standalone: boolean
    externalDependencyCount: number
  }
}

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
          packageManifestPath: string
          runtimeManifestPath: string
          runtimeDependencies: Array<{
            id: string
            name?: string
            version?: string
            required?: boolean
          }>
          resourceDependencies: Array<{
            id: string
            name?: string
            required?: boolean
          }>
        }
      }>
    }
    const installation = catalog.packages[0]?.installation
    expect(catalog.packages[0]?.id).toBe('open-design')
    expect(installation?.downloadUrl).toBe(pathToFileURL(archivePath).toString())
    expect(installation?.archiveType).toBe('zip')
    expect(installation?.sha256).toMatch(/^[a-f0-9]{64}$/)
    expect(installation?.sizeBytes).toBeGreaterThan(0)
    expect(installation?.packageManifestPath).toBe('SIMULATOR_MODULE_PACKAGE.json')
    expect(installation?.runtimeManifestPath).toBe('SIMULATOR_RUNTIME_MANIFEST.json')
    expect(installation?.runtimeDependencies).toContainEqual({
      id: 'node',
      name: 'Node.js',
      version: '>=24 <25',
      required: true,
    })
    expect(installation?.resourceDependencies).toContainEqual({
      id: 'open-design-resources',
      name: 'OpenDesign resources',
      required: true,
    })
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
    expect(entries).toContain('open-design/SIMULATOR_RUNTIME_MANIFEST.json')
    const modulePackage = JSON.parse(new AdmZip(archivePath)
      .readAsText('open-design/SIMULATOR_MODULE_PACKAGE.json')) as {
      runtimeManifest: string
      runtimeDependencies: Array<{ id: string }>
      resourceDependencies: Array<{ id: string }>
    }
    expect(modulePackage.runtimeManifest).toBe('SIMULATOR_RUNTIME_MANIFEST.json')
    expect(modulePackage.runtimeDependencies).toContainEqual(expect.objectContaining({ id: 'node' }))
    expect(modulePackage.resourceDependencies).toContainEqual(expect.objectContaining({ id: 'open-design-resources' }))
  })

  test('Given minimal fake OpenDesign root When dry-run CLI runs Then it reports unresolved runtime dependencies without writing artifacts', async () => {
    const root = makeTempDir('proma-open-design-dry-run-')
    const openDesignRoot = path.join(root, 'open-design')
    const outDir = path.join(root, 'out')
    createMinimalOpenDesignRoot(openDesignRoot)

    const result = await runPackageCli(openDesignRoot, outDir, ['--dry-run'])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(existsSync(path.join(outDir, 'open-design-source-layout.zip'))).toBe(false)
    expect(existsSync(path.join(outDir, 'host-app-catalog.open-design.json'))).toBe(false)

    const output = JSON.parse(result.stdout) as DryRunPackageOutput
    expect(output.runtimeManifest.standalone).toBe(false)
    expect(output.runtimeManifest.dependencyMode).toBe('external-node-modules-required')
    expect(output.runtimeManifest.runtime.command).toEqual(['node', 'apps/packaged/dist/headless.mjs'])
    expect(output.runtimeManifest.runtime.node).toBe('~24')
    expect(output.runtimeManifest.runtime.packageManager).toBe('pnpm@10.33.2')
    expect(output.runtimeManifest.standaloneReadiness).toMatchObject({
      status: 'blocked',
      launchFromInstalledRoot: false,
      copyPlanReady: false,
      installRootContract: {
        cwd: '.',
        command: ['node', 'apps/packaged/dist/headless.mjs'],
        node: '~24',
        dependencyModeRequired: 'bundled-node-modules',
      },
    })
    expect(output.runtimeManifest.standaloneReadiness.nextSteps.some((step) => /installed root/i.test(step))).toBe(true)
    expect(output.runtimeManifest.unresolvedDependencies.externalNodeModulesRequired).toBe(true)
    expect(output.runtimeManifest.unresolvedDependencies.copyPlanReady).toBe(false)
    expect(output.runtimeManifest.unresolvedDependencies.reason).toContain('Copy plan readiness: not ready')
    expect(output.runtimeManifest.unresolvedDependencies.reason).toContain('Direct runtime dependency layout:')
    expect(output.runtimeManifest.unresolvedDependencies.reason).toContain('Next steps:')
    expect(output.runtimeManifest.unresolvedDependencies.workspaceDependencies).toContain('@open-design/daemon')
    expect(output.runtimeManifest.unresolvedDependencies.externalDependencies).toContain('next')
    expect(output.runtimeManifestSummary.standalone).toBe(false)
    expect(output.runtimeManifestSummary.externalDependencyCount).toBeGreaterThan(0)
  })

  test('Given fake OpenDesign root with pnpm symlinked dependency When dry-run CLI runs Then it reports non-portable layout and resolved-target copy plan', async () => {
    const root = makeTempDir('proma-open-design-layout-')
    const openDesignRoot = path.join(root, 'open-design')
    const outDir = path.join(root, 'out')
    createMinimalOpenDesignRoot(openDesignRoot)
    writeJson(path.join(openDesignRoot, 'node_modules/.pnpm/next@16.2.6/node_modules/next/package.json'), {
      name: 'next',
      version: '16.2.6',
    })
    createPackageNodeModulesSymlink(
      openDesignRoot,
      'apps/web',
      'next',
      '../../../node_modules/.pnpm/next@16.2.6/node_modules/next',
    )

    const result = await runPackageCli(openDesignRoot, outDir, ['--dry-run'])

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(existsSync(path.join(outDir, 'open-design-source-layout.zip'))).toBe(false)
    expect(existsSync(path.join(outDir, 'host-app-catalog.open-design.json'))).toBe(false)

    const output = JSON.parse(result.stdout) as DryRunPackageOutput
    const dependencyLayout = output.runtimeManifest.dependencyLayout
    const standaloneReadiness = output.runtimeManifest.standaloneReadiness
    const unresolvedDependencies = output.runtimeManifest.unresolvedDependencies
    const copyPlan = dependencyLayout.copyPlan
    const nextDependency = dependencyLayout.dependencies.find((dependency) => dependency.name === 'next')
    const nextCopyPlanEntry = copyPlan.entries.find((entry) => entry.name === 'next')

    expect(dependencyLayout.portable).toBe(false)
    expect(dependencyLayout.symlinkDependencyCount).toBeGreaterThan(0)
    expect(dependencyLayout.nonPortableReasons.some((reason) => /symlink/i.test(reason))).toBe(true)
    expect(dependencyLayout.nonPortableReasons.some((reason) => /pnpm|\.pnpm/i.test(reason))).toBe(true)
    expect(nextDependency).toMatchObject({
      name: 'next',
      linkType: 'symlink',
      linkTarget: '../../../node_modules/.pnpm/next@16.2.6/node_modules/next',
    })
    expect(copyPlan.mode).toBe('dereference-pnpm-symlinks')
    expect(copyPlan.ready).toBe(false)
    expect(copyPlan.reason).toMatch(/transitive/i)
    expect(copyPlan.reason).toMatch(/native/i)
    expect(copyPlan.reason).toMatch(/verify/i)
    expect(copyPlan.blockedBy.some((reason) => /transitive/i.test(reason))).toBe(true)
    expect(copyPlan.blockedBy.some((reason) => /native/i.test(reason) && /verif/i.test(reason))).toBe(true)
    expect(copyPlan.uniqueSourceCount).toBeGreaterThan(0)
    expect(standaloneReadiness.status).toBe('blocked')
    expect(standaloneReadiness.launchFromInstalledRoot).toBe(false)
    expect(standaloneReadiness.copyPlanReady).toBe(false)
    expect(standaloneReadiness.blockers.some((reason) => /transitive/i.test(reason))).toBe(true)
    expect(standaloneReadiness.blockers.some((reason) => /pnpm|\.pnpm/i.test(reason))).toBe(true)
    expect(standaloneReadiness.nextSteps.some((step) => /isolated|installed root/i.test(step))).toBe(true)
    expect(unresolvedDependencies.copyPlanReady).toBe(false)
    expect(unresolvedDependencies.blockedBy).toEqual(standaloneReadiness.blockers)
    expect(unresolvedDependencies.nextSteps).toEqual(standaloneReadiness.nextSteps)
    expect(unresolvedDependencies.reason).toContain('Copy plan readiness: not ready')
    expect(unresolvedDependencies.reason).toContain('Blockers:')
    expect(unresolvedDependencies.reason).toContain('transitive dependency closure')
    expect(nextCopyPlanEntry).toMatchObject({
      name: 'next',
      sourcePath: 'node_modules/.pnpm/next@16.2.6/node_modules/next',
      destinationPath: 'apps/web/node_modules/next',
      sourceKind: 'pnpm-store',
      linkPath: 'apps/web/node_modules/next',
      originalLinkTarget: '../../../node_modules/.pnpm/next@16.2.6/node_modules/next',
    })
    expect(nextCopyPlanEntry?.sourcePath).not.toBe(nextCopyPlanEntry?.linkPath)
    expect(nextCopyPlanEntry?.sourcePath).not.toBe('apps/web/node_modules/next')
  })
})

async function runPackageCli(
  openDesignRoot: string,
  outDir: string,
  extraArgs: string[] = [],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([
    process.execPath,
    scriptPath,
    '--open-design-root',
    openDesignRoot,
    '--out-dir',
    outDir,
    ...extraArgs,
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
  writeJson(path.join(openDesignRoot, 'package.json'), {
    name: 'open-design',
    private: true,
    packageManager: 'pnpm@10.33.2',
    engines: { node: '~24' },
  })
  writeText(path.join(openDesignRoot, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n')
  writeText(path.join(openDesignRoot, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n  - packages/*\n')
  writeJson(path.join(openDesignRoot, 'apps/packaged/package.json'), {
    name: '@open-design/packaged',
    dependencies: {
      '@open-design/daemon': 'workspace:*',
      '@open-design/web': 'workspace:*',
    },
  })
  writeJson(path.join(openDesignRoot, 'apps/web/package.json'), {
    name: '@open-design/web',
    dependencies: {
      next: '16.2.6',
      react: '18.3.1',
    },
  })
  writeText(path.join(openDesignRoot, 'apps/daemon/bin/od.mjs'), 'export {}\n')

  for (const artifact of OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS) {
    if (artifact === 'apps/web/.next/static') {
      writeText(path.join(openDesignRoot, artifact, 'chunks/app.js'), 'console.log("static fixture")\n')
      continue
    }
    writeText(path.join(openDesignRoot, artifact), `fixture marker: ${artifact}\n`)
  }
}

function createPackageNodeModulesSymlink(
  openDesignRoot: string,
  packageDirectory: string,
  dependencyName: string,
  target: string,
): void {
  const linkPath = path.join(openDesignRoot, packageDirectory, 'node_modules', ...dependencyName.split('/'))
  mkdirSync(path.dirname(linkPath), { recursive: true })
  symlinkSync(target, linkPath, 'dir')
}

function writeJson(filePath: string, value: unknown): void {
  writeText(filePath, `${JSON.stringify(value, null, 2)}\n`)
}

function writeText(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, content, 'utf-8')
}
