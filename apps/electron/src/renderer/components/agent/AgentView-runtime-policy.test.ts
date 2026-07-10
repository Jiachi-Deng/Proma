import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import * as ts from 'typescript'

const source = readFileSync(new URL('./AgentView.tsx', import.meta.url), 'utf-8')
const sourceFile = ts.createSourceFile(
  'AgentView.tsx',
  source,
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.TSX,
)

type RuntimePolicyKey =
  | 'includePermissionModeOverride'
  | 'showPermissionModeSelector'
  | 'canQueueWhileStreaming'
  | 'canFork'
  | 'canRewind'
  | 'canCompact'
  | 'showClaudeInteractionBanners'
  | 'runtimeExecutionChannelId'
  | 'activeQueueMode'

describe('AgentView runtime UI policy source contract', () => {
  test('resolves UI policy only from the persisted runtime binding', () => {
    const initializer = variableInitializer('runtimeUiPolicy')
    const text = compact(initializer.getText(sourceFile))

    expect(text).toContain(
      'resolveAgentRuntimeUiPolicy(sessionMeta?.runtimeBinding)',
    )
    expect(text).not.toMatch(/model(?:Id|Name)?/i)
  })

  test('uses a bound Runtime execution target without inventing a provider model', () => {
    expect(compact(variableInitializer('agentChannelId').getText(sourceFile))).toBe(
      'runtimeUiPolicy.runtimeExecutionChannelId ?? configuredAgentChannelId',
    )

    const model = unwrapParentheses(variableInitializer('agentModelId'))
    expect(ts.isConditionalExpression(model)).toBe(true)
    if (!ts.isConditionalExpression(model)) return
    expect(isDirectPolicyReference(model.condition, 'runtimeExecutionChannelId')).toBe(true)
    expect(compact(model.whenTrue.getText(sourceFile))).toBe('null')
    expect(compact(model.whenFalse.getText(sourceFile))).toBe('configuredAgentModelId')
    expect(
      hasPolicyReference(variableInitializer('hasAvailableModel'), 'runtimeExecutionChannelId'),
    ).toBe(true)
  })

  test('replaces the provider model selector with a fixed Runtime model label', () => {
    expect(
      isWithinPolicyFallback(
        jsxSelfClosingElement('ModelSelector'),
        'runtimeExecutionChannelId',
      ),
    ).toBe(true)
    expect(source).toContain('runtimeUiPolicy.runtimeModelLabel')
    expect(source).toContain('Runtime 使用账户默认模型')
  })

  test('gates every permission mode override payload', () => {
    const overrides = allNodes(sourceFile).filter((node) => (
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node))
      && node.name.getText(sourceFile) === 'permissionModeOverride'
    ))

    expect(overrides.length).toBeGreaterThan(0)
    for (const override of overrides) {
      expect(isWithinPolicyGate(override, 'includePermissionModeOverride')).toBe(true)
    }
  })

  test('hides the permission mode selector behind its policy gate', () => {
    expect(
      isWithinPolicyGate(
        jsxSelfClosingElement('PermissionModeSelector'),
        'showPermissionModeSelector',
      ),
    ).toBe(true)
  })

  for (const component of [
    'PermissionBanner',
    'AskUserBanner',
    'ExitPlanModeBanner',
  ]) {
    test(`hides Claude-only ${component} behind the Claude banner policy`, () => {
      expect(
        isWithinPolicyGate(
          jsxSelfClosingElement(component),
          'showClaudeInteractionBanners',
        ),
      ).toBe(true)
    })
  }

  test('keeps the runtime-neutral HostInteraction banner available', () => {
    const banner = jsxSelfClosingElement('HostInteractionBannerContainer')

    expect(isWithinAnyRuntimePolicyGate(banner)).toBe(false)
  })

  test('disables queue production and consumption for unsupported runtimes', () => {
    expect(hasPolicyReturnGuard(callbackBody('handleSend'), 'canQueueWhileStreaming')).toBe(true)
    expect(
      hasPolicyReference(variableInitializer('canSendQueuedNow'), 'canQueueWhileStreaming'),
    ).toBe(true)
  })

  test('maps active queue delivery to the Runtime-specific interrupt or steer mode', () => {
    const callback = compact(callbackBody('sendPlainTextAgentMessage').getText(sourceFile))
    expect(callback).toContain(
      "backgroundWaiting && runtimeUiPolicy.activeQueueMode === 'interrupt'",
    )
    expect(callback).toContain(
      "runtimeUiPolicy.activeQueueMode === 'interrupt' && streaming",
    )
  })

  test('hides the managed queue behind its policy gate', () => {
    expect(
      isWithinPolicyGate(
        jsxSelfClosingElement('AgentMessageQueue'),
        'canQueueWhileStreaming',
      ),
    ).toBe(true)
  })

  for (const [label, handler, policy] of [
    ['fork', 'handleFork', 'canFork'],
    ['rewind request', 'handleRewindRequest', 'canRewind'],
    ['rewind confirmation', 'handleRewindConfirm', 'canRewind'],
    ['compact', 'handleCompact', 'canCompact'],
  ] as const) {
    test(`guards the ${label} handler with runtime policy`, () => {
      expect(hasPolicyReturnGuard(callbackBody(handler), policy)).toBe(true)
    })
  }

  for (const [prop, handler, policy] of [
    ['onFork', 'handleFork', 'canFork'],
    ['onRewind', 'handleRewindRequest', 'canRewind'],
    ['onCompact', 'handleCompact', 'canCompact'],
  ] as const) {
    test(`disables AgentMessages ${prop} for unsupported runtimes`, () => {
      expectPolicyHandlerProp('AgentMessages', prop, handler, policy)
    })
  }

  test('disables the context compact entry for unsupported runtimes', () => {
    expectPolicyHandlerProp(
      'ContextUsageBadge',
      'onCompact',
      'handleCompact',
      'canCompact',
    )
  })
})

