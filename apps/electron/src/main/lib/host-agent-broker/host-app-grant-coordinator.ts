import path from 'node:path'
import { types as nodeUtilTypes } from 'node:util'
import {
  HOST_AGENT_BROKER_METHODS,
  MODULE_GRANT_LIMITS,
  type IssuedModuleGrant,
  type ModuleGrantService,
} from './module-grant'
import type { HostAgentBrokerAddress, HostAgentBrokerServer } from './server'

export const HOST_APP_GRANT_COORDINATOR_LIMITS = Object.freeze({
  defaultMaxActiveGrants: 16,
  maxActiveGrants: MODULE_GRANT_LIMITS.maxActiveGrants,
})

export const HOST_AGENT_OPEN_DESIGN_MODULE_ID = 'open-design' as const

export interface HostAppGrantLaunchInput {
  readonly moduleId: typeof HOST_AGENT_OPEN_DESIGN_MODULE_ID
  readonly lifecycleId: string
  readonly workspaceRoots: readonly string[]
}

export interface HostAppGrantLaunchEnvironment {
  readonly PROMA_HOST_AGENT_BASE_URL: string
  readonly PROMA_HOST_AGENT_TOKEN_FILE: string
}

export interface HostAppGrantLaunchResult {
  readonly grantId: string
  readonly env: HostAppGrantLaunchEnvironment
}

export interface HostAppGrantCoordinatorOptions {
  readonly grantService: Pick<ModuleGrantService, 'issue' | 'revoke'>
  readonly broker: Pick<HostAgentBrokerServer, 'revokeGrant'>
  /** Returns the address produced by an explicit HostAgentBrokerServer.start(). */
  readonly getBrokerAddress: () => HostAgentBrokerAddress
  readonly maxActiveGrants?: number
}

interface LaunchInputSnapshot {
  readonly moduleId: typeof HOST_AGENT_OPEN_DESIGN_MODULE_ID
  readonly lifecycleId: string
  readonly workspaceRoots: readonly string[]
}

interface ActiveLaunchGrant {
  readonly lifecycleId: string
  readonly grantId: string
  readonly env: HostAppGrantLaunchEnvironment
}

const GRANT_ID_PATTERN = /^[a-f0-9]{32}$/
const GENERIC_SETUP_ERROR = 'Host App Agent access setup failed'
const GENERIC_REVOKE_ERROR = 'Host App Agent access revocation failed'
const GENERIC_DISPOSE_ERROR = 'Host App Agent access disposal failed'

/**
 * Owns the short-lived bridge between a Host App process lifecycle and one
 * broker grant. It does not own the broker or ModuleGrantService themselves.
 */
export class HostAppGrantCoordinator {
  private readonly grantService: Pick<ModuleGrantService, 'issue' | 'revoke'>
  private readonly broker: Pick<HostAgentBrokerServer, 'revokeGrant'>
  private readonly getBrokerAddress: () => HostAgentBrokerAddress
  private readonly maxActiveGrants: number
  private readonly grantsByLifecycle = new Map<string, ActiveLaunchGrant>()
  private operationTail: Promise<void> = Promise.resolve()
  private disposed = false
  private disposePromise: Promise<void> | undefined

  constructor(options: HostAppGrantCoordinatorOptions) {
    if (!isCoordinatorOptions(options)) throw setupError()
    this.grantService = options.grantService
    this.broker = options.broker
    this.getBrokerAddress = options.getBrokerAddress
    this.maxActiveGrants = parseMaxActiveGrants(options.maxActiveGrants)
  }

  issueForLaunch(input: HostAppGrantLaunchInput): Promise<HostAppGrantLaunchResult> {
    let snapshot: LaunchInputSnapshot
    try {
      snapshot = snapshotLaunchInput(input)
    } catch {
      return Promise.reject(setupError())
    }

    return this.enqueue(async () => {
      if (this.disposed
        || this.grantsByLifecycle.has(snapshot.lifecycleId)
        || this.grantsByLifecycle.size >= this.maxActiveGrants) {
        throw setupError()
      }

      let issued: IssuedModuleGrant | undefined
      try {
        const baseUrl = readBrokerBaseUrl(this.getBrokerAddress)
        issued = await this.grantService.issue({
          moduleId: snapshot.moduleId,
          lifecycleId: snapshot.lifecycleId,
          allowedMethods: HOST_AGENT_BROKER_METHODS,
          workspaceRoots: snapshot.workspaceRoots,
        })

        if (this.disposed || !isIssuedGrant(issued)) throw setupError()

        const env = Object.freeze({
          PROMA_HOST_AGENT_BASE_URL: baseUrl,
          PROMA_HOST_AGENT_TOKEN_FILE: issued.tokenFilePath,
        })
        const record = Object.freeze({
          lifecycleId: snapshot.lifecycleId,
          grantId: issued.grantId,
          env,
        })
        this.grantsByLifecycle.set(snapshot.lifecycleId, record)
        return Object.freeze({ grantId: issued.grantId, env })
      } catch {
        const issuedGrantId = readIssuedGrantId(issued)
        if (issuedGrantId) {
          await this.revokeGrant(issuedGrantId).catch(() => undefined)
        }
        throw setupError()
      }
    })
  }

