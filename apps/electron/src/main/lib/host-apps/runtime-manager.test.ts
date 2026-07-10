import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'
import type { HostAppManifest } from '@proma/shared'
import { HostAppRuntimeManager } from './runtime-manager'
import { readResourcePackInstalledRecord } from './resource-pack-installer'
import { buildHostAppEnv, resolveOpenDesignNamespace } from './security'

let tempDir: string | null = null
const testServers: Server[] = []

afterEach(async () => {
  while (testServers.length > 0) {
    const server = testServers.pop()
    if (server?.listening) await closeServer(server)
  }
  if (!tempDir) return
  rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('HostAppRuntimeManager lifecycle', () => {
  test('Given OpenDesign runtime inputs When starting Then PATH and namespace match the packaged environment', async () => {
    const root = makeTempRoot()
    const fakeBinDir = path.join(root, 'fake-runtime', 'bin')
    const markerPath = path.join(root, 'corepack-path.txt')
    const argsMarkerPath = path.join(root, 'corepack-args.txt')
    const hostStateDir = path.join(root, '.state')
    mkdirSync(path.join(root, 'vendor', 'open-design'), { recursive: true })
    mkdirSync(fakeBinDir, { recursive: true })
    writeFileSync(path.join(root, 'vendor', 'open-design', 'package.json'), '{"name":"open-design"}', 'utf-8')
    writeExecutable(path.join(fakeBinDir, 'node'), '#!/bin/sh\necho v24.11.1\n')
    writeExecutable(
      path.join(fakeBinDir, 'corepack'),
      [
        '#!/bin/sh',
        `printf '%s\\n' "$PATH" > ${shellQuote(markerPath)}`,
        `printf '%s\\n' "$@" > ${shellQuote(argsMarkerPath)}`,
        "trap 'exit 0' TERM INT",
        'while true; do /bin/sleep 1; done',
      ].join('\n'),
    )

    const sourceManifest = createOpenDesignRuntimeManifest()
    const sourceManifestWithNamespace: HostAppManifest = {
      ...sourceManifest,
      adapter: {
        ...sourceManifest.adapter,
        args: ['pnpm', 'tools-dev', 'run', 'web', '--namespace', '${openDesignNamespace}'],
      },
    }

    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir,
      allowedWorkspaceRoots: ['vendor'],
      manifests: [sourceManifestWithNamespace],
      runtimePathPrefixes: {
        'open-design': [fakeBinDir],
      },
    })

    const start = await manager.start('open-design')
    expect(start.ok).toBe(true)
    await waitForFile(markerPath)
    await waitForFile(argsMarkerPath)
    expect(readFileSync(markerPath, 'utf-8').trim().split(path.delimiter)[0]).toBe(fakeBinDir)
    const sourceArgs = readFileSync(argsMarkerPath, 'utf-8').trim().split('\n')
    const namespaceIndex = sourceArgs.indexOf('--namespace')
    const sourceNamespace = sourceArgs[namespaceIndex + 1]
    const packagedManifest: HostAppManifest = {
      ...sourceManifestWithNamespace,
      adapter: {
        ...sourceManifestWithNamespace.adapter,
        profile: 'packaged-headless',
      },
    }
    const packagedEnv = buildHostAppEnv(packagedManifest, { hostStateDir })

    expect(namespaceIndex).toBeGreaterThanOrEqual(0)
    expect(sourceNamespace).toBe(resolveOpenDesignNamespace(hostStateDir))
    expect(sourceNamespace).toBe(packagedEnv.OD_PACKAGED_NAMESPACE)

    const stop = await manager.stop('open-design')
    expect(stop.ok).toBe(true)
  })

  test('Given Host Agent access When OpenDesign starts and stops Then grant env follows only that process lifecycle', async () => {
    const root = makeTempRoot()
    const fakeBinDir = path.join(root, 'fake-runtime', 'bin')
    const markerPath = path.join(root, 'host-agent-env.txt')
    const tokenPath = path.join(root, 'private-grants', 'token')
    const hostStateDir = path.join(root, '.state')
    mkdirSync(path.join(root, 'vendor', 'open-design'), { recursive: true })
    mkdirSync(fakeBinDir, { recursive: true })
    writeFileSync(path.join(root, 'vendor', 'open-design', 'package.json'), '{"name":"open-design"}', 'utf-8')
    writeExecutable(path.join(fakeBinDir, 'node'), '#!/bin/sh\necho v24.11.1\n')
    writeExecutable(
      path.join(fakeBinDir, 'corepack'),
      [
        '#!/bin/sh',
        `printf '%s\\n%s\\n' "$PROMA_HOST_AGENT_BASE_URL" "$PROMA_HOST_AGENT_TOKEN_FILE" > ${shellQuote(markerPath)}`,
        "trap 'exit 0' TERM INT",
        'while true; do /bin/sleep 1; done',
      ].join('\n'),
    )

    const issued: Array<{ lifecycleId: string; workspaceRoots: readonly string[] }> = []
    const revoked: string[] = []
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir,
      allowedWorkspaceRoots: ['vendor'],
      manifests: [createOpenDesignRuntimeManifest()],
      runtimePathPrefixes: { 'open-design': [fakeBinDir] },
      hostAgentAccess: {
        issueForLaunch: async (input) => {
          issued.push(structuredClone(input))
          return {
            grantId: 'private-grant-id',
            env: {
              PROMA_HOST_AGENT_BASE_URL: 'http://127.0.0.1:43123',
              PROMA_HOST_AGENT_TOKEN_FILE: tokenPath,
            },
          }
        },
        revokeLifecycle: async (lifecycleId) => { revoked.push(lifecycleId) },
      },
    })

    const start = await manager.start('open-design')
    expect(start.ok).toBe(true)
    await waitForFile(markerPath)
    expect(readFileSync(markerPath, 'utf-8').trim().split('\n')).toEqual([
      'http://127.0.0.1:43123',
      tokenPath,
    ])
    expect(issued).toHaveLength(1)
    expect(issued[0]?.lifecycleId).toMatch(/^open-design-[a-f0-9-]{36}$/)
    const projectsRoot = realpathSync(path.join(hostStateDir, 'open-design', 'data', 'projects'))
    expect(issued[0]?.workspaceRoots).toEqual([projectsRoot])
    expect(lstatSync(projectsRoot).mode & 0o7777).toBe(0o700)
    expect(JSON.stringify(manager.get('open-design'))).not.toContain(tokenPath)
    expect(JSON.stringify(manager.get('open-design'))).not.toContain('43123')

    const stop = await manager.stop('open-design')
    expect(stop.ok).toBe(true)
    expect(revoked).toEqual([issued[0]!.lifecycleId])
  })

  test('Given OpenDesign sidecar health fails while parent process is alive When monitor runs Then state becomes error', async () => {
    const root = makeTempRoot()
    const fakeBinDir = path.join(root, 'fake-runtime', 'bin')
    mkdirSync(path.join(root, 'vendor', 'open-design'), { recursive: true })
    mkdirSync(fakeBinDir, { recursive: true })
    writeFileSync(path.join(root, 'vendor', 'open-design', 'package.json'), '{"name":"open-design"}', 'utf-8')
    writeExecutable(path.join(fakeBinDir, 'node'), '#!/bin/sh\necho v24.11.1\n')
    const daemon = await startOpenDesignHealthServer()
    const web = await startOpenDesignWebServer()
    const daemonUrl = serverUrl(daemon.server)
    const webUrl = serverUrl(web)
    writeOpenDesignCorepack(fakeBinDir, daemonUrl, webUrl)

    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [createOpenDesignRuntimeManifest()],
      runtimePathPrefixes: {
        'open-design': [fakeBinDir],
      },
      healthMonitorIntervalMs: 25,
    })

    const start = await manager.start('open-design')
    expect(start.ok).toBe(true)
    expect(start.app?.status).toBe('starting')
    const running = await waitForState(manager, 'open-design', 'running')
    expect(running.runtime?.daemonUrl).toBe(daemonUrl)
    expect(running.runtime?.webUrl).toBe(webUrl)
    await waitFor(() => daemon.healthHits() > 0, 'OpenDesign daemon health hit')
    const parentPid = running.runtime?.pid
    expect(typeof parentPid).toBe('number')
    expect(isPidAlive(parentPid)).toBe(true)

    await closeServer(daemon.server)
    removeTestServer(daemon.server)
    expect(isPidAlive(parentPid)).toBe(true)

    const failed = await waitForState(manager, 'open-design', 'error')
    expect(failed.lastError?.code).toBe('OPEN_DESIGN_HEALTH_FAILED')
    await waitFor(() => !isPidAlive(parentPid), 'OpenDesign parent process exit')
    expect(manager.get('open-design')?.lastError?.code).toBe('OPEN_DESIGN_HEALTH_FAILED')
  })

  test('Given OpenDesign packaged-headless profile override When starting Then uses the packaged profile command', async () => {
    const root = makeTempRoot()
    const fakeBinDir = path.join(root, 'fake-runtime', 'bin')
    const markerPath = path.join(root, 'headless-profile.txt')
    mkdirSync(path.join(root, 'vendor', 'open-design'), { recursive: true })
    mkdirSync(fakeBinDir, { recursive: true })
    writeFileSync(path.join(root, 'vendor', 'open-design', 'package.json'), '{"name":"open-design"}', 'utf-8')
    const web = await startOpenDesignWebServer()
    const webUrl = serverUrl(web)
    writeExecutable(
      path.join(fakeBinDir, 'headless'),
      [
        '#!/bin/sh',
        `printf 'packaged-headless\\n' > ${shellQuote(markerPath)}`,
        `printf '%s\\n' ' Open Design is running'`,
        `printf '%s\\n' ${shellQuote(` ➜ ${webUrl}`)}`,
        "trap 'exit 0' TERM INT",
        'while true; do /bin/sleep 1; done',
      ].join('\n'),
    )
    writeExecutable(
      path.join(fakeBinDir, 'source-dev'),
      [
        '#!/bin/sh',
        'exit 64',
      ].join('\n'),
    )

    const sourceManifest = createOpenDesignRuntimeManifest()
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [
        {
          ...sourceManifest,
          requirements: undefined,
          adapter: {
            ...sourceManifest.adapter,
            profile: 'source-dev',
            command: path.join(fakeBinDir, 'source-dev'),
            args: [],
            launchProfiles: {
              'packaged-headless': {
                profile: 'packaged-headless',
                command: path.join(fakeBinDir, 'headless'),
                args: [],
              },
            },
          },
        },
      ],
      adapterProfileOverrides: {
        'open-design': 'packaged-headless',
      },
      healthMonitorIntervalMs: 1000,
    })

    const start = await manager.start('open-design')
    expect(start.ok).toBe(true)
    await waitForFile(markerPath)
    const running = await waitForState(manager, 'open-design', 'running')
    expect(readFileSync(markerPath, 'utf-8').trim()).toBe('packaged-headless')
    expect(running.manifest?.adapter.profile).toBe('packaged-headless')
    expect(running.runtime?.webUrl).toBe(webUrl)

    const stop = await manager.stop('open-design')
    expect(stop.ok).toBe(true)
  })

  test('Given packaged profile is missing required artifacts When starting Then reports preflight error', async () => {
    const root = makeTempRoot()
    const fakeBinDir = path.join(root, 'fake-runtime', 'bin')
    const markerPath = path.join(root, 'should-not-spawn.txt')
    mkdirSync(path.join(root, 'vendor', 'open-design'), { recursive: true })
    mkdirSync(fakeBinDir, { recursive: true })
    writeFileSync(path.join(root, 'vendor', 'open-design', 'package.json'), '{"name":"open-design"}', 'utf-8')
    writeExecutable(
      path.join(fakeBinDir, 'headless'),
      [
        '#!/bin/sh',
        `printf 'spawned\\n' > ${shellQuote(markerPath)}`,
        'exit 0',
      ].join('\n'),
    )

    const sourceManifest = createOpenDesignRuntimeManifest()
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [
        {
          ...sourceManifest,
          requirements: undefined,
          adapter: {
            ...sourceManifest.adapter,
            profile: 'source-dev',
            command: 'source-dev',
            args: [],
            launchProfiles: {
              'packaged-headless': {
                profile: 'packaged-headless',
                command: path.join(fakeBinDir, 'headless'),
                args: [],
                requiredArtifacts: [
                  'apps/packaged/dist/headless.mjs',
                ],
              },
            },
          },
        },
      ],
      adapterProfileOverrides: {
        'open-design': 'packaged-headless',
      },
    })

    const start = await manager.start('open-design')

    expect(start.ok).toBe(false)
    expect(start.error?.code).toBe('HOST_APP_ARTIFACTS_MISSING')
    expect(start.error?.details).toContain('apps/packaged/dist/headless.mjs')
    expect(existsSync(markerPath)).toBe(false)
    expect(manager.get('open-design')?.status).toBe('error')
  })

  test('Given downloadable package is not standalone When starting Then it does not fall back to source profile', async () => {
    const root = makeTempRoot()
    const workspaceRoot = path.join(root, 'vendor', 'open-design')
    const markerPath = path.join(root, 'should-not-spawn.txt')
    mkdirSync(workspaceRoot, { recursive: true })
    writeFileSync(path.join(workspaceRoot, 'package.json'), '{"name":"open-design"}', 'utf-8')
    writeJson(path.join(workspaceRoot, 'SIMULATOR_MODULE_PACKAGE.json'), {
      schemaVersion: 'simulator-module-package-v0',
      id: 'open-design',
      runtimeManifest: 'SIMULATOR_RUNTIME_MANIFEST.json',
    })
    writeJson(path.join(workspaceRoot, 'SIMULATOR_RUNTIME_MANIFEST.json'), {
      schemaVersion: 'simulator-open-design-runtime-manifest-v0',
      id: 'open-design',
      mode: 'source-layout',
      standalone: false,
      dependencyMode: 'external-node-modules-required',
      runtime: {
        command: ['node', 'apps/packaged/dist/headless.mjs'],
      },
      unresolvedDependencies: {
        reason: 'fixture dependency tree missing',
      },
    })

    const sourceManifest = createOpenDesignRuntimeManifest()
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [
        {
          ...sourceManifest,
          requirements: undefined,
          installation: {
            source: 'downloadable',
            packageManifestPath: 'SIMULATOR_MODULE_PACKAGE.json',
            runtimeManifestPath: 'SIMULATOR_RUNTIME_MANIFEST.json',
          },
          adapter: {
            ...sourceManifest.adapter,
            command: 'bun',
            args: ['-e', `Bun.write(${JSON.stringify(markerPath)}, 'spawned')`],
          },
        },
      ],
    })

    const start = await manager.start('open-design')

    expect(start.ok).toBe(false)
    expect(start.error?.code).toBe('HOST_APP_PACKAGE_NOT_STANDALONE')
    expect(start.error?.details).toContain('external-node-modules-required')
    expect(start.error?.details).toContain('fixture dependency tree missing')
    expect(existsSync(markerPath)).toBe(false)
    expect(manager.get('open-design')?.status).toBe('error')
  })

  test('Given a required shared runtime pack is unavailable When starting Then it fails before spawning', async () => {
    const root = makeTempRoot()
    const workspaceRoot = path.join(root, 'vendor', 'openscience')
    const markerPath = path.join(root, 'should-not-spawn.txt')
    mkdirSync(workspaceRoot, { recursive: true })
    writeFileSync(path.join(workspaceRoot, 'package.json'), '{"name":"openscience"}', 'utf-8')
    writeExecutable(
      path.join(workspaceRoot, 'run-package.sh'),
      [
        '#!/bin/sh',
        `printf 'spawned\\n' > ${shellQuote(markerPath)}`,
        'exit 0',
      ].join('\n'),
    )

    const manifest = createLongRunningNativeManifest()
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [
        {
          ...manifest,
          adapter: {
            ...manifest.adapter,
            command: './run-package.sh',
            args: [],
          },
        },
      ],
      runtimeDependencyErrors: {
        openscience: {
          code: 'HOST_APP_RUNTIME_PACK_MISSING',
          message: 'OpenScience 缺少必需 runtime pack',
          details: 'Bun >=2.0.0: No usable Bun binary found in declared runtime pack resources',
        },
      },
    })

    const start = await manager.start('openscience')

    expect(start.ok).toBe(false)
    expect(start.error?.code).toBe('HOST_APP_RUNTIME_PACK_MISSING')
    expect(existsSync(markerPath)).toBe(false)
    expect(manager.get('openscience')?.status).toBe('error')
  })

  test('Given a required shared runtime pack is unavailable When installing Then it fails before downloading', async () => {
    const root = makeTempRoot()
    const manifest = createLongRunningNativeManifest()
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [
        {
          ...manifest,
          installation: {
            source: 'downloadable',
            downloadUrl: 'http://127.0.0.1:9/should-not-download.zip',
          },
        },
      ],
      runtimeDependencyErrors: {
        openscience: {
          code: 'HOST_APP_RUNTIME_PACK_MISSING',
          message: 'OpenScience 缺少必需 runtime pack',
          details: 'Bun >=2.0.0: No usable Bun binary found in declared runtime pack resources',
        },
      },
    })

    const install = await manager.install('openscience')

    expect(install.ok).toBe(false)
    expect(install.error?.code).toBe('HOST_APP_RUNTIME_PACK_MISSING')
    expect(install.error?.details).toContain('Bun >=2.0.0')
  })

  test('Given catalog runtime metadata When installing a module Then it installs runtime first and reports dependency status', async () => {
    const root = makeTempRoot()
    const hostStateDir = path.join(root, '.state')
    const resourcesDir = path.join(hostStateDir, 'resources')
    const moduleArchive = createZipArchive(root, { 'openscience/package.json': '{"name":"openscience"}' })
    const runtimeArchive = createExecutableZipArchive(root, 'bin/bun', '#!/bin/sh\necho 1.3.5\n')
    const platformArch = `${process.platform}-${process.arch}`
    const manifest = createLongRunningNativeManifest()
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir,
      allowedWorkspaceRoots: ['vendor'],
      resourcePackResourcesDirs: [resourcesDir],
      manifests: [{
        ...manifest,
        installation: {
          source: 'downloadable',
          downloadUrl: pathToFileURL(moduleArchive).toString(),
          archiveType: 'zip',
          expectedRootMarkers: ['package.json'],
          runtimeDependencies: [{ id: 'bun', name: 'Bun', version: '>=1.3.5', required: true }],
        },
      }],
      moduleCatalog: {
        schemaVersion: 'host-app-module-catalog-v0',
        packages: [],
        runtimePacks: [{
          id: 'bun', version: '1.3.5', resourceDirectoryName: 'bun', manifestFileName: 'RUNTIME_PACK_MANIFEST.json', artifacts: {
            [platformArch]: {
              downloadUrl: pathToFileURL(runtimeArchive).toString(),
              archiveType: 'zip',
              sha256: sha256File(runtimeArchive),
              sizeBytes: readFileSync(runtimeArchive).byteLength,
            },
          },
        }],
      },
      runtimeDependencyErrors: {
        openscience: { code: 'HOST_APP_RUNTIME_PACK_MISSING', message: 'missing Bun' },
      },
    })

    expect(manager.get('openscience')?.installation?.runtimeDependencyStatuses?.[0]).toMatchObject({
      id: 'bun', required: true, available: false, runtimePackId: 'bun',
    })
    const result = await manager.install('openscience')
    expect(result.ok).toBe(true)
    expect(result.app?.installation?.runtimeDependencyStatuses?.[0]).toMatchObject({
      id: 'bun', available: true, runtimePackId: 'bun', installedVersion: '1.3.5',
      runtimeRoot: path.join(resourcesDir, 'runtimes', 'bun', platformArch),
    })
    expect(existsSync(path.join(root, 'vendor', 'openscience', 'package.json'))).toBe(true)
  })

  test('Given a required external resource pack is unavailable When starting Then it fails before spawning', async () => {
    const root = makeTempRoot()
    const workspaceRoot = path.join(root, 'vendor', 'openscience')
    const markerPath = path.join(root, 'should-not-spawn-resource.txt')
    mkdirSync(workspaceRoot, { recursive: true })
    writeFileSync(path.join(workspaceRoot, 'package.json'), '{"name":"openscience"}', 'utf-8')
    writeExecutable(
      path.join(workspaceRoot, 'run-package.sh'),
      [
        '#!/bin/sh',
        `printf 'spawned\\n' > ${shellQuote(markerPath)}`,
        'exit 0',
      ].join('\n'),
    )

    const manifest = createLongRunningNativeManifest()
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [
        {
          ...manifest,
          adapter: {
            ...manifest.adapter,
            command: './run-package.sh',
            args: [],
          },
        },
      ],
      resourceDependencyErrors: {
        openscience: {
          code: 'HOST_APP_RESOURCE_PACK_MISSING',
          message: 'OpenScience 缺少必需 resource pack',
          details: 'OpenScience skills >=1.0.0: No usable OpenScience skills manifest found',
        },
      },
    })

    const start = await manager.start('openscience')

    expect(start.ok).toBe(false)
    expect(start.error?.code).toBe('HOST_APP_RESOURCE_PACK_MISSING')
    expect(existsSync(markerPath)).toBe(false)
    expect(manager.get('openscience')?.status).toBe('error')
  })

  test('Given a required external resource pack is unavailable When installing Then it fails before downloading', async () => {
    const root = makeTempRoot()
    const manifest = createLongRunningNativeManifest()
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [
        {
          ...manifest,
          installation: {
            source: 'downloadable',
            downloadUrl: 'http://127.0.0.1:9/should-not-download.zip',
          },
        },
      ],
      resourceDependencyErrors: {
        openscience: {
          code: 'HOST_APP_RESOURCE_PACK_MISSING',
          message: 'OpenScience 缺少必需 resource pack',
          details: 'OpenScience skills >=1.0.0: No usable OpenScience skills manifest found',
        },
      },
    })

    const install = await manager.install('openscience')

    expect(install.ok).toBe(false)
    expect(install.error?.code).toBe('HOST_APP_RESOURCE_PACK_MISSING')
    expect(install.error?.details).toContain('OpenScience skills >=1.0.0')
  })

  test('Given missing required external resource pack has catalog metadata When installing Then it installs the resource pack before the module package', async () => {
    const root = makeTempRoot()
    const hostStateDir = path.join(root, '.state')
    const resourcesDir = path.join(hostStateDir, 'resources')
    const moduleArchivePath = createZipArchive(root, {
      'openscience/package.json': '{"name":"openscience"}',
    })
    const resourceArchivePath = createZipArchive(root, {
      'openscience-skills/RESOURCE_PACK_MANIFEST.json': JSON.stringify({
        schemaVersion: 'host-app-resource-pack-v0',
        id: 'openscience-skills',
        version: '1.0.0',
      }),
      'openscience-skills/skills/SKILL.md': '# OpenScience skill',
    })
    const manifest = createLongRunningNativeManifest()
    const progressMessages: string[] = []
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir,
      allowedWorkspaceRoots: ['vendor'],
      resourcePackResourcesDirs: [resourcesDir],
      manifests: [
        {
          ...manifest,
          installation: {
            source: 'downloadable',
            downloadUrl: pathToFileURL(moduleArchivePath).toString(),
            archiveType: 'zip',
            expectedRootMarkers: ['package.json'],
            resourceDependencies: [
              {
                id: 'openscience-skills',
                name: 'OpenScience skills',
                version: '>=1.0.0',
                required: true,
                delivery: 'resource-pack',
                downloadUrl: pathToFileURL(resourceArchivePath).toString(),
                archiveType: 'zip',
                sha256: sha256File(resourceArchivePath),
                sizeBytes: readFileSync(resourceArchivePath).byteLength,
                resourceDirectoryName: 'openscience-skills',
                manifestFileName: 'RESOURCE_PACK_MANIFEST.json',
              },
            ],
          },
        },
      ],
      resourceDependencyErrors: {
        openscience: {
          code: 'HOST_APP_RESOURCE_PACK_MISSING',
          message: 'OpenScience 缺少必需 resource pack',
          details: 'OpenScience skills >=1.0.0: No usable OpenScience skills manifest found',
        },
      },
    })

    expect(manager.get('openscience')?.installation?.resourceDependencyStatuses?.[0]).toMatchObject({
      id: 'openscience-skills',
      name: 'OpenScience skills',
      required: true,
      delivery: 'resource-pack',
      requestedVersion: '>=1.0.0',
      available: false,
    })

    const install = await manager.install('openscience', {
      onProgress: (payload) => {
        if (payload.message) progressMessages.push(payload.message)
      },
    })

    expect(install.ok).toBe(true)
    expect(install.app?.installation?.state).toBe('available')
    expect(install.app?.installation?.resourceDependencyStatuses?.[0]).toMatchObject({
      id: 'openscience-skills',
      name: 'OpenScience skills',
      required: true,
      delivery: 'resource-pack',
      requestedVersion: '>=1.0.0',
      available: true,
      installedVersion: '1.0.0',
      resourceRoot: path.join(resourcesDir, 'resource-packs', 'openscience-skills'),
    })
    expect(progressMessages).toContain('安装资源包 OpenScience skills')
    expect(readFileSync(path.join(root, 'vendor', 'openscience', 'package.json'), 'utf-8')).toContain('openscience')
    expect(readFileSync(
      path.join(resourcesDir, 'resource-packs', 'openscience-skills', 'skills', 'SKILL.md'),
      'utf-8',
    )).toBe('# OpenScience skill')
    expect(readResourcePackInstalledRecord(hostStateDir, 'openscience-skills')).toMatchObject({
      schemaVersion: 'host-app-resource-pack-installed-v0',
      id: 'openscience-skills',
      name: 'OpenScience skills',
      version: '1.0.0',
      requestedVersion: '>=1.0.0',
      sha256: sha256File(resourceArchivePath),
      resourceRoot: path.join(resourcesDir, 'resource-packs', 'openscience-skills'),
      manifestPath: path.join(resourcesDir, 'resource-packs', 'openscience-skills', 'RESOURCE_PACK_MANIFEST.json'),
    })
    expect(manager.get('openscience')?.lastError).toBeUndefined()
  })

  test('Given standalone downloadable package runtime manifest When starting Then package root drives cwd and command', async () => {
    const root = makeTempRoot()
    const workspaceRoot = path.join(root, 'vendor', 'open-design')
    const markerPath = path.join(root, 'package-cwd.txt')
    mkdirSync(workspaceRoot, { recursive: true })
    writeFileSync(path.join(workspaceRoot, 'package.json'), '{"name":"open-design"}', 'utf-8')
    writeExecutable(
      path.join(workspaceRoot, 'run-package.sh'),
      [
        '#!/bin/sh',
        `printf '%s\\n' "$PWD" > ${shellQuote(markerPath)}`,
        "trap 'exit 0' TERM INT",
        'while true; do /bin/sleep 1; done',
      ].join('\n'),
    )
    writeJson(path.join(workspaceRoot, 'SIMULATOR_MODULE_PACKAGE.json'), {
      schemaVersion: 'simulator-module-package-v0',
      id: 'open-design',
      runtimeManifest: 'SIMULATOR_RUNTIME_MANIFEST.json',
    })
    writeJson(path.join(workspaceRoot, 'SIMULATOR_RUNTIME_MANIFEST.json'), {
      schemaVersion: 'simulator-open-design-runtime-manifest-v0',
      id: 'open-design',
      mode: 'standalone',
      standalone: true,
      dependencyMode: 'bundled',
      runtime: {
        command: ['./run-package.sh'],
      },
      adapter: {
        type: 'native-host',
        profile: 'package-runtime',
        cwd: '.',
      },
      health: {
        type: 'none',
        timeoutMs: 1000,
      },
      requiredArtifacts: ['package.json', 'run-package.sh'],
    })

    const sourceManifest = createOpenDesignRuntimeManifest()
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [
        {
          ...sourceManifest,
          requirements: undefined,
          installation: {
            source: 'downloadable',
            packageManifestPath: 'SIMULATOR_MODULE_PACKAGE.json',
            runtimeManifestPath: 'SIMULATOR_RUNTIME_MANIFEST.json',
          },
        },
      ],
    })

    const start = await manager.start('open-design')

    expect(start.ok).toBe(true)
    await waitForFile(markerPath)
    expect(readFileSync(markerPath, 'utf-8').trim()).toBe(realpathSync(workspaceRoot))
    expect(manager.get('open-design')?.manifest?.adapter.profile).toBe('package-runtime')
    expect(manager.get('open-design')?.manifest?.requirements).toBeUndefined()

    const stop = await manager.stop('open-design')
    expect(stop.ok).toBe(true)
  })

  test('Given source manifest has strict runtime requirement When package runtime is standalone Then source requirement is not inherited', async () => {
    const root = makeTempRoot()
    const workspaceRoot = path.join(root, 'vendor', 'open-design')
    const markerPath = path.join(root, 'package-requirements.txt')
    mkdirSync(workspaceRoot, { recursive: true })
    writeFileSync(path.join(workspaceRoot, 'package.json'), '{"name":"open-design"}', 'utf-8')
    writeExecutable(
      path.join(workspaceRoot, 'run-package.sh'),
      [
        '#!/bin/sh',
        `printf 'started\\n' > ${shellQuote(markerPath)}`,
        "trap 'exit 0' TERM INT",
        'while true; do /bin/sleep 1; done',
      ].join('\n'),
    )
    writeJson(path.join(workspaceRoot, 'SIMULATOR_MODULE_PACKAGE.json'), {
      schemaVersion: 'simulator-module-package-v0',
      id: 'open-design',
      runtimeManifest: 'SIMULATOR_RUNTIME_MANIFEST.json',
    })
    writeJson(path.join(workspaceRoot, 'SIMULATOR_RUNTIME_MANIFEST.json'), {
      schemaVersion: 'simulator-open-design-runtime-manifest-v0',
      id: 'open-design',
      mode: 'standalone',
      standalone: true,
      dependencyMode: 'bundled',
      runtime: {
        command: ['./run-package.sh'],
      },
      adapter: {
        type: 'native-host',
        profile: 'package-runtime',
        cwd: '.',
      },
      health: {
        type: 'none',
        timeoutMs: 1000,
      },
      requiredArtifacts: ['package.json', 'run-package.sh'],
    })

    const sourceManifest = createOpenDesignRuntimeManifest()
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [
        {
          ...sourceManifest,
          installation: {
            source: 'downloadable',
            packageManifestPath: 'SIMULATOR_MODULE_PACKAGE.json',
            runtimeManifestPath: 'SIMULATOR_RUNTIME_MANIFEST.json',
          },
          requirements: {
            runtimes: [
              {
                name: 'Impossible Node.js',
                command: 'node',
                versionArgs: ['--version'],
                minVersion: '999.0.0',
              },
            ],
          },
        },
      ],
    })

    const start = await manager.start('open-design')

    expect(start.ok).toBe(true)
    await waitForFile(markerPath)
    expect(manager.get('open-design')?.manifest?.requirements).toBeUndefined()

    const stop = await manager.stop('open-design')
    expect(stop.ok).toBe(true)
  })

  test('Given OpenDesign web UI health fails while daemon is alive When monitor runs Then state becomes error', async () => {
    const root = makeTempRoot()
    const fakeBinDir = path.join(root, 'fake-runtime', 'bin')
    mkdirSync(path.join(root, 'vendor', 'open-design'), { recursive: true })
    mkdirSync(fakeBinDir, { recursive: true })
    writeFileSync(path.join(root, 'vendor', 'open-design', 'package.json'), '{"name":"open-design"}', 'utf-8')
    writeExecutable(path.join(fakeBinDir, 'node'), '#!/bin/sh\necho v24.11.1\n')
    const daemon = await startOpenDesignHealthServer()
    const web = await startOpenDesignWebServer()
    const daemonUrl = serverUrl(daemon.server)
    const webUrl = serverUrl(web)
    writeOpenDesignCorepack(fakeBinDir, daemonUrl, webUrl)

    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [createOpenDesignRuntimeManifest()],
      runtimePathPrefixes: {
        'open-design': [fakeBinDir],
      },
      healthMonitorIntervalMs: 25,
    })

    const start = await manager.start('open-design')
    expect(start.ok).toBe(true)
    const running = await waitForState(manager, 'open-design', 'running')
    await waitFor(() => daemon.healthHits() > 0, 'OpenDesign daemon health hit')
    const parentPid = running.runtime?.pid
    expect(isPidAlive(parentPid)).toBe(true)

    await closeServer(web)
    removeTestServer(web)
    expect(isPidAlive(parentPid)).toBe(true)

    const failed = await waitForState(manager, 'open-design', 'error')
    expect(failed.lastError?.code).toBe('OPEN_DESIGN_HEALTH_FAILED')
    expect(failed.lastError?.message).toContain('web UI')
    await waitFor(() => !isPidAlive(parentPid), 'OpenDesign parent process exit')
    expect(manager.get('open-design')?.lastError?.message).toContain('web UI')
  })

  test('Given managed process is stopped When child exits Then state remains stopped', async () => {
    const root = makeTempRoot()
    mkdirSync(path.join(root, 'vendor', 'openscience'), { recursive: true })
    writeFileSync(path.join(root, 'vendor', 'openscience', 'package.json'), '{"name":"openscience"}', 'utf-8')
    const manifest = createLongRunningNativeManifest()
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [manifest],
    })

    const start = await manager.start('openscience')
    expect(start.ok).toBe(true)
    expect(start.app?.status).toBe('running')
    expect(start.app?.runtime?.logPath).toContain(path.join(root, '.state', 'logs', 'openscience'))

    const stop = await manager.stop('openscience')

    expect(stop.ok).toBe(true)
    expect(stop.app?.status).toBe('stopped')
    await sleep(50)
    const state = manager.get('openscience')
    expect(state?.status).toBe('stopped')
    expect(state?.lastError?.code).not.toBe('HOST_APP_PROCESS_EXITED')
  })

  test('Given module is running When force install is requested Then update requires stopping first', async () => {
    const root = makeTempRoot()
    mkdirSync(path.join(root, 'vendor', 'openscience'), { recursive: true })
    writeFileSync(path.join(root, 'vendor', 'openscience', 'package.json'), '{"name":"openscience"}', 'utf-8')
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [createLongRunningNativeManifest()],
    })

    const start = await manager.start('openscience')
    expect(start.ok).toBe(true)

    const install = await manager.install('openscience', { force: true })

    expect(install.ok).toBe(false)
    expect(install.error?.code).toBe('HOST_APP_UPDATE_REQUIRES_STOP')
    expect(manager.get('openscience')?.status).toBe('running')

    const stop = await manager.stop('openscience')
    expect(stop.ok).toBe(true)
  })

  test('Given stopped downloadable module has last-known-good When rollback requested Then restores previous install', async () => {
    const root = makeTempRoot()
    const hostStateDir = path.join(root, '.state')
    const installedRoot = path.join(root, 'vendor', 'open-design')
    const backupRoot = path.join(hostStateDir, 'last-known-good', 'open-design', 'backup-1')
    mkdirSync(installedRoot, { recursive: true })
    mkdirSync(backupRoot, { recursive: true })
    writeFileSync(path.join(installedRoot, 'package.json'), '{"name":"v3-open-design"}', 'utf-8')
    writeFileSync(path.join(installedRoot, 'version.txt'), 'v3', 'utf-8')
    writeFileSync(path.join(backupRoot, 'package.json'), '{"name":"v2-open-design"}', 'utf-8')
    writeFileSync(path.join(backupRoot, 'version.txt'), 'v2', 'utf-8')
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir,
      allowedWorkspaceRoots: ['vendor'],
      manifests: [createDownloadableOpenDesignManifest()],
    })

    expect(manager.get('open-design')?.installation?.state).toBe('available')
    expect(manager.get('open-design')?.installation?.rollbackAvailable).toBe(true)

    const rollback = await manager.rollback('open-design')

    expect(rollback.ok).toBe(true)
    expect(rollback.app?.installation?.state).toBe('available')
    expect(rollback.app?.installation?.rollbackAvailable).toBe(false)
    expect(readFileSync(path.join(installedRoot, 'package.json'), 'utf-8')).toContain('v2-open-design')
    expect(readFileSync(path.join(installedRoot, 'version.txt'), 'utf-8')).toBe('v2')
    expect(existsSync(backupRoot)).toBe(false)
    expect(listHiddenRuntimeInstallDirs(path.join(root, 'vendor'))).toEqual([])
  })

  test('Given module is running When rollback requested Then rollback requires stopping first', async () => {
    const root = makeTempRoot()
    mkdirSync(path.join(root, 'vendor', 'openscience'), { recursive: true })
    writeFileSync(path.join(root, 'vendor', 'openscience', 'package.json'), '{"name":"openscience"}', 'utf-8')
    const manager = new HostAppRuntimeManager({
      simulatorRoot: root,
      hostStateDir: path.join(root, '.state'),
      allowedWorkspaceRoots: ['vendor'],
      manifests: [createDownloadableLongRunningNativeManifest()],
    })

    const start = await manager.start('openscience')
    expect(start.ok).toBe(true)

    const rollback = await manager.rollback('openscience')

    expect(rollback.ok).toBe(false)
    expect(rollback.error?.code).toBe('HOST_APP_ROLLBACK_REQUIRES_STOP')
    expect(manager.get('openscience')?.status).toBe('running')

    const stop = await manager.stop('openscience')
    expect(stop.ok).toBe(true)
  })
})

