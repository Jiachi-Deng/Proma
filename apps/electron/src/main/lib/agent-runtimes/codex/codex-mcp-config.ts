import path from 'node:path'
import { types as nodeUtilTypes } from 'node:util'
import type { WorkspaceMcpConfig } from '@proma/shared'
import { RESERVED_BUILTIN_KEYS } from '../../builtin-mcp/baseline'
import type { JsonValue } from './protocol/0.139.0/serde_json/JsonValue'

export const CODEX_MCP_CONFIG_LIMITS = Object.freeze({
  maxServers: 64,
  maxEnabledServers: 32,
  maxServerNameLength: 64,
  maxCommandLength: 1_024,
  maxArgs: 128,
  maxArgLength: 8_192,
  maxArgsTotalLength: 65_536,
  maxEnvEntries: 128,
  maxEnvKeyLength: 128,
  maxEnvValueLength: 16_384,
  maxEnvTotalLength: 262_144,
  maxPathEntries: 64,
  maxHeaderEntries: 64,
  maxHeaderKeyLength: 256,
  maxHeaderValueLength: 16_384,
  maxHeaderTotalLength: 131_072,
  maxUrlLength: 4_096,
  minTimeoutSeconds: 1,
  maxTimeoutSeconds: 300,
  defaultStdioTimeoutSeconds: 30,
  maxTestResultMessageLength: 16_384,
} as const)

export type CodexMcpConfigErrorCode =
  | 'invalid_config'
  | 'invalid_server_name'
  | 'invalid_server'
  | 'conflicting_fields'
  | 'unsupported_transport'
  | 'invalid_command'
  | 'invalid_args'
  | 'invalid_env'
  | 'invalid_url'
  | 'invalid_headers'
  | 'invalid_timeout'
  | 'limit_exceeded'

export class CodexMcpConfigError extends Error {
  readonly code: CodexMcpConfigErrorCode

  constructor(code: CodexMcpConfigErrorCode, message: string) {
    super(message)
    this.name = 'CodexMcpConfigError'
    this.code = code
  }
}

export interface CodexStdioMcpServerConfig {
  [key: string]: JsonValue | undefined
  command: string
  args?: string[]
  env?: Record<string, string>
  required: false
  default_tools_approval_mode: 'prompt'
  startup_timeout_sec: number
}

export interface CodexHttpMcpServerConfig {
  [key: string]: JsonValue | undefined
  url: string
  http_headers?: Record<string, string>
  required: false
  default_tools_approval_mode: 'prompt'
}

export type CodexMcpServerConfig =
  | CodexStdioMcpServerConfig
  | CodexHttpMcpServerConfig

export type CodexMcpServersConfig = Readonly<Record<string, CodexMcpServerConfig>>

interface RecordSnapshot {
  readonly keys: readonly string[]
  readonly values: ReadonlyMap<string, unknown>
}

interface ParsedServer {
  readonly enabled: boolean
  readonly output?: CodexMcpServerConfig
}

const TOP_LEVEL_FIELDS = new Set(['servers'])
const SERVER_FIELDS = new Set([
  'type',
  'command',
  'args',
  'env',
  'url',
  'headers',
  'timeout',
  'enabled',
  'isBuiltin',
  'lastTestResult',
])
const TEST_RESULT_FIELDS = new Set(['success', 'message', 'timestamp'])
const POISON_KEYS = new Set(['__proto__', 'prototype', 'constructor'])
const RESERVED_SERVER_NAMES = new Set([
  ...POISON_KEYS,
  ...Array.from(RESERVED_BUILTIN_KEYS, value => value.toLowerCase()),
])
const DANGEROUS_ENV_KEYS = new Set([
  'BASH_ENV',
  'BUN_OPTIONS',
  'DYLD_FRAMEWORK_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'ELECTRON_RUN_AS_NODE',
  'ENV',
  'JAVA_TOOL_OPTIONS',
  'LD_AUDIT',
  'LD_PRELOAD',
  'NODE_OPTIONS',
  'PERL5OPT',
  'RUBYOPT',
  'ZDOTDIR',
  '_JAVA_OPTIONS',
])
const FORBIDDEN_HTTP_HEADERS = new Set([
  'connection',
  'content-length',
  'host',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])
const SERVER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/u
const BARE_COMMAND_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/u
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u
const HEADER_KEY_PATTERN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/u

