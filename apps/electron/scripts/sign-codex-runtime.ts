#!/usr/bin/env bun

import {
  createHash,
  createPrivateKey,
  randomUUID,
  sign as signEd25519,
} from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import {
  CODEX_RUNTIME_SIGNATURE_SCHEMA_VERSION,
  createCodexRuntimeSignatureMessage,
  parseRuntimeArtifactCatalogJson,
  selectCompatibleCodexRuntimeArtifact,
  type CodexRuntimeSignatureEnvelope,
} from '../src/main/lib/agent-runtimes/codex/artifacts'

interface SignOptions {
  catalogPath: string
  archivePath: string
  privateKeyPath: string
  outputPath: string
}

export interface SignCodexRuntimeResult {
  schemaVersion: 'codex-runtime-signing-result-v1'
  keyId: string
  outputPath: string
  archiveSha256: string
  archiveSizeBytes: number
  messageSha256: string
}

export async function signCodexRuntimeArtifact(
  options: SignOptions,
): Promise<SignCodexRuntimeResult> {
  const catalogPath = await requireRegularFile(options.catalogPath, 'catalog')
  const archivePath = await requireRegularFile(options.archivePath, 'archive')
  const privateKeyPath = await requirePrivateKeyFile(options.privateKeyPath)
  const outputPath = path.resolve(requireValue(options.outputPath, 'out'))
  if (outputPath === privateKeyPath) throw new Error('Signature output must not overwrite the private key')

  const catalog = parseRuntimeArtifactCatalogJson(await readFile(catalogPath, 'utf-8'))
  const artifact = selectCompatibleCodexRuntimeArtifact(catalog)
  const archiveMetadata = await stat(archivePath)
  const archiveSha256 = await sha256File(archivePath)
  if (archiveMetadata.size !== artifact.sizeBytes) {
    throw new Error(`Runtime archive size does not match catalog: expected ${artifact.sizeBytes}, actual ${archiveMetadata.size}`)
  }
  if (archiveSha256 !== artifact.sha256) {
    throw new Error('Runtime archive SHA-256 does not match catalog')
  }

  const privateKey = createPrivateKey(await readFile(privateKeyPath))
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Runtime signing key must be an Ed25519 private key')
  }

  const message = createCodexRuntimeSignatureMessage(artifact)
  const signature = signEd25519(null, message, privateKey)
  if (signature.byteLength !== 64) throw new Error('Ed25519 signer returned an invalid signature length')
  const envelope: CodexRuntimeSignatureEnvelope = {
    schemaVersion: CODEX_RUNTIME_SIGNATURE_SCHEMA_VERSION,
    algorithm: 'ed25519',
    keyId: artifact.detachedSignature.keyId,
    signature: signature.toString('base64'),
  }
  await writeJsonAtomic(outputPath, envelope)

  return {
    schemaVersion: 'codex-runtime-signing-result-v1',
    keyId: envelope.keyId,
    outputPath,
    archiveSha256,
    archiveSizeBytes: archiveMetadata.size,
    messageSha256: createHash('sha256').update(message).digest('hex'),
  }
}

async function main(): Promise<void> {
  const result = await signCodexRuntimeArtifact(parseArgs(process.argv.slice(2)))
  console.log(JSON.stringify(result, null, 2))
}

function parseArgs(args: string[]): SignOptions {
  const allowed = new Set(['catalog', 'archive', 'private-key', 'out'])
  const values = new Map<string, string>()
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index]
    if (!argument?.startsWith('--')) throw new Error(`Unknown argument: ${String(argument)}`)
    const key = argument.slice(2)
    if (!allowed.has(key)) throw new Error(`Unknown argument: --${key}`)
    if (values.has(key)) throw new Error(`--${key} must be provided once`)
    const value = args[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`Missing value for --${key}`)
    values.set(key, value)
    index += 1
  }
  return {
    catalogPath: values.get('catalog') ?? '',
    archivePath: values.get('archive') ?? '',
    privateKeyPath: values.get('private-key') ?? '',
    outputPath: values.get('out') ?? '',
  }
}

async function requireRegularFile(value: string, label: string): Promise<string> {
  const filePath = path.resolve(requireValue(value, label))
  const metadata = await lstat(filePath)
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`--${label} must reference a regular file`)
  }
  return filePath
}

async function requirePrivateKeyFile(value: string): Promise<string> {
  const filePath = await requireRegularFile(value, 'private-key')
  const metadata = await lstat(filePath)
  if (process.platform !== 'win32' && (metadata.mode & 0o077) !== 0) {
    throw new Error('Runtime signing private key permissions must not allow group or other access')
  }
  return filePath
}

function requireValue(value: string, label: string): string {
  const normalized = value.trim()
  if (!normalized) throw new Error(`--${label} is required`)
  return normalized
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 })
  const temporaryPath = `${filePath}.tmp-${process.pid}-${randomUUID()}`
  try {
    await writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, {
      encoding: 'utf-8',
      flag: 'wx',
      mode: 0o600,
    })
    await rename(temporaryPath, filePath)
    await chmod(filePath, 0o600)
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined)
  }
}

if (import.meta.main) {
  await main()
}
