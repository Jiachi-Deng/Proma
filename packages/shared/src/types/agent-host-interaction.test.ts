import { describe, expect, test } from 'bun:test'
import {
  AGENT_IPC_CHANNELS,
  AGENT_HOST_APPROVAL_ACTIONS,
  agentHostInteractionResponseMatchesRequest,
  isAgentHostInteractionRequest,
  isAgentHostInteractionResponse,
  isAgentHostInteractionResponseForRequest,
  parseAgentHostInteractionRequest,
  parseAgentHostInteractionResponse,
  type AgentHostInteraction,
  type AgentHostInteractionRequest,
  type AgentHostInteractionResponse,
  type PromaEvent,
} from './index'

const baseEnvelope = {
  schemaVersion: 1 as const,
  requestId: 'proma-request-1',
  runtime: 'codex-app-server' as const,
  sessionId: 'session-1',
  runId: 'run-1',
  providerSessionId: 'thread-1',
  turnId: 'turn-1',
  itemId: 'item-1',
  createdAt: 1_725_000_000_000,
}

function request<TInteraction extends AgentHostInteraction>(
  interaction: TInteraction,
): AgentHostInteractionRequest & { readonly interaction: TInteraction } {
  return { ...baseEnvelope, interaction }
}

const commandRequest = request({
  kind: 'command_execution',
  command: 'bun test',
  cwd: '/workspace/proma',
  reason: 'Run the targeted suite',
})

const fileChangeRequest = request({
  kind: 'file_change',
  reason: 'Apply the generated patch',
  grantRoot: '/workspace/proma/packages/shared',
  changes: [{
    kind: 'update',
    path: '/workspace/proma/packages/shared/src/types/agent.ts',
    unifiedDiff: '--- a/agent.ts\n+++ b/agent.ts\n@@ -1 +1 @@\n-old\n+new\n',
  }],
})

const permissionsRequest = request({
  kind: 'permissions',
  cwd: '/workspace/proma',
  reason: 'Write generated artifacts',
  requestedPermissionProfile: {
    network: { access: 'outbound' },
    fileSystem: [
      { path: '/workspace/proma/packages/shared', access: 'read' },
      { path: '/workspace/proma/packages/shared/src', access: 'write' },
    ],
  },
})

const userInputRequest = request({
  kind: 'user_input',
  questions: [
    {
      id: 'detail-level',
      header: 'Detail',
      question: 'How much detail should be included?',
      required: true,
      multiple: true,
      allowsOther: false,
      isSecret: false,
      options: [
        { label: 'Concise', description: 'Only the result' },
        { label: 'Detailed', description: 'Result and rationale' },
      ],
    },
    {
      id: 'access-token',
      header: 'Token',
      question: 'Provide the temporary token',
      required: true,
      multiple: false,
      allowsOther: true,
      isSecret: true,
      options: null,
    },
  ],
})

const optionalSingleInputRequest = request({
  kind: 'user_input',
  questions: [
    {
      id: 'format',
      header: 'Format',
      question: 'Choose an output format',
      required: false,
      multiple: false,
      allowsOther: true,
      isSecret: false,
      options: [
        { label: 'Markdown', description: 'A Markdown document' },
        { label: 'HTML', description: 'An HTML document' },
      ],
    },
    {
      id: 'notes',
      header: 'Notes',
      question: 'Add any optional notes',
      required: false,
      multiple: false,
      allowsOther: true,
      isSecret: false,
      options: null,
    },
  ],
})

const responseIdentity = {
  requestId: baseEnvelope.requestId,
  sessionId: baseEnvelope.sessionId,
  turnId: baseEnvelope.turnId,
  itemId: baseEnvelope.itemId,
}

