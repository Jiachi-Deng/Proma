#!/usr/bin/env bun
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { parseHostAppModuleCatalog } from '../src/main/lib/host-apps/catalog'

interface CliOptions {
  mode: 'sign' | 'verify'
  catalogPath: string
  signaturePath: string
  privateKeyPath?: string
  publicKeyPath?: string
  json: boolean
}

export interface HostAppCatalogSignatureResult {
  schemaVersion: 'host-app-catalog-signature-result-v0'
  mode: 'sign' | 'verify'
  catalogPath: string
  signaturePath: string
  catalogSha256: string
  signatureBytes: number
  verified: boolean
}

export function signHostAppCatalog(options: {
  catalogPath: string
  privateKeyPath: string
  signaturePath?: string
  publicKeyPath?: string
}): HostAppCatalogSignatureResult {
  const catalogPath = resolveExistingFile(options.catalogPath, 'catalog')
  const signaturePath = path.resolve(options.signaturePath ?? defaultSignaturePath(catalogPath))
  const catalogContent = readValidCatalogContent(catalogPath)
  const privateKey = createPrivateKey(readFileSync(resolveExistingFile(options.privateKeyPath, 'private key'), 'utf-8'))
  const signature = sign(null, Buffer.from(catalogContent, 'utf-8'), privateKey)

  mkdirSync(path.dirname(signaturePath), { recursive: true })
  writeFileSync(signaturePath, signature.toString('base64'), 'utf-8')

  const verified = options.publicKeyPath
    ? verifyHostAppCatalogSignature({
        catalogPath,
        signaturePath,
        publicKeyPath: options.publicKeyPath,
      }).verified
    : true

  return {
    schemaVersion: 'host-app-catalog-signature-result-v0',
    mode: 'sign',
    catalogPath,
    signaturePath,
    catalogSha256: sha256Content(catalogContent),
    signatureBytes: signature.byteLength,
    verified,
  }
}

export function verifyHostAppCatalogSignature(options: {
  catalogPath: string
  signaturePath: string
  publicKeyPath: string
}): HostAppCatalogSignatureResult {
  const catalogPath = resolveExistingFile(options.catalogPath, 'catalog')
  const signaturePath = resolveExistingFile(options.signaturePath, 'signature')
  const publicKeyPath = resolveExistingFile(options.publicKeyPath, 'public key')
  const catalogContent = readValidCatalogContent(catalogPath)
  const signatureContent = readFileSync(signaturePath, 'utf-8').trim()
  if (!signatureContent) throw new Error(`signature is empty: ${signaturePath}`)

  const signature = Buffer.from(signatureContent, 'base64')
  if (signature.length === 0) throw new Error(`signature is empty: ${signaturePath}`)

  const publicKey = createPublicKey(readFileSync(publicKeyPath, 'utf-8'))
  const verified = verify(null, Buffer.from(catalogContent, 'utf-8'), publicKey, signature)
  if (!verified) throw new Error(`catalog signature verification failed: ${catalogPath}`)

  return {
    schemaVersion: 'host-app-catalog-signature-result-v0',
    mode: 'verify',
    catalogPath,
    signaturePath,
    catalogSha256: sha256Content(catalogContent),
    signatureBytes: signature.byteLength,
    verified,
  }
}

function readValidCatalogContent(catalogPath: string): string {
  const content = readFileSync(catalogPath, 'utf-8')
  let value: unknown
  try {
    value = JSON.parse(content)
  } catch (error) {
    throw new Error(`failed to parse catalog JSON: ${catalogPath}: ${stringifyError(error)}`)
  }
  parseHostAppModuleCatalog(value)
  return content
}

function resolveExistingFile(filePath: string, label: string): string {
  const resolvedPath = path.resolve(filePath)
  if (!existsSync(resolvedPath)) throw new Error(`${label} not found: ${resolvedPath}`)
  if (!statSync(resolvedPath).isFile()) throw new Error(`${label} is not a file: ${resolvedPath}`)
  return resolvedPath
}

function defaultSignaturePath(catalogPath: string): string {
  return `${catalogPath}.sig`
}

