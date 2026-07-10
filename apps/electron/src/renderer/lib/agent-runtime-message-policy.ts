import type { SDKMessage } from '@proma/shared'

export type CodexTransientSDKMessage = SDKMessage & {
  readonly _codexTransient: true
}

/** Codex compatibility bridge 的临时投影消息不应进入实时消息记录。 */
export function isCodexTransientSDKMessage(
  message: SDKMessage,
): message is CodexTransientSDKMessage {
  return '_codexTransient' in message && message._codexTransient === true
}