describe('Agent Host interaction request contract', () => {
  test('accepts all four renderer-safe interaction requests', () => {
    for (const value of [
      commandRequest,
      fileChangeRequest,
      permissionsRequest,
      userInputRequest,
    ]) {
      expect(isAgentHostInteractionRequest(value)).toBe(true)
      expect(parseAgentHostInteractionRequest(value)).toBe(value)
    }
  })

  test('keeps provider-only state outside the renderer envelope', () => {
    for (const forbiddenField of [
      'profileId',
      'providerRequestId',
      'responder',
      'credentials',
    ]) {
      expect(parseAgentHostInteractionRequest({
        ...commandRequest,
        [forbiddenField]: 'private',
      })).toBeNull()
    }
  })

  test('rejects unknown and extra fields at every request layer', () => {
    expect(parseAgentHostInteractionRequest({
      ...commandRequest,
      schemaVersion: 2,
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...commandRequest,
      runtime: 'unknown-runtime',
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...commandRequest,
      interaction: { kind: 'network_approval' },
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...commandRequest,
      interaction: { ...commandRequest.interaction, providerRequestId: 42 },
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...permissionsRequest,
      interaction: {
        ...permissionsRequest.interaction,
        requestedPermissionProfile: {
          ...permissionsRequest.interaction.requestedPermissionProfile,
          providerProfile: 'danger-full-access',
        },
      },
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...userInputRequest,
      interaction: {
        ...userInputRequest.interaction,
        questions: [{
          ...userInputRequest.interaction.questions[0],
          providerMetadata: {},
        }],
      },
    })).toBeNull()
  })

  test('rejects empty, untrimmed, whitespace, and oversized identifiers', () => {
    const malformedIdentifiers: Array<[keyof typeof baseEnvelope, unknown]> = [
      ['requestId', ''],
      ['sessionId', ' session-1'],
      ['runId', 'run 1'],
      ['providerSessionId', 'thread-1\n'],
      ['turnId', 'x'.repeat(257)],
      ['itemId', null],
    ]

    for (const [field, value] of malformedIdentifiers) {
      expect(parseAgentHostInteractionRequest({
        ...commandRequest,
        [field]: value,
      })).toBeNull()
    }

    expect(parseAgentHostInteractionRequest({
      ...commandRequest,
      createdAt: 1.5,
    })).toBeNull()
  })

  test('rejects relative, traversing, control-character, and non-normalized paths', () => {
    for (const cwd of [
      'workspace/proma',
      '/workspace/../secrets',
      '/workspace//proma',
      '/workspace/proma\n',
    ]) {
      expect(parseAgentHostInteractionRequest({
        ...commandRequest,
        interaction: { ...commandRequest.interaction, cwd },
      })).toBeNull()
    }

    expect(parseAgentHostInteractionRequest({
      ...fileChangeRequest,
      interaction: { ...fileChangeRequest.interaction, grantRoot: './shared' },
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...fileChangeRequest,
      interaction: {
        ...fileChangeRequest.interaction,
        changes: [{
          kind: 'update',
          path: 'src/types/agent.ts',
          unifiedDiff: '',
        }],
      },
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...fileChangeRequest,
      interaction: {
        ...fileChangeRequest.interaction,
        changes: [{
          kind: 'rename',
          path: '/workspace/proma/src/agent.ts',
          destinationPath: '/workspace/proma/src/../outside.ts',
          unifiedDiff: '',
        }],
      },
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...permissionsRequest,
      interaction: {
        ...permissionsRequest.interaction,
        requestedPermissionProfile: {
          network: null,
          fileSystem: [{ path: '../outside', access: 'write' }],
        },
      },
    })).toBeNull()
  })

  test('accepts normalized create, update, delete, and rename file changes', () => {
    expect(parseAgentHostInteractionRequest({
      ...fileChangeRequest,
      interaction: {
        kind: 'file_change',
        reason: null,
        grantRoot: null,
        changes: [
          {
            kind: 'create',
            path: '/workspace/proma/new.ts',
            unifiedDiff: '--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1 @@\n+new\n',
          },
          {
            kind: 'update',
            path: '/workspace/proma/update.ts',
            unifiedDiff: '--- a/update.ts\n+++ b/update.ts\n@@ -1 +1 @@\n-old\n+new\n',
          },
          {
            kind: 'delete',
            path: '/workspace/proma/delete.ts',
            unifiedDiff: '--- a/delete.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n',
          },
          {
            kind: 'rename',
            path: '/workspace/proma/old.ts',
            destinationPath: '/workspace/proma/renamed.ts',
            unifiedDiff: '',
          },
        ],
      },
    })).not.toBeNull()
  })

  test('rejects provider-native, unknown, extra, and malformed file changes', () => {
    const malformedChanges: unknown[] = [
      {
        kind: { type: 'add' },
        path: '/workspace/proma/new.ts',
        unifiedDiff: '',
      },
      {
        kind: 'add',
        path: '/workspace/proma/new.ts',
        unifiedDiff: '',
      },
      {
        kind: 'update',
        path: '/workspace/proma/update.ts',
        unifiedDiff: '',
        providerChange: { type: 'update', move_path: null },
      },
      {
        kind: 'rename',
        path: '/workspace/proma/old.ts',
        unifiedDiff: '',
      },
      {
        kind: 'update',
        path: '/workspace/proma/update.ts',
        destinationPath: '/workspace/proma/other.ts',
        unifiedDiff: '',
      },
      {
        kind: 'rename',
        path: '/workspace/proma/same.ts',
        destinationPath: '/workspace/proma/same.ts',
        unifiedDiff: '',
      },
      {
        kind: 'delete',
        path: '/workspace/proma/delete.ts',
        unifiedDiff: null,
      },
    ]

    for (const malformedChange of malformedChanges) {
      expect(parseAgentHostInteractionRequest({
        ...fileChangeRequest,
        interaction: {
          ...fileChangeRequest.interaction,
          changes: [malformedChange],
        },
      })).toBeNull()
    }
  })

  test('bounds file-change count, path length, and unified diff size', () => {
    expect(parseAgentHostInteractionRequest({
      ...fileChangeRequest,
      interaction: { ...fileChangeRequest.interaction, changes: [] },
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...fileChangeRequest,
      interaction: {
        ...fileChangeRequest.interaction,
        changes: Array.from({ length: 129 }, (_, index) => ({
          kind: 'update',
          path: `/workspace/proma/file-${index}.ts`,
          unifiedDiff: '',
        })),
      },
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...fileChangeRequest,
      interaction: {
        ...fileChangeRequest.interaction,
        changes: [{
          kind: 'update',
          path: `/${'x'.repeat(4_096)}`,
          unifiedDiff: '',
        }],
      },
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...fileChangeRequest,
      interaction: {
        ...fileChangeRequest.interaction,
        changes: [{
          kind: 'update',
          path: '/workspace/proma/large.ts',
          unifiedDiff: 'x'.repeat(1_048_577),
        }],
      },
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...fileChangeRequest,
      interaction: {
        ...fileChangeRequest.interaction,
        changes: Array.from({ length: 5 }, (_, index) => ({
          kind: 'update',
          path: `/workspace/proma/large-${index}.ts`,
          unifiedDiff: 'x'.repeat(900_000),
        })),
      },
    })).toBeNull()
  })

  test('rejects duplicate source or destination paths in one file-change request', () => {
    expect(parseAgentHostInteractionRequest({
      ...fileChangeRequest,
      interaction: {
        ...fileChangeRequest.interaction,
        changes: [
          {
            kind: 'update',
            path: '/workspace/proma/same.ts',
            unifiedDiff: '',
          },
          {
            kind: 'delete',
            path: '/workspace/proma/same.ts',
            unifiedDiff: '',
          },
        ],
      },
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...fileChangeRequest,
      interaction: {
        ...fileChangeRequest.interaction,
        changes: [
          {
            kind: 'rename',
            path: '/workspace/proma/old.ts',
            destinationPath: '/workspace/proma/new.ts',
            unifiedDiff: '',
          },
          {
            kind: 'update',
            path: '/workspace/proma/new.ts',
            unifiedDiff: '',
          },
        ],
      },
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...fileChangeRequest,
      interaction: {
        ...fileChangeRequest.interaction,
        changes: [
          {
            kind: 'update',
            path: 'C:\\Work\\Proma\\same.ts',
            unifiedDiff: '',
          },
          {
            kind: 'delete',
            path: 'c:/work/proma/same.ts',
            unifiedDiff: '',
          },
        ],
      },
    })).toBeNull()
  })

  test('rejects unknown, empty, duplicate, and extended permission profiles', () => {
    expect(parseAgentHostInteractionRequest({
      ...permissionsRequest,
      interaction: {
        ...permissionsRequest.interaction,
        requestedPermissionProfile: { network: null, fileSystem: [] },
      },
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...permissionsRequest,
      interaction: {
        ...permissionsRequest.interaction,
        requestedPermissionProfile: {
          network: { access: 'internet' },
          fileSystem: [],
        },
      },
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...permissionsRequest,
      interaction: {
        ...permissionsRequest.interaction,
        requestedPermissionProfile: {
          network: null,
          fileSystem: [{ path: '/workspace/proma', access: 'execute' }],
        },
      },
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...permissionsRequest,
      interaction: {
        ...permissionsRequest.interaction,
        requestedPermissionProfile: {
          network: null,
          fileSystem: [
            { path: '/workspace/proma', access: 'write' },
            { path: '/workspace/proma', access: 'write' },
          ],
        },
      },
    })).toBeNull()
  })

  test('rejects duplicate questions, duplicate options, and secret options', () => {
    const firstQuestion = userInputRequest.interaction.questions[0]!
    expect(parseAgentHostInteractionRequest({
      ...userInputRequest,
      interaction: {
        kind: 'user_input',
        questions: [firstQuestion, firstQuestion],
      },
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...userInputRequest,
      interaction: {
        kind: 'user_input',
        questions: [{
          ...firstQuestion,
          options: [
            { label: 'Same', description: 'First' },
            { label: 'Same', description: 'Second' },
          ],
        }],
      },
    })).toBeNull()
    expect(parseAgentHostInteractionRequest({
      ...userInputRequest,
      interaction: {
        kind: 'user_input',
        questions: [{
          ...userInputRequest.interaction.questions[1],
          options: [{ label: 'Leaked', description: '' }],
        }],
      },
    })).toBeNull()
  })

  test('requires exact boolean choice semantics and rejects multiple free text', () => {
    const firstQuestion = userInputRequest.interaction.questions[0]!

    for (const field of ['required', 'multiple'] as const) {
      const malformed = { ...firstQuestion } as Record<string, unknown>
      delete malformed[field]
      expect(parseAgentHostInteractionRequest({
        ...userInputRequest,
        interaction: { kind: 'user_input', questions: [malformed] },
      })).toBeNull()

      expect(parseAgentHostInteractionRequest({
        ...userInputRequest,
        interaction: {
          kind: 'user_input',
          questions: [{ ...firstQuestion, [field]: { valueOf: () => true } }],
        },
      })).toBeNull()
    }

    expect(parseAgentHostInteractionRequest({
      ...userInputRequest,
      interaction: {
        kind: 'user_input',
        questions: [{
          ...userInputRequest.interaction.questions[1],
          multiple: true,
        }],
      },
    })).toBeNull()
  })

  test('fails closed instead of throwing on hostile unknown objects', () => {
    const hostile = new Proxy({}, {
      ownKeys() {
        throw new Error('untrusted getter')
      },
    })

    expect(isAgentHostInteractionRequest(hostile)).toBe(false)
    expect(parseAgentHostInteractionRequest(hostile)).toBeNull()
  })
})

