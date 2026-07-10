import type { IpcMain, IpcMainInvokeEvent } from 'electron'
import { AGENT_IPC_CHANNELS } from '@proma/shared'
import type { AgentHostInteractionService } from './agent-host-interaction-service'

const MAX_IDENTIFIER_LENGTH = 256

export type AgentHostInteractionIpcMain = Pick<IpcMain, 'handle' | 'removeHandler'>

export type AgentHostInteractionIpcService = Pick<
  AgentHostInteractionService,
  'listPending' | 'respond'
>

export interface RegisterAgentHostInteractionIpcOptions {
  readonly ipcMain: AgentHostInteractionIpcMain
  readonly service: AgentHostInteractionIpcService
  readonly isTrustedSender: (event: IpcMainInvokeEvent) => boolean
}

export type AgentHostInteractionIpcErrorCode =
  | 'unauthorized'
  | 'invalid_request'
  | 'service_failed'

const ERROR_MESSAGES: Record<AgentHostInteractionIpcErrorCode, string> = {
  unauthorized: 'Agent Host interaction IPC request is not authorized',
  invalid_request: 'Agent Host interaction IPC request is invalid',
  service_failed: 'Agent Host interaction IPC request failed',
}

export class AgentHostInteractionIpcError extends Error {
  constructor(readonly code: AgentHostInteractionIpcErrorCode) {
    super(ERROR_MESSAGES[code])
    this.name = 'AgentHostInteractionIpcError'
  }
}

function parseOptionalSessionId(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string'
    || value.length === 0
    || value.length > MAX_IDENTIFIER_LENGTH
    || value !== value.trim()
    || /[\s\x00-\x1f\x7f]/u.test(value)) {
    throw new AgentHostInteractionIpcError('invalid_request')
  }
  return value
}

function assertTrustedSender(
  event: IpcMainInvokeEvent,
  isTrustedSender: RegisterAgentHostInteractionIpcOptions['isTrustedSender'],
): void {
  let trusted = false
  try {
    trusted = isTrustedSender(event) === true
  } catch {
    trusted = false
  }

  if (!trusted) throw new AgentHostInteractionIpcError('unauthorized')
}

function callService<TResult>(callback: () => TResult): TResult {
  try {
    return callback()
  } catch {
    throw new AgentHostInteractionIpcError('service_failed')
  }
}

/**
 * Register the dormant Host interaction invoke handlers.
 *
 * The caller owns main-window/main-frame identity and must inject that policy.
 * No handler is registered until this function is called by later composition.
 */
export function registerAgentHostInteractionIpc(
  options: RegisterAgentHostInteractionIpcOptions,
): () => void {
  if (typeof options !== 'object' || options === null) {
    throw new TypeError('Agent Host interaction IPC options are required')
  }
  if (typeof options.ipcMain?.handle !== 'function'
    || typeof options.ipcMain?.removeHandler !== 'function'
    || typeof options.service?.listPending !== 'function'
    || typeof options.service?.respond !== 'function'
    || typeof options.isTrustedSender !== 'function') {
    throw new TypeError('Agent Host interaction IPC dependencies are invalid')
  }

  const registeredChannels = new Set<string>()

  const removeRegisteredHandlers = (): void => {
    let firstError: unknown
    for (const channel of [...registeredChannels].reverse()) {
      try {
        options.ipcMain.removeHandler(channel)
        registeredChannels.delete(channel)
      } catch (error) {
        firstError ??= error
      }
    }
    if (firstError !== undefined) throw firstError
  }

  const pendingHandler = (
    event: IpcMainInvokeEvent,
    sessionIdValue?: unknown,
    ...extraArguments: unknown[]
  ) => {
    assertTrustedSender(event, options.isTrustedSender)
    if (extraArguments.length > 0) {
      throw new AgentHostInteractionIpcError('invalid_request')
    }
    const sessionId = parseOptionalSessionId(sessionIdValue)
    return callService(() => options.service.listPending(sessionId))
  }

  const respondHandler = (
    event: IpcMainInvokeEvent,
    untrustedResponse: unknown,
    ...extraArguments: unknown[]
  ): { accepted: boolean } => {
    assertTrustedSender(event, options.isTrustedSender)
    if (extraArguments.length > 0) {
      throw new AgentHostInteractionIpcError('invalid_request')
    }
    const result = callService(() => options.service.respond(untrustedResponse))
    if (typeof result !== 'object'
      || result === null
      || typeof result.accepted !== 'boolean') {
      throw new AgentHostInteractionIpcError('service_failed')
    }
    return { accepted: result.accepted }
  }

  try {
    options.ipcMain.handle(
      AGENT_IPC_CHANNELS.HOST_INTERACTION_PENDING_SNAPSHOT,
      pendingHandler,
    )
    registeredChannels.add(AGENT_IPC_CHANNELS.HOST_INTERACTION_PENDING_SNAPSHOT)

    options.ipcMain.handle(
      AGENT_IPC_CHANNELS.HOST_INTERACTION_RESPOND,
      respondHandler,
    )
    registeredChannels.add(AGENT_IPC_CHANNELS.HOST_INTERACTION_RESPOND)
  } catch (registrationError) {
    try {
      removeRegisteredHandlers()
    } catch (rollbackError) {
      throw new AggregateError(
        [registrationError, rollbackError],
        'Agent Host interaction IPC registration and rollback failed',
      )
    }
    throw registrationError
  }

  return removeRegisteredHandlers
}