function fail(code: CodexMcpConfigErrorCode, message: string): never {
  throw new CodexMcpConfigError(code, message)
}

function snapshotPlainRecord(
  value: unknown,
  code: CodexMcpConfigErrorCode,
  message: string,
): RecordSnapshot {
  if (typeof value !== 'object'
    || value === null
    || Array.isArray(value)
    || nodeUtilTypes.isProxy(value)) {
    fail(code, message)
  }

  let prototype: object | null
  try {
    prototype = Object.getPrototypeOf(value)
  } catch {
    fail(code, message)
  }
  if (prototype !== Object.prototype && prototype !== null) fail(code, message)

  let descriptors: PropertyDescriptorMap
  try {
    descriptors = Object.getOwnPropertyDescriptors(value)
  } catch {
    fail(code, message)
  }

  const keys: string[] = []
  const values = new Map<string, unknown>()
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== 'string') fail(code, message)
    const descriptor = Reflect.get(descriptors, key) as PropertyDescriptor | undefined
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
      fail(code, message)
    }
    keys.push(key)
    values.set(key, descriptor.value)
  }

  return { keys, values }
}

function assertFields(
  snapshot: RecordSnapshot,
  allowed: ReadonlySet<string>,
  required: readonly string[],
  code: CodexMcpConfigErrorCode,
  message: string,
): void {
  if (snapshot.keys.some(key => !allowed.has(key))) fail(code, message)
  if (required.some(key => !snapshot.values.has(key))) fail(code, message)
}

function hasWellFormedUnicode(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index)
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (next < 0xdc00 || next > 0xdfff) return false
      index += 1
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) {
      return false
    }
  }
  return true
}

function isSafeText(value: unknown, maxLength: number, allowEmpty: boolean): value is string {
  return typeof value === 'string'
    && (allowEmpty || value.length > 0)
    && value.length <= maxLength
    && hasWellFormedUnicode(value)
    && !CONTROL_CHARACTER_PATTERN.test(value)
}

function requireBoolean(value: unknown): boolean {
  if (typeof value !== 'boolean') fail('invalid_server', 'MCP server flags must be boolean')
  return value
}

function validateServerName(name: string): void {
  if (name.length === 0
    || name.length > CODEX_MCP_CONFIG_LIMITS.maxServerNameLength
    || !SERVER_NAME_PATTERN.test(name)
    || RESERVED_SERVER_NAMES.has(name.toLowerCase())) {
    fail('invalid_server_name', 'MCP server name is invalid or reserved')
  }
}

function validateMetadata(snapshot: RecordSnapshot): void {
  if (snapshot.values.has('isBuiltin')
    && typeof snapshot.values.get('isBuiltin') !== 'boolean') {
    fail('invalid_server', 'MCP server metadata is invalid')
  }
  if (!snapshot.values.has('lastTestResult')) return

  const testResult = snapshotPlainRecord(
    snapshot.values.get('lastTestResult'),
    'invalid_server',
    'MCP server metadata is invalid',
  )
  assertFields(
    testResult,
    TEST_RESULT_FIELDS,
    ['success', 'message', 'timestamp'],
    'invalid_server',
    'MCP server metadata is invalid',
  )

  const success = testResult.values.get('success')
  const message = testResult.values.get('message')
  const timestamp = testResult.values.get('timestamp')
  if (typeof success !== 'boolean'
    || typeof message !== 'string'
    || message.length > CODEX_MCP_CONFIG_LIMITS.maxTestResultMessageLength
    || !hasWellFormedUnicode(message)
    || !Number.isSafeInteger(timestamp)
    || (timestamp as number) < 0) {
    fail('invalid_server', 'MCP server metadata is invalid')
  }
}

function requireCommand(value: unknown): string {
  if (!isSafeText(value, CODEX_MCP_CONFIG_LIMITS.maxCommandLength, false)
    || value !== value.trim()) {
    fail('invalid_command', 'MCP stdio command is invalid')
  }

  const isBareCommand = BARE_COMMAND_PATTERN.test(value) && value !== '.' && value !== '..'
  const isNormalizedAbsolutePath = path.isAbsolute(value)
    && path.normalize(value) === value
    && path.basename(value).length > 0
  if (!isBareCommand && !isNormalizedAbsolutePath) {
    fail('invalid_command', 'MCP stdio command must be a bare executable or absolute path')
  }
  return value
}