describe('Agent Host interaction response contract', () => {
  test('accepts only the four approval actions for command, file, and permissions', () => {
    expect(AGENT_HOST_APPROVAL_ACTIONS).toEqual([
      'allow_once',
      'allow_session',
      'deny',
      'cancel',
    ])

    for (const pendingRequest of [commandRequest, fileChangeRequest, permissionsRequest]) {
      for (const action of AGENT_HOST_APPROVAL_ACTIONS) {
        const response: AgentHostInteractionResponse = {
          type: 'approval',
          interactionKind: pendingRequest.interaction.kind,
          action,
          ...responseIdentity,
        }

        expect(isAgentHostInteractionResponse(response)).toBe(true)
        expect(parseAgentHostInteractionResponse(response, pendingRequest)).toBe(response)
      }
    }
  })

  test('accepts strict user-input submit and cancel responses', () => {
    const submitResponse = {
      type: 'user_input' as const,
      action: 'submit' as const,
      ...responseIdentity,
      answers: {
        'detail-level': ['Detailed'],
        'access-token': ['secret-value'],
      },
    }
    const cancelResponse = {
      type: 'user_input' as const,
      action: 'cancel' as const,
      ...responseIdentity,
    }

    expect(parseAgentHostInteractionResponse(submitResponse, userInputRequest)).toBe(submitResponse)
    expect(parseAgentHostInteractionResponse(cancelResponse, userInputRequest)).toBe(cancelResponse)
  })

  test('omits unanswered optional questions and still validates supplied answers', () => {
    const emptyResponse = {
      type: 'user_input' as const,
      action: 'submit' as const,
      ...responseIdentity,
      answers: {},
    }
    const suppliedResponse = {
      ...emptyResponse,
      answers: { format: ['Markdown'] },
    }

    expect(isAgentHostInteractionResponse(emptyResponse)).toBe(true)
    expect(parseAgentHostInteractionResponse(emptyResponse, optionalSingleInputRequest))
      .toBe(emptyResponse)
    expect(parseAgentHostInteractionResponse(suppliedResponse, optionalSingleInputRequest))
      .toBe(suppliedResponse)
    expect(parseAgentHostInteractionResponse(emptyResponse, userInputRequest)).toBeNull()
  })

  test('enforces single and multiple option cardinality from the pending request', () => {
    const singleResponse = {
      type: 'user_input' as const,
      action: 'submit' as const,
      ...responseIdentity,
      answers: { format: ['Markdown'] },
    }
    const multipleResponse = {
      ...singleResponse,
      answers: { format: ['Markdown', 'HTML'] },
    }

    expect(parseAgentHostInteractionResponse(singleResponse, optionalSingleInputRequest))
      .toBe(singleResponse)
    expect(parseAgentHostInteractionResponse(multipleResponse, optionalSingleInputRequest))
      .toBeNull()

    const requiredMultipleRequest = request({
      kind: 'user_input',
      questions: [{
        ...optionalSingleInputRequest.interaction.questions[0]!,
        required: true,
        multiple: true,
      }],
    })
    expect(parseAgentHostInteractionResponse(multipleResponse, requiredMultipleRequest))
      .toBe(multipleResponse)
  })

  test('requires all four correlation identifiers to match the pending request', () => {
    const validResponse = {
      type: 'approval' as const,
      interactionKind: 'command_execution' as const,
      action: 'allow_once' as const,
      ...responseIdentity,
    }

    expect(agentHostInteractionResponseMatchesRequest(validResponse, commandRequest)).toBe(true)

    for (const field of ['requestId', 'sessionId', 'turnId', 'itemId'] as const) {
      const mismatchedResponse = { ...validResponse, [field]: `other-${field}` }
      expect(agentHostInteractionResponseMatchesRequest(mismatchedResponse, commandRequest)).toBe(false)
      expect(parseAgentHostInteractionResponse(mismatchedResponse, commandRequest)).toBeNull()
    }

    const missingItemId = { ...validResponse } as Record<string, unknown>
    delete missingItemId.itemId
    expect(isAgentHostInteractionResponse(missingItemId)).toBe(false)
  })

  test('rejects approval kind mismatch, unknown actions, and extra response fields', () => {
    expect(parseAgentHostInteractionResponse({
      type: 'approval',
      interactionKind: 'file_change',
      action: 'allow_once',
      ...responseIdentity,
    }, commandRequest)).toBeNull()
    expect(parseAgentHostInteractionResponse({
      type: 'approval',
      interactionKind: 'command_execution',
      action: 'accept',
      ...responseIdentity,
    }, commandRequest)).toBeNull()
    expect(parseAgentHostInteractionResponse({
      type: 'approval',
      interactionKind: 'user_input',
      action: 'allow_once',
      ...responseIdentity,
    }, userInputRequest)).toBeNull()
    expect(parseAgentHostInteractionResponse({
      type: 'approval',
      interactionKind: 'command_execution',
      action: 'allow_once',
      ...responseIdentity,
      providerDecision: 'accept',
    }, commandRequest)).toBeNull()
    expect(parseAgentHostInteractionResponse({
      type: 'user_input',
      action: 'cancel',
      ...responseIdentity,
    }, commandRequest)).toBeNull()
  })

  test('enforces strict submit and cancel structures', () => {
    expect(parseAgentHostInteractionResponse({
      type: 'user_input',
      action: 'cancel',
      ...responseIdentity,
      answers: {},
    }, userInputRequest)).toBeNull()
    expect(parseAgentHostInteractionResponse({
      type: 'user_input',
      action: 'submit',
      ...responseIdentity,
    }, userInputRequest)).toBeNull()
    expect(parseAgentHostInteractionResponse({
      type: 'user_input',
      action: 'submit',
      ...responseIdentity,
      answers: {
        'detail-level': ['Detailed'],
      },
    }, userInputRequest)).toBeNull()
    expect(parseAgentHostInteractionResponse({
      type: 'user_input',
      action: 'submit',
      ...responseIdentity,
      answers: {
        'detail-level': ['Unknown option'],
        'access-token': ['secret-value'],
      },
    }, userInputRequest)).toBeNull()
    expect(parseAgentHostInteractionResponse({
      type: 'user_input',
      action: 'submit',
      ...responseIdentity,
      answers: {
        'detail-level': ['Detailed'],
        'access-token': ['secret-value'],
        extra: ['unexpected'],
      },
    }, userInputRequest)).toBeNull()
  })

  test('keeps secret metadata out of responses and rejects malformed secret answers', () => {
    const validResponse = {
      type: 'user_input' as const,
      action: 'submit' as const,
      ...responseIdentity,
      answers: {
        'detail-level': ['Concise'],
        'access-token': ['secret-value'],
      },
    }
    const parsed = parseAgentHostInteractionResponse(validResponse, userInputRequest)

    expect(parsed).toBe(validResponse)
    expect(parsed && 'isSecret' in parsed).toBe(false)
    expect(parsed && Object.keys(parsed).sort()).toEqual([
      'action',
      'answers',
      'itemId',
      'requestId',
      'sessionId',
      'turnId',
      'type',
    ])
    expect(isAgentHostInteractionResponseForRequest({
      ...validResponse,
      isSecret: true,
    }, userInputRequest)).toBe(false)
    expect(parseAgentHostInteractionResponse({
      ...validResponse,
      answers: {
        ...validResponse.answers,
        'access-token': { answers: ['secret-value'] },
      },
    }, userInputRequest)).toBeNull()
    expect(parseAgentHostInteractionResponse({
      ...validResponse,
      answers: {
        ...validResponse.answers,
        'access-token': ['first-secret', 'second-secret'],
      },
    }, userInputRequest)).toBeNull()
  })

  test('fails closed instead of throwing on hostile response objects', () => {
    const hostile = new Proxy({}, {
      getPrototypeOf() {
        throw new Error('untrusted response')
      },
    })

    expect(isAgentHostInteractionResponse(hostile)).toBe(false)
    expect(parseAgentHostInteractionResponse(hostile, commandRequest)).toBeNull()
  })
})

