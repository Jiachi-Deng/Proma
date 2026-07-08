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

export function createHostAppModuleArchive(
  options: CreateHostAppModuleArchiveOptions,
): HostAppModuleArchiveFixture {
  mkdirSync(options.fixturesDir, { recursive: true })

  const zip = new AdmZip()
  const rootDir = options.id
  const expectedRootMarkers = getExpectedRootMarkers(options.id)

  zip.addFile(`${rootDir}/package.json`, Buffer.from(JSON.stringify({ name: options.id, private: true }), 'utf-8'))
  zip.addFile(`${rootDir}/README.md`, Buffer.from(`${options.id} install smoke fixture\n`, 'utf-8'))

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
  }
}

function getExpectedRootMarkers(id: HostAppFixtureId): string[] {
  if (id !== 'open-design') return ['package.json']
  return ['package.json', ...HOST_APP_FIXTURE_REQUIRED_ARTIFACTS]
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}