function snapshotDenseArray(value: unknown): unknown[] {
  if (!Array.isArray(value) || nodeUtilTypes.isProxy(value)) {
    fail('invalid_args', 'MCP stdio args must be a dense array')
  }

  let prototype: object | null
  let descriptors: PropertyDescriptorMap
  try {
    prototype = Object.getPrototypeOf(value)
    descriptors = Object.getOwnPropertyDescriptors(value) as unknown as PropertyDescriptorMap
  } catch {
    fail('invalid_args', 'MCP stdio args must be a dense array')
  }
  if (prototype !== Array.prototype) {
    fail('invalid_args', 'MCP stdio args must be a dense array')
  }

  const lengthDescriptor = Reflect.get(descriptors, 'length') as PropertyDescriptor | undefined
  const length = lengthDescriptor && 'value' in lengthDescriptor
    ? lengthDescriptor.value
    : undefined
  if (!Number.isSafeInteger(length) || (length as number) < 0) {
    fail('invalid_args', 'MCP stdio args must be a dense array')
  }
  if ((length as number) > CODEX_MCP_CONFIG_LIMITS.maxArgs) {
    fail('limit_exceeded', 'MCP stdio args exceed the configured limit')
  }

  const ownKeys = Reflect.ownKeys(descriptors)
  if (ownKeys.length !== (length as number) + 1) {
    fail('invalid_args', 'MCP stdio args must be a dense array')
  }

  const result: unknown[] = []
  for (let index = 0; index < (length as number); index += 1) {
    const descriptor = Reflect.get(descriptors, String(index)) as PropertyDescriptor | undefined
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) {
      fail('invalid_args', 'MCP stdio args must be a dense array')
    }
    result.push(descriptor.value)
  }

  for (const key of ownKeys) {
    if (key === 'length') continue
    if (typeof key !== 'string'
      || !/^\d+$/u.test(key)
      || String(Number(key)) !== key
      || Number(key) >= (length as number)) {
      fail('invalid_args', 'MCP stdio args must be a dense array')
    }
  }
  return result
}

function readArgs(snapshot: RecordSnapshot): string[] | undefined {
  if (!snapshot.values.has('args')) return undefined
  const rawArgs = snapshotDenseArray(snapshot.values.get('args'))
  const args: string[] = []
  let totalLength = 0
  for (const value of rawArgs) {
    if (!isSafeText(value, CODEX_MCP_CONFIG_LIMITS.maxArgLength, true)) {
      fail('invalid_args', 'MCP stdio arg is invalid')
    }
    totalLength += value.length
    if (totalLength > CODEX_MCP_CONFIG_LIMITS.maxArgsTotalLength) {
      fail('limit_exceeded', 'MCP stdio args exceed the configured limit')
    }
    args.push(value)
  }
  return args.length === 0 ? undefined : Object.freeze(args) as string[]
}

function createNullRecord<T extends object>(): T {
  return Object.create(null) as T
}

function isSafeExecutableSearchPath(value: string): boolean {
  const entries = value.split(path.delimiter)
  return entries.length > 0
    && entries.length <= CODEX_MCP_CONFIG_LIMITS.maxPathEntries
    && entries.every(entry => (
      entry.length > 0
      && path.isAbsolute(entry)
      && path.normalize(entry) === entry
    ))
}

function readEnv(snapshot: RecordSnapshot): Record<string, string> | undefined {
  if (!snapshot.values.has('env')) return undefined
  const rawEnv = snapshotPlainRecord(
    snapshot.values.get('env'),
    'invalid_env',
    'MCP stdio env must be a plain string map',
  )
  if (rawEnv.keys.length > CODEX_MCP_CONFIG_LIMITS.maxEnvEntries) {
    fail('limit_exceeded', 'MCP stdio env exceeds the configured limit')
  }

  const env = createNullRecord<Record<string, string>>()
  const normalizedKeys = new Set<string>()
  let totalLength = 0
  for (const key of rawEnv.keys) {
    const normalizedKey = key.toUpperCase()
    const value = rawEnv.values.get(key)
    if (key.length === 0
      || key.length > CODEX_MCP_CONFIG_LIMITS.maxEnvKeyLength
      || !ENV_KEY_PATTERN.test(key)
      || POISON_KEYS.has(key.toLowerCase())
      || DANGEROUS_ENV_KEYS.has(normalizedKey)
      || normalizedKeys.has(normalizedKey)
      || !isSafeText(value, CODEX_MCP_CONFIG_LIMITS.maxEnvValueLength, true)
      || (normalizedKey === 'PATH' && !isSafeExecutableSearchPath(value))) {
      fail('invalid_env', 'MCP stdio env contains an invalid key or value')
    }
    normalizedKeys.add(normalizedKey)
    totalLength += key.length + value.length
    if (totalLength > CODEX_MCP_CONFIG_LIMITS.maxEnvTotalLength) {
      fail('limit_exceeded', 'MCP stdio env exceeds the configured limit')
    }
    env[key] = value
  }
  return rawEnv.keys.length === 0 ? undefined : Object.freeze(env)
}