describe('Proma host interaction events', () => {
  test('carry only the renderer-safe request or minimal resolution metadata', () => {
    const requested: PromaEvent = {
      type: 'host_interaction_requested',
      request: commandRequest,
    }
    const resolved: PromaEvent = {
      type: 'host_interaction_resolved',
      requestId: commandRequest.requestId,
      sessionId: commandRequest.sessionId,
      reason: 'responded',
    }

    expect(requested).toEqual({
      type: 'host_interaction_requested',
      request: commandRequest,
    })
    expect(resolved).toEqual({
      type: 'host_interaction_resolved',
      requestId: commandRequest.requestId,
      sessionId: commandRequest.sessionId,
      reason: 'responded',
    })
  })
})

describe('Agent Host interaction IPC channels', () => {
  test('uses two explicit and distinct invoke channels', () => {
    expect(AGENT_IPC_CHANNELS.HOST_INTERACTION_PENDING_SNAPSHOT)
      .toBe('agent:host-interaction:pending-snapshot')
    expect(AGENT_IPC_CHANNELS.HOST_INTERACTION_RESPOND)
      .toBe('agent:host-interaction:respond')
    expect(AGENT_IPC_CHANNELS.HOST_INTERACTION_PENDING_SNAPSHOT)
      .not.toBe(AGENT_IPC_CHANNELS.HOST_INTERACTION_RESPOND)
  })
})
