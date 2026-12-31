import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import ts from 'typescript-api'
import { git, upstreamBaseline } from './nipcat-sync-replay.mjs'
import { botFocusChecks } from './nipcat-upstream-preflight-bot-focus.mjs'
import manifest from './nipcat-upstream-preflight-manifest.json' with { type: 'json' }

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

function one(nodes, name) {
  if (nodes.length !== 1) {
    throw new Error(`Expected one ${name}, found ${nodes.length}`)
  }
  return nodes[0]
}

function all(nodes, predicate) {
  return nodes.length > 0 && nodes.every(predicate)
}

function body(root, name) {
  return one(
    find(
      root,
      (node) =>
        (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
        node.body &&
        node.name?.text === name
    ),
    name
  ).body
}

function init(root, name) {
  return one(
    find(
      root,
      (node) =>
        (ts.isVariableDeclaration(node) || ts.isPropertyAssignment(node)) && node.name.text === name
    ),
    name
  ).initializer
}

function returned(block) {
  return ts.skipParentheses(
    one(block.statements.filter(ts.isReturnStatement), 'direct return').expression
  )
}

function id(node, name) {
  return ts.isIdentifier(node) && node.text === name
}

function member(node, object, name) {
  return (
    ts.isPropertyAccessExpression(node) && id(node.expression, object) && node.name.text === name
  )
}

function isCall(node, name) {
  return ts.isCallExpression(node) && id(node.expression, name)
}

function calls(root, name) {
  return find(root, (node) => isCall(node, name))
}

function binary(node, operator) {
  return ts.isBinaryExpression(node) && node.operatorToken.kind === operator
}

function not(node) {
  return ts.isPrefixUnaryExpression(node) && node.operator === kind.ExclamationToken
}

function mapDeclarations(root, name) {
  return find(
    root,
    (node) =>
      node.name?.text === name &&
      node.initializer &&
      ts.isNewExpression(node.initializer) &&
      id(node.initializer.expression, 'Map')
  )
}

function safePlace(expression) {
  const node = ts.skipParentheses(expression)
  if (ts.isConditionalExpression(node)) {
    return safePlace(node.whenTrue) && safePlace(node.whenFalse)
  }
  return (
    ts.isObjectLiteralExpression(node) &&
    node.properties.every((property) =>
      ts.isSpreadAssignment(property)
        ? safePlace(property.expression)
        : !ts.isComputedPropertyName(property.name) && property.name.text !== 'chatSessionId'
    )
  )
}

function guardedSeen(call) {
  function strict(expression) {
    const test = ts.skipParentheses(expression)
    if (binary(test, kind.AmpersandAmpersandToken)) {
      return strict(test.left) || strict(test.right)
    }
    return (
      binary(test, kind.EqualsEqualsEqualsToken) &&
      id(test.left, 'opened') &&
      test.right.kind === kind.TrueKeyword
    )
  }
  for (let node = call; !ts.isFunctionLike(node.parent); node = node.parent) {
    const parent = node.parent
    if (ts.isIfStatement(parent) && parent.thenStatement === node && strict(parent.expression)) {
      return true
    }
    if (
      ts.isConditionalExpression(parent) &&
      parent.whenTrue === node &&
      strict(parent.condition)
    ) {
      return true
    }
  }
  return false
}

const checks = {
  queuedCarry(file) {
    return all(calls(file, 'carryQueuedMessages'), (call) => call.arguments.length >= 4)
  },

  completionPlace(file) {
    const block = body(file, 'launchPlaceOf')
    const place = returned(block)
    return (
      ts.isObjectLiteralExpression(place) &&
      all(find(block, ts.isReturnStatement), (node) => safePlace(node.expression))
    )
  },

  turnContext(file) {
    const context = body(file, 'createBotTurnContext')
    const given = one(mapDeclarations(file, 'given'), 'given Map')
    const uncertain = init(context, 'uncertain')
    return (
      file.statements.some(
        (node) =>
          ts.isImportDeclaration(node) &&
          node.moduleSpecifier.text === '../nipcat-given-persistence' &&
          !node.importClause?.isTypeOnly &&
          node.importClause?.namedBindings?.elements?.some(
            (spec) =>
              !spec.isTypeOnly && !spec.propertyName && id(spec.name, 'createGivenPersistence')
          )
      ) &&
      ts.findAncestor(given, ts.isBlock) === context &&
      id(one(calls(context, 'createGivenPersistence'), 'persistence call').arguments[0], 'given') &&
      ['recordListInvalidation', 'isCurrent'].every(
        (name) => ts.isArrowFunction(init(context, name)) && calls(uncertain, name).length > 0
      ) &&
      ts.isArrowFunction(uncertain)
    )
  },

  replyIsolation(file) {
    const wrapper = returned(body(file, 'isolatedReplyContext'))
    const wiring = body(file, 'botStructuredSessionWiring')
    const session = init(wiring, 'sessionContext')
    const context = init(returned(wiring), 'turnContext')
    if (!isCall(session, 'isolatedReplyContext') || !ts.isArrowFunction(session.arguments[1])) {
      return false
    }
    const test = ts.skipParentheses(session.arguments[1].body)
    return (
      mapDeclarations(file, 'sessionProviders').length === 0 &&
      id(session.arguments[0], 'turnContext') &&
      binary(test, kind.EqualsEqualsEqualsToken) &&
      isCall(test.left, 'readOnlySession') &&
      id(test.left.arguments[0], session.arguments[1].parameters[0].name.text) &&
      test.right.text === 'reply-only' &&
      context.properties.some(
        (prop) => ts.isSpreadAssignment(prop) && id(prop.expression, 'sessionContext')
      ) &&
      find(
        init(context, 'turnEnded'),
        (node) =>
          ts.isCallExpression(node) && member(node.expression, 'sessionContext', 'turnEnded')
      ).length > 0 &&
      ['plan', 'launchUpdate'].every((name) => {
        const result = ts.skipParentheses(init(wrapper, name).body)
        return (
          ts.isConditionalExpression(result) &&
          isCall(result.condition, 'replyOnly') &&
          result.whenTrue.kind === kind.NullKeyword
        )
      }) &&
      find(
        init(wrapper, 'turnEnded'),
        (node) =>
          ts.isIfStatement(node) &&
          not(node.expression) &&
          isCall(node.expression.operand, 'replyOnly') &&
          find(
            node.thenStatement,
            (child) =>
              ts.isCallExpression(child) && member(child.expression, 'context', 'turnEnded')
          ).length === 1
      ).length === 1
    )
  },

  ownerMemory(chats, forgotten, owner, reads) {
    const write = init(body(owner, 'writeOwnerComment'), 'data')
    const source = one(
      find(
        write,
        (node) =>
          ts.isConditionalExpression(node) &&
          ts.isObjectLiteralExpression(node.whenTrue) &&
          node.whenTrue.properties.some((prop) => prop.name?.text === 'ownerSourced')
      ),
      'ownerSourced guard'
    )
    const gate = source.condition
    const query = one(
      find(
        body(reads, 'ownerAnswersSince'),
        (node) => ts.isCallExpression(node) && node.expression.name?.text === 'prepare'
      ),
      'owner answer query'
    ).arguments[0]
    const tidy = body(forgotten, 'tidyUpForgotten')
    const hide = returned(body(tidy, 'hideLine'))
    const blocked = returned(body(tidy, 'blocked'))
    const matches = returned(body(tidy, 'matches'))
    const lines = body(chats, 'timedOwnerChatLines')
    return (
      binary(gate, kind.AmpersandAmpersandToken) &&
      binary(gate.left, kind.AmpersandAmpersandToken) &&
      id(gate.left.left, 'answers') &&
      not(gate.left.right) &&
      id(gate.left.right.operand, 'via') &&
      not(gate.right) &&
      member(gate.right.operand, 'actor', 'person') &&
      init(source.whenTrue, 'ownerSourced').kind === kind.TrueKeyword &&
      ts.isStringLiteralLike(query) &&
      query.text
        .replace(/\s+/gu, '')
        .includes(
          "ANDjson_type(reply.data,'$.ownerSourced')='true'ANDjson_type(reply.data,'$.via')ISNULL"
        ) &&
      calls(lines, 'isUntaggedUserMessage').length === 1 &&
      find(
        lines,
        (node) =>
          not(node) &&
          ts.isCallExpression(node.operand) &&
          member(node.operand.expression, 'FAKE_CARD', 'test')
      ).length === 1 &&
      isCall(init(tidy, 'forgotten'), 'forgottenFacts') &&
      ts.isCallExpression(matches) &&
      member(matches.expression, 'forgotten', 'filter') &&
      calls(matches, 'containsFact').length === 1 &&
      ts.isConditionalExpression(hide) &&
      hide.whenTrue.text === '…' &&
      calls(hide.condition, 'matches').length === 1 &&
      binary(blocked, kind.AmpersandAmpersandToken) &&
      ts.isCallExpression(blocked.right) &&
      blocked.right.expression.name?.text === 'some' &&
      isCall(blocked.right.expression.expression, 'matches') &&
      blocked.right.arguments.some((predicate) => {
        const test = ts.skipParentheses(predicate.body)
        return (
          binary(test, kind.BarBarToken) &&
          member(test.left, 'old', 'secret') &&
          not(test.right) &&
          ts.isCallExpression(test.right.operand) &&
          member(test.right.operand.expression, 'restated', 'has')
        )
      })
    )
  },

  chatAdmission(file) {
    const destination = body(file, 'openBotChatDestination')
    return (
      calls(body(file, 'openBotChatTab'), 'openBotChatDestination').length > 0 &&
      calls(destination, 'routeBotOpen').length > 0 &&
      calls(destination, 'recordWorkerVisit').length > 0 &&
      !!body(file, 'recordWorkerVisit') &&
      ['openReviewedBotChat', 'openBotSession'].every((name) =>
        all(calls(body(file, name), 'markSeen'), guardedSeen)
      )
    )
  },

  markdown(file) {
    const result = returned(body(file, 'withFileDestinations'))
    return (
      isCall(result, 'appendNipcatReviewLinks') &&
      ts.isObjectLiteralExpression(result.arguments[0]) &&
      calls(file, 'withFileDestinations').length > 0 &&
      calls(file, 'isBoldOnlyParagraph').length > 0
    )
  },

  settingsHost(file) {
    const places = calls(file, 'setBotSettingsPlace')
      .map((call) => call.arguments[1])
      .filter((place) => place.kind !== kind.NullKeyword)
    return all(
      places,
      (place) =>
        ts.isObjectLiteralExpression(place) &&
        place.properties.some(
          (prop) =>
            (prop.name?.text === 'hostId' &&
              (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop))) ||
            (prop.name?.text === 'botKey' &&
              ts.isPropertyAssignment(prop) &&
              ts.isCallExpression(prop.initializer) &&
              prop.initializer.expression.text === 'botSettingsKey')
        )
    )
  },

  localWake(file) {
    const result = returned(body(file, 'botHasWakeConnection'))
    return (
      find(result, (node) => {
        if (
          !ts.isCallExpression(node) ||
          node.expression.name?.text !== 'some' ||
          !ts.isArrowFunction(node.arguments[0])
        ) {
          return false
        }
        const values = node.expression.expression
        const predicate = node.arguments[0]
        const test = ts.skipParentheses(predicate.body)
        return (
          ts.isCallExpression(values) &&
          member(values.expression, 'Object', 'values') &&
          binary(values.arguments[0], kind.QuestionQuestionToken) &&
          member(values.arguments[0].left, 'bot', 'localChannels') &&
          binary(test, kind.ExclamationEqualsEqualsToken) &&
          member(test.left, predicate.parameters[0].name.text, 'enabled') &&
          test.right.kind === kind.FalseKeyword
        )
      }).length === 1
    )
  },

  connectorOrder(file) {
    const act = body(file, 'actAsBot')
    const branch = one(
      act.statements.filter(
        (node) => ts.isIfStatement(node) && id(node.expression, 'localChannel')
      ),
      'local channel branch'
    )
    return (
      calls(branch.thenStatement, 'actOnLocalChannel').length > 0 &&
      all(calls(act, 'enforceScopedSource'), (call) => branch.end < call.getStart())
    )
  },

  siblingScope(file) {
    const recent = init(returned(body(file, 'createBotTurnNotes')), 'recentChats')
    const skip = init(recent, 'skipSiblingChats')
    const batch = one(
      find(
        recent,
        (node) => ts.isCallExpression(node) && member(node.expression, 'Promise', 'all')
      ),
      'recent chats batch'
    )
    const [chats, work] = batch.arguments[0].elements
    return (
      binary(skip, kind.EqualsEqualsEqualsToken) &&
      member(skip.left.expression, 'sources', 'isTopicLane') &&
      skip.right.kind === kind.TrueKeyword &&
      ts.isConditionalExpression(chats) &&
      binary(chats.condition, kind.AmpersandAmpersandToken) &&
      not(chats.condition.right) &&
      id(chats.condition.right.operand, 'skipSiblingChats') &&
      find(
        chats.whenTrue,
        (node) => ts.isCallExpression(node) && member(node.expression, 'sources', 'recentChats')
      ).length > 0 &&
      isCall(work, 'activeWorkSlot')
    )
  },

  snapshotAgent(file) {
    const agent = init(body(file, 'conversationSnapshot'), 'agent')
    return (
      isCall(agent, 'liveLinkAgent') &&
      agent.arguments.length === 2 &&
      member(agent.arguments[0], 'deps', 'agentOf') &&
      id(agent.arguments[1], 'link')
    )
  },

  ...botFocusChecks
}