function requireUrl(value: unknown): string {
  if (!isSafeText(value, CODEX_MCP_CONFIG_LIMITS.maxUrlLength, false)
    || value !== value.trim()
    || value.includes('\\')) {
    fail('invalid_url', 'MCP HTTP URL is invalid')
  }

  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    fail('invalid_url', 'MCP HTTP URL is invalid')
  }
  const authority = value.slice(value.indexOf('://') + 3).split(/[/?#]/u, 1)[0] ?? ''
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.hostname.length === 0
    || authority.includes('@')
    || parsed.username.length > 0
    || parsed.password.length > 0
    || value.includes('#')
    || parsed.hash.length > 0) {
    fail('invalid_url', 'MCP HTTP URL must use HTTP(S) without credentials or fragments')
  }
  return value
}

function readHeaders(snapshot: RecordSnapshot): Record<string, string> | undefined {
  if (!snapshot.values.has('headers')) return undefined
  const rawHeaders = snapshotPlainRecord(
    snapshot.values.get('headers'),
    'invalid_headers',
    'MCP HTTP headers must be a plain string map',
  )
  if (rawHeaders.keys.length > CODEX_MCP_CONFIG_LIMITS.maxHeaderEntries) {
    fail('limit_exceeded', 'MCP HTTP headers exceed the configured limit')
  }

  const headers = createNullRecord<Record<string, string>>()
  const normalizedKeys = new Set<string>()
  let totalLength = 0
  for (const key of rawHeaders.keys) {
    const normalizedKey = key.toLowerCase()
    const value = rawHeaders.values.get(key)
    if (key.length === 0
      || key.length > CODEX_MCP_CONFIG_LIMITS.maxHeaderKeyLength
      || !HEADER_KEY_PATTERN.test(key)
      || POISON_KEYS.has(normalizedKey)
      || FORBIDDEN_HTTP_HEADERS.has(normalizedKey)
      || normalizedKeys.has(normalizedKey)
      || !isSafeText(value, CODEX_MCP_CONFIG_LIMITS.maxHeaderValueLength, true)
      || value !== value.trim()) {
      fail('invalid_headers', 'MCP HTTP headers contain an invalid key or value')
    }
    normalizedKeys.add(normalizedKey)
    totalLength += key.length + value.length
    if (totalLength > CODEX_MCP_CONFIG_LIMITS.maxHeaderTotalLength) {
      fail('limit_exceeded', 'MCP HTTP headers exceed the configured limit')
    }
    headers[key] = value
  }
  return rawHeaders.keys.length === 0 ? undefined : Object.freeze(headers)
}

function readTimeout(snapshot: RecordSnapshot): number | undefined {
  if (!snapshot.values.has('timeout')) return undefined
  const timeout = snapshot.values.get('timeout')
  if (!Number.isInteger(timeout)
    || (timeout as number) < CODEX_MCP_CONFIG_LIMITS.minTimeoutSeconds
    || (timeout as number) > CODEX_MCP_CONFIG_LIMITS.maxTimeoutSeconds) {
    fail('invalid_timeout', 'MCP startup timeout is invalid')
  }
  return timeout as number
}

function assertAbsent(snapshot: RecordSnapshot, fields: readonly string[]): void {
  if (fields.some(field => snapshot.values.has(field))) {
    fail('conflicting_fields', 'MCP server contains fields for a conflicting transport')
  }
}

function createStdioOutput(
  command: string,
  args: string[] | undefined,
  env: Record<string, string> | undefined,
  timeout: number | undefined,
): CodexStdioMcpServerConfig {
  const output = createNullRecord<CodexStdioMcpServerConfig>()
  output.command = command
  if (args) output.args = args
  if (env) output.env = env
  output.required = false
  output.default_tools_approval_mode = 'prompt'
  output.startup_timeout_sec = timeout ?? CODEX_MCP_CONFIG_LIMITS.defaultStdioTimeoutSeconds
  return Object.freeze(output)
}

