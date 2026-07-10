import {
  AGENT_IPC_CHANNELS,
  isAgentPresentationItem,
  type AgentPresentationItem,
} from '@proma/shared'
import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import { types as nodeUtilTypes } from 'node:util'

const MAX_PRESENTATION_ITEMS = 100_000
const safeSessionId = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/u
const windowsReservedName = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/iu

export type AgentPresentationIpcMain = Pick<IpcMain, 'handle' | 'removeHandler'>

export interface RegisterAgentPresentationIpcOptions {
  readonly ipcMain: AgentPresentationIpcMain
  readonly getItems: (
    sessionId: string,
  ) => Promise<readonly AgentPresentationItem[] | null>
  readonly isTrustedSender: (event: IpcMainInvokeEvent) => boolean
}

export type AgentPresentationIpcErrorCode =
  | 'unauthorized'
  | 'invalid_request'
  | 'service_failed'

const ERROR_MESSAGES: Record<AgentPresentationIpcErrorCode, string> = {
  unauthorized: 'Agent Presentation IPC request is not authorized',
  invalid_request: 'Agent Presentation IPC request is invalid',
  service_failed: 'Agent Presentation IPC request failed',
}

export class AgentPresentationIpcError extends Error {
  constructor(readonly code: AgentPresentationIpcErrorCode) {
    super(ERROR_MESSAGES[code])
    this.name = 'AgentPresentationIpcError'
  }
}

export function registerAgentPresentationIpc(
  options: RegisterAgentPresentationIpcOptions,
): () => void {
  if (!options
    || typeof options !== 'object'
    || typeof options.ipcMain?.handle !== 'function'
    || typeof options.ipcMain?.removeHandler !== 'function'
    || typeof options.getItems !== 'function'
    || typeof options.isTrustedSender !== 'function') {
    throw new TypeError('Agent Presentation IPC dependencies are invalid')
  }

  const channel = AGENT_IPC_CHANNELS.GET_PRESENTATION_ITEMS
  let registered = false
  const handler = async (
    event: IpcMainInvokeEvent,
    sessionIdValue: unknown,
    ...extraArguments: unknown[]
  ): Promise<AgentPresentationItem[] | null> => {
    assertTrustedSender(event, options.isTrustedSender)
    if (extraArguments.length > 0) {
      throw new AgentPresentationIpcError('invalid_request')
    }
    const sessionId = parseSessionId(sessionIdValue)

    let items: unknown
    try {
      items = await options.getItems(sessionId)
    } catch {
      throw new AgentPresentationIpcError('service_failed')
    }
    return validateItems(items)
  }

  try {
    options.ipcMain.handle(channel, handler)
    registered = true
  } catch (registrationError) {
    try {
      options.ipcMain.removeHandler(channel)
    } catch (rollbackError) {
      throw new AggregateError(
        [registrationError, rollbackError],
        'Agent Presentation IPC registration and rollback failed',
      )
    }
    throw registrationError
  }

  return () => {
    if (!registered) return
    options.ipcMain.removeHandler(channel)
    registered = false
  }
}

function assertTrustedSender(
  event: IpcMainInvokeEvent,
  isTrustedSender: RegisterAgentPresentationIpcOptions['isTrustedSender'],
): void {
  let trusted = false
  try {
    trusted = isTrustedSender(event) === true
  } catch {
    trusted = false
  }
  if (!trusted) throw new AgentPresentationIpcError('unauthorized')
}

function parseSessionId(value: unknown): string {
  if (typeof value !== 'string'
    || !safeSessionId.test(value)
    || value.endsWith('.')
    || windowsReservedName.test(value)) {
    throw new AgentPresentationIpcError('invalid_request')
  }
  return value
}

function validateItems(value: unknown): AgentPresentationItem[] | null {
  if (value === null) return null
  if (!Array.isArray(value)
    || nodeUtilTypes.isProxy(value)
    || Object.getPrototypeOf(value) !== Array.prototype) {
    throw new AgentPresentationIpcError('service_failed')
  }

  let descriptors: Record<PropertyKey, PropertyDescriptor | undefined>
  try {
    descriptors = Object.getOwnPropertyDescriptors(value) as unknown as Record<
      PropertyKey,
      PropertyDescriptor | undefined
    >
  } catch {
    throw new AgentPresentationIpcError('service_failed')
  }
  const keys = Reflect.ownKeys(descriptors)
  const lengthDescriptor = descriptors.length
  const length = lengthDescriptor && 'value' in lengthDescriptor
    ? lengthDescriptor.value
    : undefined
  if (typeof length !== 'number'
    || !Number.isSafeInteger(length)
    || length < 0
    || length > MAX_PRESENTATION_ITEMS
    || keys.length !== length + 1) {
    throw new AgentPresentationIpcError('service_failed')
  }

  const items: AgentPresentationItem[] = []
  for (let index = 0; index < length; index += 1) {
    const descriptor = descriptors[String(index)]
    if (!descriptor
      || !descriptor.enumerable
      || !('value' in descriptor)
      || !isAgentPresentationItem(descriptor.value)) {
      throw new AgentPresentationIpcError('service_failed')
    }
    items.push(descriptor.value)
  }
  if (!keys.every(key => (
    key === 'length'
    || (typeof key === 'string'
      && /^\d+$/u.test(key)
      && Number(key) < length
      && String(Number(key)) === key)
  ))) {
    throw new AgentPresentationIpcError('service_failed')
  }
  return items
}