export function checkAnchors(read) {
  const failures = []
  for (const [id, { check, paths, expect }] of Object.entries(manifest.anchors)) {
    try {
      const files = paths.map((path) => {
        const file = ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true)
        if (file.parseDiagnostics.length) {
          throw new Error(`${path}: ${file.parseDiagnostics[0].messageText}`)
        }
        return file
      })
      if (!checks[check](...files)) {
        failures.push({ id, paths, message: expect })
      }
    } catch (error) {
      failures.push({ id, paths, message: `${expect} ${error.message}` })
    }
  }
  return failures
}

function tables(base) {
  const { paths, count } = manifest.protectedTables
  const sha =
    base === undefined
      ? upstreamBaseline().sha
      : git('rev-parse', '--verify', '--end-of-options', `${base}^{commit}`)
  const files = git('ls-tree', '-r', '-z', '--name-only', sha, '--', ...paths)
    .split('\0')
    .filter(Boolean)
  if (files.length !== count) {
    throw new Error(`Expected ${count} upstream tables, found ${files.length}`)
  }
  const changed = (...args) =>
    git('diff', '--no-ext-diff', '--name-only', '-z', ...args, '--', ...paths)
  const changes =
    changed(sha, 'HEAD') ||
    changed('--cached', sha) ||
    changed(sha) ||
    git('ls-files', '--others', '-z', '--', ...paths)
  if (changes) {
    throw new Error(`Protected tables changed: ${changes.split('\0').filter(Boolean).join(', ')}`)
  }
  return sha
}

