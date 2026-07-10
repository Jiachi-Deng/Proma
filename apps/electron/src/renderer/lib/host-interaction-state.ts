import type {
  AgentHostInteraction,
  AgentHostInteractionRequest,
} from '@proma/shared'

export type HostInteractionPendingState = Map<
  string,
  readonly AgentHostInteractionRequest[]
>

export interface HostInteractionResolvedIdentity {
  readonly requestId: string
  readonly sessionId: string
}

interface IndexedRequest {
  readonly request: AgentHostInteractionRequest
  readonly hasIdentityConflict: boolean
}

function compareRequestOrder(
  left: AgentHostInteractionRequest,
  right: AgentHostInteractionRequest,
): number {
  if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt
  if (left.requestId < right.requestId) return -1
  if (left.requestId > right.requestId) return 1
  return 0
}

export function sortHostInteractionRequests(
  requests: readonly AgentHostInteractionRequest[],
): AgentHostInteractionRequest[] {
  return [...requests].sort(compareRequestOrder)
}

function hasSameIdentity(
  left: AgentHostInteractionRequest,
  right: AgentHostInteractionRequest,
): boolean {
  return left.requestId === right.requestId
    && left.sessionId === right.sessionId
    && left.turnId === right.turnId
    && left.itemId === right.itemId
}

function cloneInteraction(interaction: AgentHostInteraction): AgentHostInteraction {
  switch (interaction.kind) {
    case 'command_execution':
      return { ...interaction }
    case 'file_change':
      return {
        ...interaction,
        changes: interaction.changes.map((change) => ({ ...change })),
      }
    case 'permissions':
      return {
        ...interaction,
        requestedPermissionProfile: {
          network: interaction.requestedPermissionProfile.network
            ? { ...interaction.requestedPermissionProfile.network }
            : null,
          fileSystem: interaction.requestedPermissionProfile.fileSystem.map(
            (permission) => ({ ...permission }),
          ),
        },
      }
    case 'user_input':
      return {
        ...interaction,
        questions: interaction.questions.map((question) => ({
          ...question,
          options: question.options?.map((option) => ({ ...option })) ?? null,
        })),
      }
  }
}

function cloneRequest(
  request: AgentHostInteractionRequest,
): AgentHostInteractionRequest {
  return {
    ...request,
    interaction: cloneInteraction(request.interaction),
  }
}

function indexRequests(
  state: ReadonlyMap<string, readonly AgentHostInteractionRequest[]>,
): Map<string, IndexedRequest> {
  const indexed = new Map<string, IndexedRequest>()

  for (const requests of state.values()) {
    for (const request of requests) {
      const existing = indexed.get(request.requestId)
      if (!existing) {
        indexed.set(request.requestId, {
          request,
          hasIdentityConflict: false,
        })
        continue
      }

      indexed.set(request.requestId, {
        request: existing.request,
        hasIdentityConflict: existing.hasIdentityConflict
          || !hasSameIdentity(existing.request, request),
      })
    }
  }

  return indexed
}

function groupRequestsBySession(
  requests: Iterable<AgentHostInteractionRequest>,
): HostInteractionPendingState {
  const grouped = new Map<string, AgentHostInteractionRequest[]>()

  for (const request of requests) {
    const sessionRequests = grouped.get(request.sessionId) ?? []
    sessionRequests.push(request)
    grouped.set(request.sessionId, sessionRequests)
  }

  const result: HostInteractionPendingState = new Map()
  for (const [sessionId, sessionRequests] of grouped) {
    if (sessionRequests.length > 0) {
      result.set(sessionId, sortHostInteractionRequests(sessionRequests))
    }
  }
  return result
}

/**
 * Replace local pending state with a trusted-host snapshot.
 *
 * A request ID is immutable once observed. Reusing it for a different
 * session/turn/item rejects the whole snapshot so a stale or malformed replay
 * cannot silently replace the request the user is approving.
 */
export function replaceHostInteractionSnapshot(
  state: HostInteractionPendingState,
  snapshot: readonly AgentHostInteractionRequest[],
): HostInteractionPendingState {
  const currentById = indexRequests(state)
  const snapshotById = new Map<string, AgentHostInteractionRequest>()

  for (const request of snapshot) {
    const current = currentById.get(request.requestId)
    if (current?.hasIdentityConflict
      || (current && !hasSameIdentity(current.request, request))) {
      return state
    }

    const accepted = snapshotById.get(request.requestId)
    if (accepted) {
      if (!hasSameIdentity(accepted, request)) return state
      continue
    }

    snapshotById.set(request.requestId, cloneRequest(request))
  }

  return groupRequestsBySession(snapshotById.values())
}

/** Insert or refresh one request without disturbing pending background sessions. */
export function upsertHostInteractionRequest(
  state: HostInteractionPendingState,
  incoming: AgentHostInteractionRequest,
): HostInteractionPendingState {
  const existing = indexRequests(state).get(incoming.requestId)
  if (existing?.hasIdentityConflict
    || (existing && !hasSameIdentity(existing.request, incoming))) {
    return state
  }

  const next = new Map(state)
  const sessionRequests = next.get(incoming.sessionId) ?? []
  const withoutDuplicate = sessionRequests.filter(
    (request) => request.requestId !== incoming.requestId,
  )
  next.set(
    incoming.sessionId,
    sortHostInteractionRequests([...withoutDuplicate, cloneRequest(incoming)]),
  )
  return next
}

/** Remove a resolved request only from the session named by the event. */
export function removeResolvedHostInteraction(
  state: HostInteractionPendingState,
  resolved: HostInteractionResolvedIdentity,
): HostInteractionPendingState {
  const sessionRequests = state.get(resolved.sessionId)
  if (!sessionRequests?.some((request) => request.requestId === resolved.requestId)) {
    return state
  }

  const next = new Map(state)
  const remaining = sessionRequests.filter(
    (request) => request.requestId !== resolved.requestId,
  )
  if (remaining.length === 0) {
    next.delete(resolved.sessionId)
  } else {
    next.set(resolved.sessionId, remaining)
  }
  return next
}