function createHttpOutput(
  url: string,
  headers: Record<string, string> | undefined,
): CodexHttpMcpServerConfig {
  const output = createNullRecord<CodexHttpMcpServerConfig>()
  output.url = url
  if (headers) output.http_headers = headers
  output.required = false
  output.default_tools_approval_mode = 'prompt'
  return Object.freeze(output)
}

function parseServer(value: unknown): ParsedServer {
  const snapshot = snapshotPlainRecord(
    value,
    'invalid_server',
    'MCP server entry must be a plain object',
  )
  assertFields(
    snapshot,
    SERVER_FIELDS,
    ['type', 'enabled'],
    'invalid_server',
    'MCP server entry has unknown or missing fields',
  )
  validateMetadata(snapshot)

  const type = snapshot.values.get('type')
  const enabled = requireBoolean(snapshot.values.get('enabled'))

  if (type === 'stdio') {
    assertAbsent(snapshot, ['url', 'headers'])
    if (!snapshot.values.has('command')) {
      fail('invalid_command', 'MCP stdio command is required')
    }
    return {
      enabled,
      output: createStdioOutput(
        requireCommand(snapshot.values.get('command')),
        readArgs(snapshot),
        readEnv(snapshot),
        readTimeout(snapshot),
      ),
    }
  }

  if (type === 'http' || type === 'sse') {
    assertAbsent(snapshot, ['command', 'args', 'env', 'timeout'])
    if (!snapshot.values.has('url')) fail('invalid_url', 'MCP HTTP URL is required')
    const output = createHttpOutput(
      requireUrl(snapshot.values.get('url')),
      readHeaders(snapshot),
    )
    if (type === 'sse' && enabled) {
      fail(
        'unsupported_transport',
        'Codex 0.139.0 cannot represent legacy SSE MCP transport losslessly',
      )
    }
    return { enabled, output: type === 'http' ? output : undefined }
  }

  fail('unsupported_transport', 'MCP transport is unsupported')
}

function adaptWorkspaceMcpConfig(value: unknown): CodexMcpServersConfig {
  const config = snapshotPlainRecord(
    value,
    'invalid_config',
    'Workspace MCP configuration must be a plain object',
  )
  assertFields(
    config,
    TOP_LEVEL_FIELDS,
    ['servers'],
    'invalid_config',
    'Workspace MCP configuration has unknown or missing fields',
  )
  const servers = snapshotPlainRecord(
    config.values.get('servers'),
    'invalid_config',
    'Workspace MCP servers must be a plain object',
  )
  if (servers.keys.length > CODEX_MCP_CONFIG_LIMITS.maxServers) {
    fail('limit_exceeded', 'Workspace MCP server count exceeds the configured limit')
  }

  const output = createNullRecord<Record<string, CodexMcpServerConfig>>()
  const normalizedNames = new Set<string>()
  let enabledCount = 0
  for (const name of servers.keys) {
    validateServerName(name)
    const normalizedName = name.toLowerCase()
    if (normalizedNames.has(normalizedName)) {
      fail('invalid_server_name', 'MCP server names conflict case-insensitively')
    }
    normalizedNames.add(normalizedName)

    const parsed = parseServer(servers.values.get(name))
    if (!parsed.enabled) continue
    enabledCount += 1
    if (enabledCount > CODEX_MCP_CONFIG_LIMITS.maxEnabledServers) {
      fail('limit_exceeded', 'Enabled MCP server count exceeds the configured limit')
    }
    if (!parsed.output) fail('invalid_server', 'Enabled MCP server has no safe Codex mapping')
    output[name] = parsed.output
  }
  return Object.freeze(output)
}

/**
 * 将 Proma 工作区 MCP 配置转换为 Codex 0.139.0 stable raw config。
 * 返回值可直接赋给 `ThreadStartParams.config.mcp_servers`。
 */
export function adaptWorkspaceMcpConfigToCodexMcpServers(
  config: WorkspaceMcpConfig,
): CodexMcpServersConfig {
  try {
    return adaptWorkspaceMcpConfig(config as unknown)
  } catch (error) {
    if (error instanceof CodexMcpConfigError) throw error
    fail('invalid_config', 'Workspace MCP configuration could not be validated')
  }
}
