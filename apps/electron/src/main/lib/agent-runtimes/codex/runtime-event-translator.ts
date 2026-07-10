import type { AppServerNotification } from './app-server-transport'

export interface TranslatedCodexNotification {
  type: string
  providerSessionId?: string
  turnId?: string
  itemId?: string
  payload: {
    method: string
    params: unknown
  }
}

const EVENT_TYPE_BY_METHOD: Readonly<Record<string, string>> = {
  'thread/started': 'thread.started',
  'turn/started': 'turn.started',
  'turn/completed': 'turn.completed',
  'item/started': 'item.started',
  'item/completed': 'item.completed',
  'item/agentMessage/delta': 'message.delta',
  'item/commandExecution/outputDelta': 'command.output.delta',
  'item/fileChange/patchUpdated': 'file_change.patch.updated',
  'item/mcpToolCall/progress': 'tool.progress',
  'item/reasoning/summaryTextDelta': 'reasoning.summary.delta',
  'item/reasoning/textDelta': 'reasoning.delta',
  'turn/diff/updated': 'turn.diff.updated',
  'thread/tokenUsage/updated': 'usage.updated',
  error: 'provider.error',
}

const hasOwn = (value: object, key: PropertyKey): boolean =>
  Object.prototype.hasOwnProperty.call(value, key)

const asRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Readonly<Record<string, unknown>>
}

const asId = (value: unknown): string | undefined => {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.length > 256
    || value !== value.trim()
    || /[\u0000-\u001f\u007f]/.test(value)
  ) return undefined
  return value
}

const ownValue = (
  record: Readonly<Record<string, unknown>>,
  key: string,
): unknown => hasOwn(record, key) ? record[key] : undefined

const nestedId = (
  params: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined => {
  const nested = asRecord(ownValue(params, key))
  return nested ? asId(ownValue(nested, 'id')) : undefined
}

export function getCodexNotificationThreadId(
  notification: AppServerNotification,
): string | undefined {
  const params = asRecord(notification.params)
  if (!params) return undefined

  return asId(ownValue(params, 'threadId')) ?? nestedId(params, 'thread')
}

export function translateCodexNotification(
  notification: AppServerNotification,
): TranslatedCodexNotification {
  const params = asRecord(notification.params)
  const providerSessionId = getCodexNotificationThreadId(notification)
  const turnId = params
    ? nestedId(params, 'turn') ?? asId(ownValue(params, 'turnId'))
    : undefined
  const itemId = params
    ? nestedId(params, 'item') ?? asId(ownValue(params, 'itemId'))
    : undefined

  return {
    type: EVENT_TYPE_BY_METHOD[notification.method] ?? 'provider.unknown',
    ...(providerSessionId === undefined ? {} : { providerSessionId }),
    ...(turnId === undefined ? {} : { turnId }),
    ...(itemId === undefined ? {} : { itemId }),
    payload: {
      method: notification.method,
      params: notification.params,
    },
  }
}