function makeTempRoot(): string {
  tempDir = mkdtempSync(path.join(tmpdir(), 'proma-host-app-runtime-'))
  return tempDir
}

function startOpenDesignHealthServer(): Promise<{ server: Server; healthHits: () => number }> {
  let healthHits = 0
  const server = createServer((request, response) => {
    if (request.url === '/api/health') {
      healthHits += 1
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true }))
      return
    }
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end('<html><body>ok</body></html>')
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      testServers.push(server)
      resolve({ server, healthHits: () => healthHits })
    })
  })
}

function startOpenDesignWebServer(): Promise<Server> {
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end('<html><body>ok</body></html>')
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      testServers.push(server)
      resolve(server)
    })
  })
}

function serverUrl(server: Server): string {
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('test server address unavailable')
  return `http://127.0.0.1:${address.port}`
}

function removeTestServer(server: Server): void {
  const index = testServers.indexOf(server)
  if (index >= 0) testServers.splice(index, 1)
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error)
      else resolve()
    })
  })
}

function writeExecutable(filePath: string, content: string): void {
  writeFileSync(filePath, `${content}\n`, 'utf-8')
  chmodSync(filePath, 0o755)
}

function writeJson(filePath: string, value: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8')
}

function createZipArchive(root: string, entries: Record<string, string>): string {
  const zip = new AdmZip()
  for (const [entryName, content] of Object.entries(entries)) {
    zip.addFile(entryName, Buffer.from(content, 'utf-8'))
  }
  const archivePath = path.join(root, `archive-${createHash('sha1').update(JSON.stringify(entries)).digest('hex')}.zip`)
  zip.writeZip(archivePath)
  return archivePath
}

