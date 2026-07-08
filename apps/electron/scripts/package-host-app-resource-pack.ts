import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import AdmZip from 'adm-zip'

interface CliOptions {
  id: string
  version: string
  sourceDir: string
  outDir: string
  name?: string
  resourceDirectoryName?: string
  archiveName?: string
}

interface ResourcePackResult {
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
  dependency: ResourcePackDependencyMetadata
}

interface ResourcePackDependencyMetadata {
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

interface ResourcePackFile {
  sourcePath: string
  relativePath: string
  bytes: number
}

const RESOURCE_PACK_MANIFEST_FILE = 'RESOURCE_PACK_MANIFEST.json'

function main(): void {
  const result = createResourcePack(parseArgs(process.argv.slice(2)))
  console.log(JSON.stringify(result, null, 2))
}

export function createResourcePack(options: CliOptions): ResourcePackResult {
  const id = normalizeRequiredOption(options.id, 'id')
  const version = normalizeRequiredOption(options.version, 'version')
  const sourceDir = path.resolve(options.sourceDir)
  const outDir = path.resolve(options.outDir)
  const name = options.name?.trim() || undefined
  const resourceDirectoryName = options.resourceDirectoryName?.trim() || id
  const archiveName = options.archiveName?.trim() || `${resourceDirectoryName}.zip`

  if (!existsSync(sourceDir) || !statSync(sourceDir).isDirectory()) {
    throw new Error(`resource source dir does not exist: ${sourceDir}`)
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(id)) throw new Error(`resource pack id is invalid: ${id}`)
  if (!/^[a-zA-Z0-9._-]+$/.test(resourceDirectoryName)) {
    throw new Error(`resource directory name is invalid: ${resourceDirectoryName}`)
  }

  const sourceRealPath = realpathSync(sourceDir)
  const resourceRoot = path.join(outDir, 'resource-packs', resourceDirectoryName)
  const manifestPath = path.join(resourceRoot, RESOURCE_PACK_MANIFEST_FILE)
  const archivePath = path.join(outDir, archiveName)
  const sourceFiles = collectResourceFiles(sourceDir, sourceRealPath)

  rmSync(resourceRoot, { recursive: true, force: true })
  mkdirSync(resourceRoot, { recursive: true })

  for (const file of sourceFiles) {
    const destinationPath = path.join(resourceRoot, file.relativePath)
    mkdirSync(path.dirname(destinationPath), { recursive: true })
    copyFileSync(file.sourcePath, destinationPath)
  }

  const manifest = omitUndefinedValues({
    schemaVersion: 'host-app-resource-pack-v0',
    id,
    name,
    version,
    createdAt: new Date().toISOString(),
    fileCount: sourceFiles.length,
    uncompressedBytes: sourceFiles.reduce((total, file) => total + file.bytes, 0),
  })
  writeJson(manifestPath, manifest)

  const zip = new AdmZip()
  const packagedFiles = collectResourceFiles(resourceRoot, realpathSync(resourceRoot))
  for (const file of packagedFiles) {
    zip.addFile(`${resourceDirectoryName}/${file.relativePath}`, readFileSync(file.sourcePath))
  }
  mkdirSync(path.dirname(archivePath), { recursive: true })
  zip.writeZip(archivePath)

  const sha256 = sha256File(archivePath)
  const sizeBytes = statSync(archivePath).size

  return {
    id,
    version,
    resourceDirectoryName,
    resourceRoot,
    manifestPath,
    archivePath,
    sha256,
    sizeBytes,
    fileCount: packagedFiles.length,
    uncompressedBytes: packagedFiles.reduce((total, file) => total + file.bytes, 0),
    dependency: {
      id,
      ...(name ? { name } : {}),
      version,
      required: true,
      delivery: 'resource-pack',
      downloadUrl: pathToFileURL(archivePath).href,
      archiveType: 'zip',
      sha256,
      sizeBytes,
      resourceDirectoryName,
      manifestFileName: RESOURCE_PACK_MANIFEST_FILE,
    },
  }
}

function parseArgs(args: string[]): CliOptions {
  const values = new Map<string, string>()
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (!arg?.startsWith('--')) throw new Error(`unknown argument: ${arg}`)
    const key = arg.slice(2)
    const value = args[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`missing value for --${key}`)
    values.set(key, value)
    index += 1
  }

  return {
    id: values.get('id') ?? '',
    name: values.get('name'),
    version: values.get('version') ?? '',
    sourceDir: values.get('source-dir') ?? '',
    outDir: values.get('out-dir') ?? '',
    resourceDirectoryName: values.get('resource-directory-name'),
    archiveName: values.get('archive-name'),
  }
}

function normalizeRequiredOption(value: string, name: string): string {
  const normalized = value.trim()
  if (!normalized) throw new Error(`--${name} is required`)
  return normalized
}

function collectResourceFiles(rootDir: string, rootRealPath: string, relativeDir = ''): ResourcePackFile[] {
  const dirPath = path.join(rootDir, relativeDir)
  const entries = readdirSync(dirPath, { withFileTypes: true })
    .sort((left, right) => left.name.localeCompare(right.name))
  const files: ResourcePackFile[] = []

  for (const entry of entries) {
    const relativePath = path.join(relativeDir, entry.name)
    const sourcePath = path.join(rootDir, relativePath)
    const lstat = lstatSync(sourcePath)
    if (lstat.isDirectory()) {
      files.push(...collectResourceFiles(rootDir, rootRealPath, relativePath))
      continue
    }

    const realPath = realpathSync(sourcePath)
    if (!isPathInside(realPath, rootRealPath)) {
      throw new Error(`resource symlink escapes source dir: ${relativePath}`)
    }
    const realStat = statSync(realPath)
    if (!realStat.isFile()) {
      throw new Error(`resource entry is not a file: ${relativePath}`)
    }
    files.push({
      sourcePath: realPath,
      relativePath,
      bytes: realStat.size,
    })
  }

  return files
}

function isPathInside(childPath: string, parentPath: string): boolean {
  const relative = path.relative(path.resolve(parentPath), path.resolve(childPath))
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8')
}

function omitUndefinedValues(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, entryValue]) => entryValue !== undefined))
}

main()