function compact(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function allNodes(root: ts.Node): ts.Node[] {
  const nodes: ts.Node[] = []
  const visit = (node: ts.Node): void => {
    nodes.push(node)
    ts.forEachChild(node, visit)
  }
  visit(root)
  return nodes
}

function variableInitializer(name: string): ts.Expression {
  const declarations = allNodes(sourceFile).filter((node): node is ts.VariableDeclaration => (
    ts.isVariableDeclaration(node)
    && ts.isIdentifier(node.name)
    && node.name.text === name
    && node.initializer !== undefined
  ))
  if (declarations.length !== 1 || !declarations[0]?.initializer) {
    throw new Error(`Expected one initialized variable named ${name}`)
  }
  return declarations[0].initializer
}

function callbackBody(name: string): ts.Block {
  const initializer = variableInitializer(name)
  if (!ts.isCallExpression(initializer)) {
    throw new Error(`Expected ${name} to be initialized by a callback call`)
  }
  const callback = initializer.arguments[0]
  if (
    !callback
    || (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback))
    || !ts.isBlock(callback.body)
  ) {
    throw new Error(`Expected ${name} to contain a block callback`)
  }
  return callback.body
}

function jsxSelfClosingElement(name: string): ts.JsxSelfClosingElement {
  const elements = allNodes(sourceFile).filter((node): node is ts.JsxSelfClosingElement => (
    ts.isJsxSelfClosingElement(node)
    && node.tagName.getText(sourceFile) === name
  ))
  if (elements.length !== 1 || !elements[0]) {
    throw new Error(`Expected one self-closing <${name} /> element`)
  }
  return elements[0]
}

function jsxAttributeExpression(
  componentName: string,
  attributeName: string,
): ts.Expression {
  const element = jsxSelfClosingElement(componentName)
  const attribute = element.attributes.properties.find((property): property is ts.JsxAttribute => (
    ts.isJsxAttribute(property)
    && property.name.getText(sourceFile) === attributeName
  ))
  if (
    !attribute?.initializer
    || !ts.isJsxExpression(attribute.initializer)
    || !attribute.initializer.expression
  ) {
    throw new Error(`Expected ${componentName}.${attributeName} to have an expression`)
  }
  return unwrapParentheses(attribute.initializer.expression)
}