function createExecutableZipArchive(root: string, entryName: string, content: string): string {
  const zip = new AdmZip()
  const platformArch = `${process.platform}-${process.arch}`
  const prefix = `runtimes/bun/${platformArch}`
  const packagedEntryName = `${prefix}/${entryName}`
  zip.addFile(packagedEntryName, Buffer.from(content, 'utf-8'))
  zip.addFile(`${prefix}/RUNTIME_PACK_MANIFEST.json`, Buffer.from(JSON.stringify({
    schemaVersion: 'host-app-runtime-pack-v0',
    id: 'bun',
    version: '1.3.5',
    platformArch,
    runtimeDirectoryName: 'bun',
  }), 'utf-8'))
  const entry = zip.getEntry(packagedEntryName)
  if (!entry) throw new Error('failed to create executable zip entry')
  entry.header.attr = 0o100755 * 65536
  const archivePath = path.join(root, `runtime-${Date.now()}.zip`)
  zip.writeZip(archivePath)
  return archivePath
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function writeOpenDesignCorepack(fakeBinDir: string, daemonUrl: string, webUrl: string): void {
  writeExecutable(
    path.join(fakeBinDir, 'corepack'),
    [
      '#!/bin/sh',
      `printf '%s\\n' ${shellQuote(JSON.stringify({
        started: {
          daemon: { status: { url: daemonUrl } },
          web: { status: { url: webUrl } },
        },
      }))}`,
      "trap 'exit 0' TERM INT",
      'while true; do /bin/sleep 1; done',
    ].join('\n'),
  )
}

async function waitForFile(filePath: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (existsSync(filePath)) return
    await sleep(25)
  }
  throw new Error(`Timed out waiting for ${filePath}`)
}

