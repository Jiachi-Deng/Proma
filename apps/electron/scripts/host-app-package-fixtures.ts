import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import AdmZip from 'adm-zip'

export type HostAppFixtureId = 'open-design' | 'openscience'

export interface CreateHostAppModuleArchiveOptions {
  id: HostAppFixtureId
  fixturesDir: string
  archiveFileName?: string
}

export interface HostAppModuleArchiveFixture {
  archivePath: string
  sha256: string
  sizeBytes: number
  expectedRootMarkers: string[]
  packageManifestPath: string
  runtimeManifestPath: string
}

export const OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS = [
  'apps/packaged/dist/headless.mjs',
  'apps/daemon/dist/sidecar/index.js',
  'apps/web/dist/sidecar/index.js',
  'apps/web/.next/BUILD_ID',
  'apps/web/.next/required-server-files.json',
  'apps/web/.next/routes-manifest.json',
  'apps/web/.next/server/app-paths-manifest.json',
  'apps/web/.next/server/pages-manifest.json',
  'apps/web/.next/static',
  'packages/launcher-proto/dist/index.mjs',
  'packages/platform/dist/index.mjs',
  'packages/release/dist/index.mjs',
  'packages/sidecar/dist/index.mjs',
  'packages/sidecar-proto/dist/index.mjs',
] as const

export const HOST_APP_FIXTURE_REQUIRED_ARTIFACTS = OPEN_DESIGN_PACKAGED_HEADLESS_REQUIRED_ARTIFACTS
export const HOST_APP_FIXTURE_PACKAGE_MANIFEST = 'SIMULATOR_MODULE_PACKAGE.json'
export const HOST_APP_FIXTURE_RUNTIME_MANIFEST = 'SIMULATOR_RUNTIME_MANIFEST.json'
export const HOST_APP_FIXTURE_RUNTIME_ENTRY = 'fixture-runtime.mjs'

export function createHostAppModuleArchive(
  options: CreateHostAppModuleArchiveOptions,
): HostAppModuleArchiveFixture {
  mkdirSync(options.fixturesDir, { recursive: true })

  const zip = new AdmZip()
  const rootDir = options.id
  const expectedRootMarkers = getExpectedRootMarkers(options.id)

  zip.addFile(`${rootDir}/package.json`, Buffer.from(JSON.stringify({ name: options.id, private: true }), 'utf-8'))
  zip.addFile(`${rootDir}/README.md`, Buffer.from(`${options.id} install smoke fixture\n`, 'utf-8'))
  zip.addFile(`${rootDir}/${HOST_APP_FIXTURE_RUNTIME_ENTRY}`, Buffer.from(createFixtureRuntimeEntry(), 'utf-8'))
  zip.addFile(`${rootDir}/${HOST_APP_FIXTURE_PACKAGE_MANIFEST}`, Buffer.from(JSON.stringify({
    schemaVersion: 'simulator-module-package-v0',
    id: options.id,
    runtimeManifest: HOST_APP_FIXTURE_RUNTIME_MANIFEST,
  }, null, 2), 'utf-8'))
  zip.addFile(`${rootDir}/${HOST_APP_FIXTURE_RUNTIME_MANIFEST}`, Buffer.from(JSON.stringify({
    schemaVersion: 'simulator-fixture-runtime-manifest-v0',
    id: options.id,
    mode: 'standalone-fixture',
    standalone: true,
    dependencyMode: 'fixture-node-runtime',
    runtime: {
      command: [
        'node',
        HOST_APP_FIXTURE_RUNTIME_ENTRY,
        `\${hostStateDir}/${options.id}-fixture-runtime.txt`,
      ],
    },
    adapter: {
      type: 'native-host',
      profile: 'standalone-fixture',
      cwd: '.',
    },
    health: {
      type: 'none',
      timeoutMs: 1000,
    },
    requiredArtifacts: [
      'package.json',
      HOST_APP_FIXTURE_RUNTIME_ENTRY,
      HOST_APP_FIXTURE_PACKAGE_MANIFEST,
      HOST_APP_FIXTURE_RUNTIME_MANIFEST,
    ],
  }, null, 2), 'utf-8'))

  if (options.id === 'open-design') {
    for (const artifact of HOST_APP_FIXTURE_REQUIRED_ARTIFACTS) {
      zip.addFile(`${rootDir}/${artifact}`, Buffer.from(`fixture marker: ${artifact}\n`, 'utf-8'))
    }
  }

  const archivePath = path.join(options.fixturesDir, options.archiveFileName ?? `${options.id}.zip`)
  zip.writeZip(archivePath)

  return {
    archivePath,
    sha256: sha256File(archivePath),
    sizeBytes: statSync(archivePath).size,
    expectedRootMarkers,
    packageManifestPath: HOST_APP_FIXTURE_PACKAGE_MANIFEST,
    runtimeManifestPath: HOST_APP_FIXTURE_RUNTIME_MANIFEST,
  }
}

function getExpectedRootMarkers(id: HostAppFixtureId): string[] {
  const baseMarkers = [
    'package.json',
    HOST_APP_FIXTURE_RUNTIME_ENTRY,
    HOST_APP_FIXTURE_PACKAGE_MANIFEST,
    HOST_APP_FIXTURE_RUNTIME_MANIFEST,
  ]
  if (id !== 'open-design') return baseMarkers
  return [...baseMarkers, ...HOST_APP_FIXTURE_REQUIRED_ARTIFACTS]
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function createFixtureRuntimeEntry(): string {
  return [
    "import { writeFileSync } from 'node:fs'",
    '',
    'const markerPath = process.argv[2]',
    'if (markerPath) writeFileSync(markerPath, `${process.cwd()}\\n`, "utf-8")',
    "process.on('SIGINT', () => process.exit(0))",
    "process.on('SIGTERM', () => process.exit(0))",
    'setInterval(() => undefined, 1000)',
    '',
  ].join('\n')
}