function preflight(base) {
  const failures = []
  let baseline
  try {
    baseline = tables(base)
  } catch (error) {
    failures.push({
      id: 'A',
      message: `${error.message} Check the upstream baseline or specify --base <ref>.`
    })
  }
  try {
    const entries = readdirSync('.github/workflows', { withFileTypes: true })
    if (
      entries.length !== manifest.workflows.length ||
      entries.some((entry) => !entry.isFile() || !manifest.workflows.includes(entry.name))
    ) {
      throw new Error(
        `Expected only ${manifest.workflows.join(', ')}; found ${entries.map((entry) => entry.name).join(', ')}`
      )
    }
  } catch (error) {
    failures.push({ id: 'B', message: error.message })
  }
  try {
    const retired = Object.entries(manifest.retired).flatMap(([directory, names]) =>
      names.map((name) => `${directory}/${name}`)
    )
    const restored = retired.filter((path) => lstatSync(path, { throwIfNoEntry: false }))
    if (restored.length) {
      failures.push({ id: 'C', message: `Retired paths restored: ${restored.join(', ')}` })
    }
  } catch (error) {
    failures.push({ id: 'C', message: error.message })
  }
  failures.push(...checkAnchors((path) => readFileSync(path, 'utf8')))
  const total = 3 + Object.keys(manifest.anchors).length
  return { baseline, passed: total - failures.length, total, failures }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({ options: { base: { type: 'string' }, json: { type: 'boolean' } } })
  const report = preflight(values.base?.trim() || process.env.NIPCAT_UPSTREAM_BASE?.trim())
  if (values.json) {
    console.log(JSON.stringify(report))
  } else {
    console.log(
      `Upstream preflight: ${report.passed}/${report.total} passed (base ${report.baseline ?? 'unavailable'})`
    )
    for (const { id, message, paths } of report.failures) {
      console.error(`${id}: ${message}`, ...(paths ?? []))
    }
  }
  process.exitCode = report.failures.length ? 1 : 0
}