function sha256Content(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

function parseArgs(args: string[]): CliOptions {
  let mode: CliOptions['mode'] = 'sign'
  let catalogPath = ''
  let signaturePath = ''
  let privateKeyPath: string | undefined
  let publicKeyPath: string | undefined
  let json = false

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--verify') {
      mode = 'verify'
      continue
    }
    if (arg === '--catalog') {
      catalogPath = readArgValue(args, index, '--catalog')
      index += 1
      continue
    }
    if (arg?.startsWith('--catalog=')) {
      catalogPath = readEqualsArgValue(arg, '--catalog=')
      continue
    }
    if (arg === '--signature-out' || arg === '--signature') {
      signaturePath = readArgValue(args, index, arg)
      index += 1
      continue
    }
    if (arg?.startsWith('--signature-out=')) {
      signaturePath = readEqualsArgValue(arg, '--signature-out=')
      continue
    }
    if (arg?.startsWith('--signature=')) {
      signaturePath = readEqualsArgValue(arg, '--signature=')
      continue
    }
    if (arg === '--private-key') {
      privateKeyPath = readArgValue(args, index, '--private-key')
      index += 1
      continue
    }
    if (arg?.startsWith('--private-key=')) {
      privateKeyPath = readEqualsArgValue(arg, '--private-key=')
      continue
    }
    if (arg === '--public-key') {
      publicKeyPath = readArgValue(args, index, '--public-key')
      index += 1
      continue
    }
    if (arg?.startsWith('--public-key=')) {
      publicKeyPath = readEqualsArgValue(arg, '--public-key=')
      continue
    }
    if (arg === '--json') {
      json = true
      continue
    }
    if (arg === '--help' || arg === '-h') {
      printHelpAndExit()
    }
    throw new Error(`unknown argument: ${String(arg)}`)
  }

  if (!catalogPath) throw new Error('--catalog is required')
  if (mode === 'sign' && !privateKeyPath) throw new Error('--private-key is required when signing')
  if (mode === 'verify' && !publicKeyPath) throw new Error('--public-key is required when verifying')
  if (mode === 'verify' && !signaturePath) throw new Error('--signature is required when verifying')

  return {
    mode,
    catalogPath,
    signaturePath: signaturePath || defaultSignaturePath(path.resolve(catalogPath)),
    ...(privateKeyPath ? { privateKeyPath } : {}),
    ...(publicKeyPath ? { publicKeyPath } : {}),
    json,
  }
}

function readArgValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1]
  if (!value || value.startsWith('--')) throw new Error(`missing value for ${flag}`)
  return value
}

function readEqualsArgValue(arg: string, prefix: string): string {
  const value = arg.slice(prefix.length)
  if (!value) throw new Error(`missing value for ${prefix.slice(0, -1)}`)
  return value
}

function printHelpAndExit(): never {
  console.log([
    'Signs or verifies a Host App module catalog detached signature.',
    '',
    'Usage:',
    '  bun run scripts/sign-host-app-catalog.ts --catalog <host-app-catalog.json> --private-key <private.pem> [--signature-out <catalog.sig>] [--public-key <public.pem>] [--json]',
    '  bun run scripts/sign-host-app-catalog.ts --verify --catalog <host-app-catalog.json> --signature <catalog.sig> --public-key <public.pem> [--json]',
  ].join('\n'))
  process.exit(0)
}

function stringifyError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

if (import.meta.main) {
  try {
    const options = parseArgs(process.argv.slice(2))
    const result = options.mode === 'sign'
      ? signHostAppCatalog({
          catalogPath: options.catalogPath,
          privateKeyPath: options.privateKeyPath ?? '',
          signaturePath: options.signaturePath,
          publicKeyPath: options.publicKeyPath,
        })
      : verifyHostAppCatalogSignature({
          catalogPath: options.catalogPath,
          signaturePath: options.signaturePath,
          publicKeyPath: options.publicKeyPath ?? '',
        })

    if (options.json) {
      console.log(JSON.stringify(result, null, 2))
    } else {
      console.log([
        `catalog: ${result.catalogPath}`,
        `signature: ${result.signaturePath}`,
        `catalogSha256: ${result.catalogSha256}`,
        `signatureBytes: ${result.signatureBytes}`,
        `verified: ${String(result.verified)}`,
      ].join('\n'))
    }
  } catch (error) {
    console.error(stringifyError(error))
    process.exit(1)
  }
}