  revokeLifecycle(lifecycleId: string): Promise<void> {
    let safeLifecycleId: string
    try {
      safeLifecycleId = validateIdentifier(lifecycleId)
    } catch {
      return Promise.reject(revokeError())
    }

    return this.enqueue(async () => {
      const record = this.grantsByLifecycle.get(safeLifecycleId)
      if (!record) return

      // Remove env ownership before either asynchronous cleanup can yield.
      this.grantsByLifecycle.delete(safeLifecycleId)
      const failed = await this.revokeGrant(record.grantId)
      if (failed) throw revokeError()
    })
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise

    // Close admission synchronously so an in-flight issue cannot publish env.
    this.disposed = true
    this.disposePromise = this.enqueue(async () => {
      const records = [...this.grantsByLifecycle.values()]
      this.grantsByLifecycle.clear()
      const results = await Promise.all(records.map(record => this.revokeGrant(record.grantId)))
      if (results.some(Boolean)) throw disposeError()
    })
    return this.disposePromise
  }

  /** Returns true when either cleanup path failed, without exposing its error. */
  private async revokeGrant(grantId: string): Promise<boolean> {
    let grantCleanup: Promise<void>
    let grantFailed = false
    try {
      // ModuleGrantService removes the digest synchronously before returning.
      grantCleanup = Promise.resolve(this.grantService.revoke(grantId))
    } catch {
      grantFailed = true
      grantCleanup = Promise.resolve()
    }

    let brokerCleanup: Promise<void>
    let brokerFailed = false
    try {
      // Always attempted after token invalidation, even if revoke threw.
      brokerCleanup = Promise.resolve(this.broker.revokeGrant(grantId))
    } catch {
      brokerFailed = true
      brokerCleanup = Promise.resolve()
    }

    const [grantResult, brokerResult] = await Promise.allSettled([
      grantCleanup,
      brokerCleanup,
    ])
    return grantFailed
      || brokerFailed
      || grantResult.status === 'rejected'
      || brokerResult.status === 'rejected'
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationTail.then(operation, operation)
    this.operationTail = result.then(() => undefined, () => undefined)
    return result
  }
}

function isCoordinatorOptions(value: unknown): value is HostAppGrantCoordinatorOptions {
  if (!isPlainDataRecord(value)) return false
  const descriptors = Object.getOwnPropertyDescriptors(value)
  if (!hasExactDataKeys(descriptors, ['grantService', 'broker', 'getBrokerAddress', 'maxActiveGrants'], true)) {
    return false
  }
  const grantService = descriptors.grantService?.value
  const broker = descriptors.broker?.value
  return isCallablePort(grantService, ['issue', 'revoke'])
    && isCallablePort(broker, ['revokeGrant'])
    && typeof descriptors.getBrokerAddress?.value === 'function'
}

function isCallablePort(value: unknown, methods: readonly string[]): boolean {
  if (!value || typeof value !== 'object' || nodeUtilTypes.isProxy(value)) return false
  try {
    return methods.every(method => typeof Reflect.get(value, method) === 'function')
  } catch {
    return false
  }
}

function snapshotLaunchInput(value: unknown): LaunchInputSnapshot {
  if (!isPlainDataRecord(value)) throw setupError()
  const descriptors = Object.getOwnPropertyDescriptors(value)
  if (!hasExactDataKeys(descriptors, ['moduleId', 'lifecycleId', 'workspaceRoots'])) {
    throw setupError()
  }
  if (descriptors.moduleId!.value !== HOST_AGENT_OPEN_DESIGN_MODULE_ID) throw setupError()

  const lifecycleId = validateIdentifier(descriptors.lifecycleId!.value)
  const workspaceRoots = snapshotWorkspaceRoots(descriptors.workspaceRoots!.value)
  return Object.freeze({
    moduleId: HOST_AGENT_OPEN_DESIGN_MODULE_ID,
    lifecycleId,
    workspaceRoots,
  })
}

