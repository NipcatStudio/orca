import ts from 'typescript-api'

const kind = ts.SyntaxKind

function find(root, matches) {
  const found = []
  function visit(node) {
    if (matches(node)) {
      found.push(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(root)
  return found
}

function id(node, name) {
  return ts.isIdentifier(node) && node.text === name
}

function isCall(node, name) {
  return ts.isCallExpression(node) && id(node.expression, name)
}

function calls(root, name) {
  return find(root, (node) => isCall(node, name))
}

function hasProp(root, name) {
  return (
    find(
      root,
      (node) =>
        (ts.isPropertySignature(node) ||
          ts.isPropertyAssignment(node) ||
          ts.isShorthandPropertyAssignment(node)) &&
        node.name &&
        id(node.name, name)
    ).length > 0
  )
}

function hasMemberCall(root, object, method) {
  return (
    find(
      root,
      (node) =>
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        id(node.expression.expression, object) &&
        node.expression.name.text === method
    ).length > 0
  )
}

function hasImportFrom(file, specifier, symbol) {
  return file.statements.some(
    (stmt) =>
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text === specifier &&
      stmt.importClause?.namedBindings &&
      ts.isNamedImports(stmt.importClause.namedBindings) &&
      stmt.importClause.namedBindings.elements.some((el) => id(el.name, symbol))
  )
}

function body(root, name) {
  const matches = find(
    root,
    (node) =>
      (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
      node.body &&
      node.name?.text === name
  )
  if (matches.length !== 1) {
    throw new Error(`Expected one ${name}, found ${matches.length}`)
  }
  return matches[0].body
}

export const botFocusChecks = {
  // D13: default-ON boolean setting in BotsGlobalSettings and helper
  botFocusSetting(globalSettings, focusHelper) {
    const helperBody = body(focusHelper, 'isNipcatBotFocusEnabled')
    const notFalse = find(
      helperBody,
      (node) =>
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === kind.ExclamationEqualsEqualsToken &&
        node.right.kind === kind.FalseKeyword &&
        ts.isPropertyAccessExpression(node.left) &&
        node.left.name.text === 'nipcatBotFocusEnabled'
    )
    return hasProp(globalSettings, 'nipcatBotFocusEnabled') && notFalse.length === 1
  },

  // D14: Settings UI mounts NipcatBotFocusRow and toggles nipcatBotFocusEnabled
  botFocusSettingsRow(pane, row) {
    const jsxMounted =
      find(
        pane,
        (node) =>
          (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
          id(node.tagName, 'NipcatBotFocusRow')
      ).length === 1
    return (
      hasImportFrom(pane, './NipcatBotFocusRow', 'NipcatBotFocusRow') &&
      jsxMounted &&
      calls(row, 'isNipcatBotFocusEnabled').length === 1 &&
      calls(row, 'updateSettings').length === 1 &&
      hasProp(row, 'nipcatBotFocusEnabled')
    )
  },

  // D15: rules assembly applies Needs you short rule on shared path + fallback reconcile
  focusRulesAssembly(preamble, rulesUpdate) {
    const sections = body(preamble, 'botRulesSections')
    const resolved = body(rulesUpdate, 'resolvedBotTurnRules')
    const cacheKeyHasFocus =
      find(
        sections,
        (node) =>
          ts.isArrayLiteralExpression(node) && node.elements.some((el) => id(el, 'focusEnabled'))
      ).length > 0
    return (
      cacheKeyHasFocus &&
      calls(sections, 'applyNipcatBotFocusRulesBlock').length === 1 &&
      calls(resolved, 'reconcileNipcatFallbackRulesBlock').length === 1 &&
      calls(resolved, 'currentNipcatBotFocusEnabled').length === 1
    )
  },

  // D16: Win32 Antigravity exception stays testable pure predicate gated by focusEnabled
  focusPlatformGate(preamble, focusRules) {
    const guardBody = body(focusRules, 'shouldIncludeWindowsSandboxCliRule')
    const hasWin32 =
      find(guardBody, (node) => ts.isStringLiteral(node) && node.text === 'win32').length === 1
    const hasAntigravity =
      find(guardBody, (node) => ts.isStringLiteral(node) && node.text === 'antigravity').length ===
      1
    const hasFocusNegation =
      find(
        guardBody,
        (node) =>
          ts.isPrefixUnaryExpression(node) &&
          node.operator === kind.ExclamationToken &&
          id(node.operand, 'focusEnabled')
      ).length === 1
    return (
      calls(preamble, 'shouldIncludeWindowsSandboxCliRule').length === 1 &&
      hasWin32 &&
      hasAntigravity &&
      hasFocusNegation
    )
  },

  // D17: native 5th-turn counter stays intact while bot-turn-notes wraps with focusUnansweredQuestionNote
  focusUnanswered(unansweredFile, notesFile) {
    const nativeFn = body(unansweredFile, 'botUnansweredQuestionNote')
    const hasModulo =
      find(
        nativeFn,
        (node) =>
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind === kind.PercentToken &&
          id(node.right, 'UNANSWERED_QUESTION_NOTE_EVERY_TURNS')
      ).length === 1
    return (
      hasModulo &&
      !!body(unansweredFile, 'botNeedsYouInChatNote') &&
      calls(notesFile, 'focusUnansweredQuestionNote').length === 1 &&
      calls(notesFile, 'botUnansweredQuestionNote').length === 1
    )
  },

  // D18: bot-turn-ended dispatches activeWork to sidecar; OFF/Home delegates to native readBotActiveWork
  focusActiveWorkDispatch(turnEnded, activeWorkSidecar) {
    const hooksBody = body(turnEnded, 'botSessionHooks')
    const hasSidecarImport =
      find(
        hooksBody,
        (node) => ts.isStringLiteral(node) && node.text === './nipcat-bot-active-work'
      ).length === 1
    const dispatchBody = body(activeWorkSidecar, 'readNipcatActiveWork')
    return (
      hasSidecarImport &&
      calls(hooksBody, 'readNipcatActiveWork').length === 1 &&
      calls(dispatchBody, 'readBotActiveWork').length >= 2 &&
      calls(dispatchBody, 'resolveNipcatActiveWorkLane').length === 1
    )
  },

  // D19: Topic Lane activeWork queries pass laneId + people scope and key cache by chatRoots + epoch
  focusLaneReads(activeWorkSidecar) {
    const dispatchBody = body(activeWorkSidecar, 'readNipcatActiveWork')
    const hasLaneId =
      find(
        dispatchBody,
        (node) =>
          ts.isPropertyAssignment(node) &&
          id(node.name, 'laneId') &&
          ts.isPropertyAccessExpression(node.initializer) &&
          id(node.initializer.expression, 'lane') &&
          node.initializer.name.text === 'laneId'
      ).length === 1
    const hasPeopleSpread =
      find(dispatchBody, (node) => ts.isSpreadAssignment(node) && id(node.expression, 'people'))
        .length === 1
    const hasChatRootsInKey =
      find(
        dispatchBody,
        (node) =>
          ts.isPropertyAccessExpression(node) &&
          id(node.expression, 'lane') &&
          node.name.text === 'chatRoots'
      ).length >= 2
    const hasEpochInKey =
      find(
        dispatchBody,
        (node) =>
          ts.isPropertyAccessExpression(node) &&
          id(node.expression, 'policy') &&
          node.name.text === 'epoch'
      ).length >= 2
    return (
      calls(activeWorkSidecar, 'createBotActiveWorkReader').length === 1 &&
      hasLaneId &&
      hasPeopleSpread &&
      hasChatRootsInKey &&
      hasEpochInKey
    )
  },

  // D20: Worker filtering runs before host hydration and canonicalizes chat roots
  focusWorkerScope(workRecord, workScope) {
    const listRowsBody = body(workRecord, 'listRows')
    const filterCalls = calls(listRowsBody, 'filterNipcatWorkRows')
    const groupCalls = calls(listRowsBody, 'groupBotWorkRowsByHost')
    return (
      filterCalls.length === 1 &&
      groupCalls.length === 1 &&
      filterCalls[0].end < groupCalls[0].getStart() &&
      calls(workScope, 'createChatOrcaSessionIdResolver').length === 1
    )
  },

  // D21: Work-note dedupe commits only on plan.given and clears on uncertain
  focusWorkReceipt(workNoteGate, focusSession) {
    const gateBody = body(workNoteGate, 'createNipcatWorkNoteGate')
    const prepareProp = find(
      gateBody,
      (node) => ts.isPropertyAssignment(node) && id(node.name, 'prepare')
    )[0]
    const commitProp = find(
      gateBody,
      (node) => ts.isPropertyAssignment(node) && id(node.name, 'commit')
    )[0]
    if (!prepareProp || !commitProp) {
      return false
    }
    const prepareSetsConfirmed = hasMemberCall(prepareProp, 'confirmed', 'set')
    const commitSetsConfirmed = hasMemberCall(commitProp, 'confirmed', 'set')
    const decoratorBody = body(focusSession, 'decorateBotSessionHostDeps')
    return (
      !prepareSetsConfirmed &&
      commitSetsConfirmed &&
      hasMemberCall(decoratorBody, 'workGate', 'commit') &&
      hasMemberCall(decoratorBody, 'workGate', 'uncertain')
    )
  },

  // D22: Session host wires focus decorator and invalidates across lifecycle transitions
  focusSessionLifecycle(sessionHost, focusSession) {
    const hostBody = body(sessionHost, 'botStructuredSessionHostDeps')
    const decoratorBody = body(focusSession, 'decorateBotSessionHostDeps')
    const lifecycleProps = [
      'onContextCleared',
      'onProviderSwitched',
      'compacted',
      'unrun',
      'providerDisconnected'
    ]
    return (
      calls(hostBody, 'decorateBotSessionHostDeps').length === 1 &&
      calls(hostBody, 'decorateBotWorkForFocus').length === 1 &&
      lifecycleProps.every((name) => hasProp(decoratorBody, name)) &&
      calls(decoratorBody, 'runWithNipcatBotFocus').length >= 3
    )
  }
}