async function waitForState(
  manager: HostAppRuntimeManager,
  id: 'open-design' | 'openscience',
  status: string,
) {
  const deadline = Date.now() + 5000
  let lastState = manager.get(id)
  while (Date.now() < deadline) {
    lastState = manager.get(id)
    if (lastState?.status === status) return lastState
    await sleep(25)
  }
  throw new Error(`Timed out waiting for ${id} status=${status}: ${JSON.stringify(lastState)}`)
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (predicate()) return
    await sleep(25)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function isPidAlive(pid: number | undefined): boolean {
  if (pid == null) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function listHiddenRuntimeInstallDirs(parentDir: string): string[] {
  if (!existsSync(parentDir)) return []
  return readdirSync(parentDir).filter((entry) => (
    entry.includes('.open-design.rollback-current-') ||
    entry.includes('.open-design.installing-') ||
    entry.includes('.open-design.previous-')
  ))
}

function createDownloadableOpenDesignManifest(): HostAppManifest {
  const manifest = createOpenDesignRuntimeManifest()
  return {
    ...manifest,
    installation: {
      source: 'downloadable',
      downloadUrl: 'file:///unused-open-design.zip',
      archiveType: 'zip',
      expectedRootMarkers: ['package.json'],
    },
  }
}

function createDownloadableLongRunningNativeManifest(): HostAppManifest {
  const manifest = createLongRunningNativeManifest()
  return {
    ...manifest,
    installation: {
      source: 'downloadable',
      downloadUrl: 'file:///unused-openscience.zip',
      archiveType: 'zip',
      expectedRootMarkers: ['package.json'],
    },
  }
}

function createOpenDesignRuntimeManifest(): HostAppManifest {
  return {
    schemaVersion: 'module-manifest-v0',
    id: 'open-design',
    name: 'OpenDesign',
    kind: 'external-workspace',
    workspacePath: 'vendor/open-design',
    adapter: {
      type: 'open-design-sidecars',
      command: 'corepack',
      args: ['pnpm', 'tools-dev', 'run', 'web'],
    },
    ui: {
      mode: 'embedded-localhost',
      route: '/host-apps/open-design',
      title: 'OpenDesign',
    },
    permissions: {
      filesystem: {
        read: ['vendor/open-design'],
        write: [],
      },
      network: {
        loopback: true,
        external: 'ask',
      },
      secrets: 'none',
      process: {
        spawn: 'host-only',
      },
      hostApi: {
        allowedMethods: ['hostApps.status'],
      },
    },
    lifecycle: {
      autostart: false,
      restartPolicy: 'manual',
      shutdown: 'host-managed',
    },
    installation: {
      source: 'bundled-source',
    },
    requirements: {
      runtimes: [
        {
          name: 'Node.js',
          command: 'node',
          versionArgs: ['--version'],
          minVersion: '24.0.0',
          maxVersionExclusive: '25.0.0',
        },
      ],
    },
    health: {
      type: 'none',
      timeoutMs: 1000,
    },
  }
}

function createLongRunningNativeManifest(): HostAppManifest {
  return {
    schemaVersion: 'module-manifest-v0',
    id: 'openscience',
    name: 'OpenScience',
    kind: 'external-workspace',
    workspacePath: 'vendor/openscience',
    adapter: {
      type: 'native-host',
      command: 'bun',
      args: ['-e', 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000)'],
    },
    ui: {
      mode: 'embedded-localhost',
      route: '/host-apps/openscience',
      title: 'OpenScience',
    },
    permissions: {
      filesystem: {
        read: ['vendor/openscience'],
        write: [],
      },
      network: {
        loopback: true,
        external: 'ask',
      },
      secrets: 'none',
      process: {
        spawn: 'host-only',
      },
      hostApi: {
        allowedMethods: ['hostApps.status'],
      },
    },
    lifecycle: {
      autostart: false,
      restartPolicy: 'manual',
      shutdown: 'host-managed',
    },
    installation: {
      source: 'bundled-source',
    },
    health: {
      type: 'none',
      timeoutMs: 1000,
    },
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