function snapshotWorkspaceRoots(value: unknown): readonly string[] {
  if (!Array.isArray(value)
    || nodeUtilTypes.isProxy(value)
    || value.length === 0
    || value.length > MODULE_GRANT_LIMITS.maxWorkspaceRoots) {
    throw setupError()
  }

  const roots: string[] = []
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
    if (!descriptor || !('value' in descriptor)) throw setupError()
    const root = descriptor.value
    if (typeof root !== 'string'
      || root.length === 0
      || root !== root.trim()
      || root.includes('\0')
      || Buffer.byteLength(root, 'utf8') > MODULE_GRANT_LIMITS.maxPathBytes
      || !path.isAbsolute(root)) {
      throw setupError()
    }
    roots.push(root)
  }
  return Object.freeze(roots)
}

function readBrokerBaseUrl(getAddress: () => HostAgentBrokerAddress): string {
  let address: HostAgentBrokerAddress
  try {
    address = getAddress()
  } catch {
    throw setupError()
  }
  if (!isPlainDataRecord(address)) throw setupError()
  const descriptors = Object.getOwnPropertyDescriptors(address)
  if (!hasExactDataKeys(descriptors, ['host', 'port', 'baseUrl'])) throw setupError()

  const host = descriptors.host.value
  const port = descriptors.port.value
  const baseUrl = descriptors.baseUrl.value
  const expected = typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65_535
    ? `http://127.0.0.1:${port}`
    : ''
  if (host !== '127.0.0.1' || baseUrl !== expected) throw setupError()
  return expected
}

function isIssuedGrant(value: unknown): value is IssuedModuleGrant {
  if (!isPlainDataRecord(value)) return false
  const descriptors = Object.getOwnPropertyDescriptors(value)
  if (!hasExactDataKeys(descriptors, ['grantId', 'tokenFilePath'])) return false
  return isGrantId(descriptors.grantId!.value) && isAbsoluteTokenPath(descriptors.tokenFilePath!.value)
}

function readIssuedGrantId(value: unknown): string | undefined {
  if (!isPlainDataRecord(value)) return undefined
  const descriptor = Object.getOwnPropertyDescriptor(value, 'grantId')
  return descriptor && 'value' in descriptor && isGrantId(descriptor.value)
    ? descriptor.value
    : undefined
}

function isGrantId(value: unknown): value is string {
  return typeof value === 'string' && GRANT_ID_PATTERN.test(value)
}

function isAbsoluteTokenPath(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value === value.trim()
    && !value.includes('\0')
    && Buffer.byteLength(value, 'utf8') <= MODULE_GRANT_LIMITS.maxPathBytes
    && path.isAbsolute(value)
    && path.normalize(value) === value
}

function validateIdentifier(value: unknown): string {
  if (typeof value !== 'string'
    || value.length === 0
    || value !== value.trim()
    || Buffer.byteLength(value, 'utf8') > MODULE_GRANT_LIMITS.maxIdentifierBytes
    || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new TypeError('Invalid identifier')
  }
  return value
}

function parseMaxActiveGrants(value: unknown): number {
  if (value === undefined) return HOST_APP_GRANT_COORDINATOR_LIMITS.defaultMaxActiveGrants
  if (!Number.isSafeInteger(value)
    || (value as number) < 1
    || (value as number) > HOST_APP_GRANT_COORDINATOR_LIMITS.maxActiveGrants) {
    throw setupError()
  }
  return value as number
}

function isPlainDataRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || nodeUtilTypes.isProxy(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasExactDataKeys(
  descriptors: PropertyDescriptorMap,
  requiredKeys: readonly string[],
  optionalLast = false,
): boolean {
  const keys = Object.keys(descriptors)
  const requiredCount = optionalLast ? requiredKeys.length - 1 : requiredKeys.length
  if (keys.length < requiredCount || keys.length > requiredKeys.length) return false
  const allowed = new Set(requiredKeys)
  if (keys.some(key => !allowed.has(key))) return false
  for (let index = 0; index < requiredCount; index += 1) {
    const key = requiredKeys[index]
    if (!key) return false
    const descriptor = descriptors[key]
    if (!descriptor || !('value' in descriptor)) return false
  }
  if (!optionalLast) return true
  const optionalKey = requiredKeys[requiredKeys.length - 1]
  if (!optionalKey) return false
  const optionalDescriptor = descriptors[optionalKey]
  return !optionalDescriptor || 'value' in optionalDescriptor
}

function setupError(): Error {
  return new Error(GENERIC_SETUP_ERROR)
}

function revokeError(): Error {
  return new Error(GENERIC_REVOKE_ERROR)
}

function disposeError(): Error {
  return new Error(GENERIC_DISPOSE_ERROR)
}
