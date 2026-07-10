import * as React from 'react'
import { useAtom } from 'jotai'
import { toast } from 'sonner'
import type { AgentHostInteractionResponse } from '@proma/shared'
import { allPendingHostInteractionRequestsAtom } from '@/atoms/agent-atoms'
import {
  removeResolvedHostInteraction,
  replaceHostInteractionSnapshot,
} from '@/lib/host-interaction-state'
import { HostInteractionBanner } from './HostInteractionBanner'

interface HostInteractionBannerContainerProps {
  readonly sessionId: string
}

export function requireAcceptedHostInteractionResponse(
  result: { readonly accepted: boolean },
): void {
  if (!result.accepted) throw new Error('Host interaction is no longer pending')
}

/** Trusted-shell container. Answers are sent directly to preload and never enter renderer state. */
export function HostInteractionBannerContainer({
  sessionId,
}: HostInteractionBannerContainerProps): React.ReactElement | null {
  const [pendingBySession, setPendingBySession] = useAtom(
    allPendingHostInteractionRequestsAtom,
  )
  const request = pendingBySession.get(sessionId)?.[0]

  const respond = React.useCallback(async (
    response: AgentHostInteractionResponse,
  ): Promise<void> => {
    if (!request) return

    try {
      const result = await window.electronAPI.respondHostInteraction(response)
      requireAcceptedHostInteractionResponse(result)
      setPendingBySession((current) => removeResolvedHostInteraction(current, {
        requestId: request.requestId,
        sessionId: request.sessionId,
      }))
    } catch (error) {
      try {
        const snapshot = await window.electronAPI.getPendingHostInteractions()
        setPendingBySession((current) => replaceHostInteractionSnapshot(current, snapshot))
      } catch {
        // 保留当前请求，让用户可以重试；不得记录 response 或 secret answer。
      }
      toast.error('响应未送达，请重试')
      throw error
    }
  }, [request, setPendingBySession])

  if (!request) return null
  return <HostInteractionBanner request={request} busy={false} onRespond={respond} />
}