function expectPolicyHandlerProp(
  componentName: string,
  attributeName: string,
  handlerName: string,
  policy: RuntimePolicyKey,
): void {
  const expression = jsxAttributeExpression(componentName, attributeName)
  if (!ts.isConditionalExpression(expression)) {
    throw new Error(
      `Expected ${componentName}.${attributeName} to be a policy conditional`,
    )
  }

  expect(isDirectPolicyReference(expression.condition, policy)).toBe(true)
  expect(compact(expression.whenTrue.getText(sourceFile))).toBe(handlerName)
  expect(compact(expression.whenFalse.getText(sourceFile))).toBe('undefined')
}

function unwrapParentheses(expression: ts.Expression): ts.Expression {
  let current = expression
  while (ts.isParenthesizedExpression(current)) current = current.expression
  return current
}

function isDirectPolicyReference(node: ts.Node, policy: RuntimePolicyKey): boolean {
  const expression = ts.isExpression(node) ? unwrapParentheses(node) : node
  return ts.isPropertyAccessExpression(expression)
    && ts.isIdentifier(expression.expression)
    && expression.expression.text === 'runtimeUiPolicy'
    && expression.name.text === policy
}

function hasPolicyReference(node: ts.Node, policy: RuntimePolicyKey): boolean {
  return allNodes(node).some((candidate) => isDirectPolicyReference(candidate, policy))
}

function hasAnyRuntimePolicyReference(node: ts.Node): boolean {
  return allNodes(node).some((candidate) => (
    ts.isPropertyAccessExpression(candidate)
    && ts.isIdentifier(candidate.expression)
    && candidate.expression.text === 'runtimeUiPolicy'
  ))
}

function containsNode(outer: ts.Node, inner: ts.Node): boolean {
  return outer.pos <= inner.pos && inner.end <= outer.end
}

function isWithinPolicyGate(node: ts.Node, policy: RuntimePolicyKey): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (
      ts.isConditionalExpression(current)
      && isDirectPolicyReference(current.condition, policy)
      && containsNode(current.whenTrue, node)
    ) {
      return true
    }
    if (
      ts.isBinaryExpression(current)
      && current.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      && isDirectPolicyReference(current.left, policy)
      && containsNode(current.right, node)
    ) {
      return true
    }
  }
  return false
}

function isWithinPolicyFallback(node: ts.Node, policy: RuntimePolicyKey): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (
      ts.isConditionalExpression(current)
      && isDirectPolicyReference(current.condition, policy)
      && containsNode(current.whenFalse, node)
    ) {
      return true
    }
  }
  return false
}

function isWithinAnyRuntimePolicyGate(node: ts.Node): boolean {
  for (let current = node.parent; current; current = current.parent) {
    if (
      ts.isConditionalExpression(current)
      && hasAnyRuntimePolicyReference(current.condition)
      && containsNode(current.whenTrue, node)
    ) {
      return true
    }
    if (
      ts.isBinaryExpression(current)
      && current.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
      && hasAnyRuntimePolicyReference(current.left)
      && containsNode(current.right, node)
    ) {
      return true
    }
  }
  return false
}

function hasPolicyReturnGuard(body: ts.Block, policy: RuntimePolicyKey): boolean {
  return allNodes(body).some((node) => {
    if (!ts.isIfStatement(node)) return false
    const hasNegatedPolicy = allNodes(node.expression).some((candidate) => (
      ts.isPrefixUnaryExpression(candidate)
      && candidate.operator === ts.SyntaxKind.ExclamationToken
      && hasPolicyReference(candidate.operand, policy)
    ))
    const returns = allNodes(node.thenStatement).some(ts.isReturnStatement)
    return hasNegatedPolicy && returns
  })
}
