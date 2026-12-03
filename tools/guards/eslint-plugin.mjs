import { resolve, relative, sep } from 'node:path'
import ts from 'typescript'
import {
  acpSdk, childProcess, classifyDirective, exemptionHint, holdoutDetailOutputMessage, productTransport,
  spawnMessage, sqlite, sqliteMessage, transportMessage, webBoundaryMessage,
} from './policy.mjs'

function propertyName(node) {
  if (!node) return undefined
  if (node.type === 'Identifier') return node.name
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked
  return undefined
}

function staticPropertyName(prop) {
  if (!prop || prop.type !== 'Property') return undefined
  if (prop.computed && prop.key.type === 'Identifier') return undefined
  return propertyName(prop.key)
}

function unwrapTypeExpr(node) {
  let current = node
  while (current && (
    current.type === 'TSAsExpression'
    || current.type === 'TSSatisfiesExpression'
    || current.type === 'TSTypeAssertion'
    || current.type === 'TSNonNullExpression'
    || current.type === 'ChainExpression'
  )) {
    current = current.expression
  }
  return current
}

function relativePath(context) {
  return relative(context.cwd, context.physicalFilename).split(sep).join('/')
}

const skippedAstKeys = new Set(['parent', 'loc', 'range', 'tokens', 'comments', 'typeAnnotation', 'typeParameters', 'typeArguments', 'returnType'])

function hasDescendant(root, predicate, skipNestedFunctions = false) {
  let found = false
  function walk(node) {
    if (!node || typeof node !== 'object' || found) return
    if (skipNestedFunctions && node !== root && /Function/.test(node.type)) return
    if (predicate(node)) {
      found = true
      return
    }
    for (const key of Object.keys(node)) {
      if (skippedAstKeys.has(key)) continue
      const value = node[key]
      if (Array.isArray(value)) {
        for (const item of value) {
          if (item && typeof item.type === 'string') walk(item)
        }
      } else if (value && typeof value.type === 'string') {
        walk(value)
      }
    }
  }
  walk(root)
  return found
}

function rule(message, visitors) {
  return {
    meta: { type: 'problem', schema: [], messages: { violation: message } },
    create(context) {
      return visitors(context, (node) => context.report({ node, messageId: 'violation' }))
    },
  }
}

function advisoryRule(message, visitors) {
  return rule(message + exemptionHint, visitors)
}

function redlineDirectives(context) {
  return {
    Program() {
      for (const comment of context.sourceCode.getAllComments()) {
        if (comment.type === 'Shebang') continue
        const directive = classifyDirective(comment.value)
        const message = directive.error ?? (directive.reasonRequired && !directive.allowed ? '例外指令必须包含明确理由。' : undefined)
        if (message) context.report({ loc: comment.loc, message })
      }
    },
  }
}

function moduleVisitors(inspect) {
  return {
    ImportDeclaration: (node) => inspect(node.source),
    ExportNamedDeclaration: (node) => inspect(node.source),
    ExportAllDeclaration: (node) => inspect(node.source),
    ImportExpression: (node) => inspect(node.source),
    TSExternalModuleReference: (node) => inspect(node.expression),
    CallExpression(node) {
      const name = node.callee.type === 'MemberExpression'
        ? propertyName(node.callee.property)
        : propertyName(node.callee)
      if (name === 'require' || name === 'getBuiltinModule') inspect(node.arguments[0])
    },
  }
}

function restrictedModules(pattern, message, extraMatch = () => false) {
  const modulePattern = new RegExp(pattern, 'u')
  return rule(message, (context, report) => moduleVisitors((node) => {
    const name = propertyName(node)
    if (name && (modulePattern.test(name) || extraMatch(name, context))) report(node)
  }))
}

function fromServer(name, context) {
  if (/^@hachimi\/server(?:\/|$)/u.test(name) || /^\/?apps\/server(?:\/|$)/u.test(name)) return true
  if (!name.startsWith('.')) return false
  const target = relative(context.cwd, resolve(context.physicalFilename, '..', name)).split(sep).join('/')
  return /^apps\/server(?:\/|$)/u.test(target)
}

const webGlobals = new Set(['alert', 'confirm', 'prompt'])
const documentGlobals = new Set(['document'])
const browserGlobals = new Set(['window', 'globalThis', 'self'])
const transports = new Set(['WebSocket', 'WebTransport', 'fetch', 'XMLHttpRequest', 'EventSource'])

function isGlobalObject(node, names) {
  if (node.type === 'MemberExpression') {
    return node.object.type === 'Identifier'
      && browserGlobals.has(node.object.name) && names.has(propertyName(node.property))
  }
  return node.type === 'Identifier' && names.has(node.name)
}

function browserPropertyVisitors(context, report, globalNames, properties) {
  return {
    'Program:exit'(node) {
      let scope = context.sourceCode.getScope(node)
      while (scope.upper) scope = scope.upper
      for (const reference of scope.through) {
        if (reference.isValueReference !== false && globalNames.has(reference.identifier.name)) {
          report(reference.identifier)
        }
      }
      for (const variable of scope.variables) {
        if (variable.defs.length === 0 && globalNames.has(variable.name)) {
          for (const reference of variable.references) {
            if (reference.isValueReference !== false) report(reference.identifier)
          }
        }
      }
    },
    MemberExpression(node) {
      if (properties(node.object, propertyName(node.property))) report(node)
    },
    VariableDeclarator(node) {
      if (node.id.type !== 'ObjectPattern' || !node.init) return
      for (const property of node.id.properties) {
        if (property.type === 'Property' && properties(node.init, propertyName(property.key))) report(property)
      }
    },
  }
}

function productEffects() {
  const matches = (node) => propertyName(node) === 'useEffect'
  return advisoryRule('产品组件禁用 useEffect。派生状态请直接计算，服务端同步与订阅请走 framework/sync；确需 DOM/原生副作用请在 framework/ 下封装并补单测。', (_context, report) => ({
    ImportSpecifier(node) {
      if (node.parent.source.value === 'react' && matches(node.imported)) report(node)
    },
    ExportSpecifier(node) {
      if (node.parent.source?.value === 'react' && matches(node.local)) report(node)
    },
    MemberExpression(node) {
      if (matches(node.property)) report(node)
    },
    'ObjectPattern > Property'(node) {
      if (matches(node.key)) report(node)
    },
  }))
}

const webPlatform = advisoryRule('Capacitor/Tauri 环境下禁用 cookie 与原生弹窗，持久化请用 framework/storage，确认交互请用 Dot 确认卡。', (context, report) =>
  browserPropertyVisitors(context, report, webGlobals, (object, name) => (
    (webGlobals.has(name) && isGlobalObject(object, browserGlobals))
    || (name === 'cookie' && isGlobalObject(object, documentGlobals))
  )))

const noProductTransport = rule(transportMessage, (context, report) => ({
  ...moduleVisitors((node) => {
    const name = propertyName(node)
    if (name && new RegExp(productTransport, 'u').test(name)) report(node)
  }),
  ...browserPropertyVisitors(context, report, transports, (object, name) => (
    transports.has(name) && isGlobalObject(object, browserGlobals)
  )),
}))

const noNativeTextareaKeyboard = advisoryRule('请使用 framework/components/DotComposerInput（已内置中文 IME isComposing 防误发与 16px 防 iOS 缩放）。', (_context, report) => ({
  JSXOpeningElement(node) {
    if (node.name.name !== 'textarea') return
    const keyboardProps = ['onKeyDown', 'onKeyUp', 'onKeyPress']
    if (node.attributes.some((attr) => keyboardProps.includes(attr.name?.name))) report(node)
  },
}))

const waitNames = new Set(['sleep', 'setTimeout', 'setInterval', 'waitForTimeout'])
const noFixedWait = advisoryRule('禁止用固定等待获取异步结果。请使用状态轮询断言或 fake-agy 闸门文件（Gate）。', (_context, report) => ({
  ImportSpecifier(node) {
    if (waitNames.has(propertyName(node.imported))) report(node)
  },
  ImportNamespaceSpecifier(node) {
    if (/^(?:node:)?timers\/promises$/u.test(node.parent.source.value)) report(node)
  },
  CallExpression(node) {
    const { callee } = node
    const member = callee.type === 'MemberExpression'
    const name = propertyName(member ? callee.property : callee)
    const object = member ? propertyName(callee.object) : undefined
    if (waitNames.has(name) || (name === 'wait' && (object === 'scheduler' || object === 'Atomics'))) report(node)
  },
}))

const volatileCallNames = new Set(['randomUUID', 'randomBytes'])
function isVolatileExpression(node) {
  if (node.type === 'CallExpression') {
    const callee = unwrapTypeExpr(node.callee)
    if (!callee) return false
    if (callee.type === 'Identifier') return volatileCallNames.has(callee.name)
    if (callee.type === 'MemberExpression') {
      const object = propertyName(callee.object)
      const prop = propertyName(callee.property)
      return (object === 'Date' && prop === 'now')
        || (object === 'Math' && prop === 'random')
        || (object === 'performance' && prop === 'now')
        || volatileCallNames.has(prop)
    }
    return false
  }
  if (node.type === 'NewExpression') {
    const callee = unwrapTypeExpr(node.callee)
    if (!callee) return false
    return (callee.type === 'Identifier' && callee.name === 'Date')
      || (callee.type === 'MemberExpression' && propertyName(callee.property) === 'Date')
  }
  return false
}

const mcpServerTypes = new Set(['http', 'stdio', 'sse'])
const dynamicMcpIdentifiers = new Set(['turnId', 'messageId', 'callId', 'sessionId', 'grantId', 'index', 'idx', 'count', 'existingCount'])
const dynamicMcpObjects = new Set(['task', 'turn', 'message', 'call', 'session', 'grant', 'lease', 'round'])
const dynamicMcpProperties = new Set(['id', 'fence', 'turnId', 'messageId', 'callId', 'sessionId', 'grantId'])
const allowedNewSessionFiles = new Set([
  'apps/server/src/acp/acp-client.ts',
  'apps/server/src/acp/worker-session-setup.ts',
  'apps/server/src/acp/router-acp-executor.ts',
])

function isDynamicMcpName(node) {
  if (isVolatileExpression(node)) return true
  if (node.type === 'Identifier' && dynamicMcpIdentifiers.has(node.name)) {
    const parent = node.parent
    return !(parent?.type === 'Property' && parent.key === node && !parent.shorthand && !parent.computed)
  }
  if (node.type === 'MemberExpression' && !node.computed) {
    const prop = propertyName(node.property)
    if (prop === 'length') return true
    const object = node.object.type === 'Identifier'
      ? node.object.name
      : node.object.type === 'MemberExpression'
        ? propertyName(node.object.property)
        : undefined
    return Boolean(object && prop && dynamicMcpObjects.has(object) && dynamicMcpProperties.has(prop))
  }
  return false
}

const noPromptCacheBreaker = advisoryRule(
  '禁止破坏 Prompt 缓存的静态反模式（如注入动态时间戳/逐轮 ID、设置 AGY_CLI_AUTO_COMPACT_OVERRIDE、或绕过会话缓存直接调用 newSession）。',
  (context, report) => ({
    Property(node) {
      if (node.parent?.type !== 'ObjectExpression') return
      const key = staticPropertyName(node)
      if (key === 'systemPromptAppend' && hasDescendant(node.value, isVolatileExpression)) {
        report(node)
        return
      }
      if (key === 'append') {
        const outer = node.parent.parent
        if (outer?.type === 'Property' && outer.value === node.parent && staticPropertyName(outer) === 'systemPrompt') {
          if (hasDescendant(node.value, isVolatileExpression)) report(node)
        }
      }
    },
    ObjectExpression(node) {
      let mcpType = false
      let nameProp
      for (const prop of node.properties) {
        if (prop.type !== 'Property') continue
        const key = staticPropertyName(prop)
        if (key === 'type' && mcpServerTypes.has(propertyName(unwrapTypeExpr(prop.value)))) mcpType = true
        if (key === 'name') nameProp = prop
      }
      if (mcpType && nameProp && hasDescendant(nameProp.value, isDynamicMcpName)) report(nameProp)
    },
    Literal(node) {
      if (node.value === 'AGY_CLI_AUTO_COMPACT_OVERRIDE') report(node)
    },
    TemplateLiteral(node) {
      if (node.quasis.some((quasi) => (quasi.value.cooked ?? quasi.value.raw).includes('AGY_CLI_AUTO_COMPACT_OVERRIDE'))) {
        report(node)
      }
    },
    Identifier(node) {
      if (node.name === 'AGY_CLI_AUTO_COMPACT_OVERRIDE') report(node)
    },
    CallExpression(node) {
      const callee = unwrapTypeExpr(node.callee)
      if (callee?.type === 'MemberExpression' && propertyName(callee.property) === 'newSession') {
        if (!allowedNewSessionFiles.has(relativePath(context))) report(node)
      }
    },
  }),
)

function hasGetAccessorProperty(type) {
  if (!type) return false
  if (type.isUnion()) return type.types.some((member) => hasGetAccessorProperty(member))
  return type.getProperties().some((prop) => (
    (prop.flags & ts.SymbolFlags.GetAccessor) !== 0
    || Boolean(prop.valueDeclaration && ts.isGetAccessorDeclaration(prop.valueDeclaration))
    || Boolean(prop.getDeclarations()?.some((decl) => ts.isGetAccessorDeclaration(decl)))
  ))
}

const noSpreadLiveGetters = advisoryRule(
  '禁止用对象展开 { ...obj } 浅拷贝含 getter 的动态对象（会拍平为静态快照值），请显式转发 getter 或封装代理。',
  (context, report) => {
    const parserServices = context.sourceCode.parserServices
    if (!parserServices?.program || !parserServices.esTreeNodeToTSNodeMap) return {}
    const checker = parserServices.program.getTypeChecker()
    return {
      'ObjectExpression > SpreadElement'(node) {
        const tsNode = parserServices.esTreeNodeToTSNodeMap.get(node)
        const target = tsNode?.expression ?? parserServices.esTreeNodeToTSNodeMap.get(node.argument)
        if (!target) return
        if (hasGetAccessorProperty(checker.getTypeAtLocation(target))) report(node)
      },
    }
  },
)

const unorderedReturningPattern = /\b(?:UPDATE|DELETE)\b[\s\S]*\bRETURNING\b/iu
const arrayTransformMethods = new Set(['filter', 'map', 'flatMap', 'slice', 'reverse', 'concat'])

function resolveConstInit(name, scope) {
  let current = scope
  while (current) {
    const variable = current.set.get(name)
    if (variable) {
      const def = variable.defs.find((entry) => entry.node?.type === 'VariableDeclarator' && entry.node.init)
      return def?.node.init
    }
    current = current.upper
  }
  return undefined
}

function extractSqlText(node, scope, seen = new Set()) {
  const expr = unwrapTypeExpr(node)
  if (!expr) return undefined
  if (expr.type === 'Literal' && typeof expr.value === 'string') return expr.value
  if (expr.type === 'TemplateLiteral') return expr.quasis.map((quasi) => quasi.value.cooked ?? quasi.value.raw).join(' ')
  if (expr.type === 'BinaryExpression' && expr.operator === '+') {
    const left = extractSqlText(expr.left, scope, seen)
    const right = extractSqlText(expr.right, scope, seen)
    if (left !== undefined && right !== undefined) return left + right
    return left ?? right
  }
  if (expr.type === 'Identifier' && scope && !seen.has(expr.name)) {
    const nextSeen = new Set(seen)
    nextSeen.add(expr.name)
    const init = resolveConstInit(expr.name, scope)
    return init ? extractSqlText(init, scope, nextSeen) : undefined
  }
  return undefined
}

function isPrepareReturningCall(node, scope, seen = new Set()) {
  const expr = unwrapTypeExpr(node)
  if (!expr) return false
  if (expr.type === 'CallExpression') {
    const callee = unwrapTypeExpr(expr.callee)
    if (callee?.type === 'MemberExpression' && propertyName(callee.property) === 'prepare') {
      const sql = extractSqlText(expr.arguments[0], scope)
      return typeof sql === 'string' && unorderedReturningPattern.test(sql)
    }
    return false
  }
  if (expr.type === 'Identifier' && scope && !seen.has(expr.name)) {
    const nextSeen = new Set(seen)
    nextSeen.add(expr.name)
    const init = resolveConstInit(expr.name, scope)
    return init ? isPrepareReturningCall(init, scope, nextSeen) : false
  }
  return false
}

function isUnorderedReturningAllCall(node, scope) {
  const expr = unwrapTypeExpr(node)
  if (expr?.type !== 'CallExpression') return false
  const callee = unwrapTypeExpr(expr.callee)
  return callee?.type === 'MemberExpression'
    && propertyName(callee.property) === 'all'
    && isPrepareReturningCall(callee.object, scope)
}

function isUnorderedReturningAllChain(node, scope) {
  const expr = unwrapTypeExpr(node)
  if (!expr) return false
  if (isUnorderedReturningAllCall(expr, scope)) return true
  if (expr.type === 'CallExpression') {
    const callee = unwrapTypeExpr(expr.callee)
    if (callee?.type === 'MemberExpression' && arrayTransformMethods.has(propertyName(callee.property))) {
      return isUnorderedReturningAllChain(callee.object, scope)
    }
  }
  return false
}

function checkPositionalAccess(startNode, report) {
  let current = startNode
  while (current?.parent) {
    const parent = current.parent
    if (
      parent.type === 'TSAsExpression'
      || parent.type === 'TSSatisfiesExpression'
      || parent.type === 'TSTypeAssertion'
      || parent.type === 'TSNonNullExpression'
      || parent.type === 'ChainExpression'
    ) {
      current = parent
      continue
    }
    if (parent.type === 'MemberExpression' && parent.object === current) {
      const prop = propertyName(parent.property)
      const call = parent.parent?.type === 'CallExpression' && parent.parent.callee === parent ? parent.parent : undefined
      if (call) {
        if (prop === 'sort') return
        if (prop === 'at') {
          report(call)
          return
        }
        if (arrayTransformMethods.has(prop)) {
          current = call
          continue
        }
        return
      }
      if (parent.computed) {
        report(parent)
        return
      }
      return
    }
    return
  }
}

function hasPrecedingInPlaceSort(variable, beforePos) {
  return variable.references.some((ref) => {
    if (ref.identifier.range[0] >= beforePos) return false
    const member = ref.identifier.parent
    if (member?.type !== 'MemberExpression' || member.object !== ref.identifier) return false
    if (propertyName(member.property) !== 'sort') return false
    const call = member.parent
    return call?.type === 'CallExpression' && call.callee === member && call.parent?.type === 'ExpressionStatement'
  })
}

const noUnorderedSqlReturning = advisoryRule(
  'UPDATE/DELETE ... RETURNING .all() 返回集合无保证顺序，禁止未经 .sort() 直接按位置索引（.at() 或 [0]）。',
  (context, report) => ({
    CallExpression(node) {
      const scope = context.sourceCode.getScope(node)
      if (isUnorderedReturningAllCall(node, scope)) checkPositionalAccess(node, report)
    },
    VariableDeclarator(node) {
      if (node.id.type !== 'Identifier' || !node.init) return
      const scope = context.sourceCode.getScope(node)
      if (!isUnorderedReturningAllChain(node.init, scope)) return
      for (const variable of context.sourceCode.getDeclaredVariables(node)) {
        for (const ref of variable.references) {
          if (ref.identifier === node.id || ref.isWrite()) continue
          if (hasPrecedingInPlaceSort(variable, ref.identifier.range[0])) continue
          checkPositionalAccess(ref.identifier, report)
        }
      }
    },
  }),
)

const cleanupNamePattern = /(?:^|_)(?:clean|remove|purge|unlink|rmdir|rm|delete)/iu
const standaloneCommitPattern = /^(?:finish|mark|record|confirm|complete|save|update|delete|settle)[A-Z]/u
const methodCommitPattern = /^(?:finish|mark|record|confirm|complete|save|update|delete|settle)/iu
const dbIdentifierPattern = /(?:^|_)db$/iu

function insideCatchOrFinally(block) {
  let current = block
  while (current && !/Function/.test(current.type)) {
    const parent = current.parent
    if (!parent) break
    if ((parent.type === 'CatchClause' && parent.body === current) || (parent.type === 'TryStatement' && parent.finalizer === current)) {
      return true
    }
    current = parent
  }
  return false
}

function isEmptyOrUndefinedBlock(block) {
  if (block.body.length === 0) return true
  if (block.body.length !== 1) return false
  const [stmt] = block.body
  if (stmt.type !== 'ReturnStatement') return false
  return !stmt.argument || (stmt.argument.type === 'Identifier' && stmt.argument.name === 'undefined')
}

function isSwallowingCatchHandler(node) {
  if (!node) return false
  if (node.type === 'ArrowFunctionExpression') {
    if (node.expression) {
      return (node.body.type === 'Identifier' && node.body.name === 'undefined')
        || (node.body.type === 'UnaryExpression' && node.body.operator === 'void')
    }
    return node.body.type === 'BlockStatement' && isEmptyOrUndefinedBlock(node.body)
  }
  if (node.type === 'FunctionExpression') {
    return node.body.type === 'BlockStatement' && isEmptyOrUndefinedBlock(node.body)
  }
  return false
}

function isSwallowedCleanupStatement(stmt) {
  if (stmt.type !== 'ExpressionStatement' || stmt.expression.type !== 'AwaitExpression') return false
  const catchCall = unwrapTypeExpr(stmt.expression.argument)
  if (!catchCall || catchCall.type !== 'CallExpression') return false
  const catchCallee = unwrapTypeExpr(catchCall.callee)
  if (!catchCallee || catchCallee.type !== 'MemberExpression' || propertyName(catchCallee.property) !== 'catch') return false
  if (!isSwallowingCatchHandler(catchCall.arguments[0])) return false
  const cleanupCall = unwrapTypeExpr(catchCallee.object)
  if (!cleanupCall || cleanupCall.type !== 'CallExpression') return false
  const cleanupCallee = unwrapTypeExpr(cleanupCall.callee)
  const name = cleanupCallee?.type === 'MemberExpression'
    ? propertyName(cleanupCallee.property)
    : propertyName(cleanupCallee)
  return Boolean(name && cleanupNamePattern.test(name))
}

function isDbReference(node) {
  const expr = unwrapTypeExpr(node)
  if (!expr) return false
  if (expr.type === 'Identifier') return dbIdentifierPattern.test(expr.name)
  if (expr.type === 'MemberExpression') return dbIdentifierPattern.test(propertyName(expr.property) ?? '')
  return false
}

function isStateCommitCall(node) {
  if (node.type !== 'CallExpression') return false
  const callee = unwrapTypeExpr(node.callee)
  if (!callee) return false
  if (callee.type === 'Identifier') return standaloneCommitPattern.test(callee.name)
  if (callee.type !== 'MemberExpression') return false
  const name = propertyName(callee.property)
  if (!name) return false
  if (name === 'prepare' && dbIdentifierPattern.test(propertyName(callee.object) ?? '')) return true
  return methodCommitPattern.test(name) && node.arguments.some(isDbReference)
}

const noSwallowedCleanupBeforeCommit = advisoryRule(
  '清理/删除失败不可在推进数据库状态前静默吞错（.catch(() => undefined)），请保留失败状态以供后续重试。',
  (_context, report) => ({
    BlockStatement(node) {
      if (insideCatchOrFinally(node)) return
      for (let index = 0; index < node.body.length; index += 1) {
        const stmt = node.body[index]
        if (!isSwallowedCleanupStatement(stmt)) continue
        const commitsAfter = node.body.slice(index + 1).some((sibling) => hasDescendant(sibling, isStateCommitCall, true))
        if (commitsAfter) report(stmt)
      }
    },
  }),
)

const fileWriters = new Set(['putJSON', 'writeFile', 'appendFile', 'writeFileSync', 'appendFileSync', 'createWriteStream'])
const holdoutFiles = new Set(['holdout-access.log', 'manifest.json', 'report.json', 'aggregate.local.json'])
const detailFile = /^(?:records(?:\.local)?\.json|telemetry\.local\.json|outputs(?:\.local)?\.jsonl|.*\.answers\.json|memory-judge\.local\.json|judge-.*)$/u
const detailKeys = new Set(['records', 'intervals', 'diagnostics', 'outputs', 'outputLines', 'rawOutput', 'judgments',
  'pareto', 'cases', 'samples', 'outcomes', 'rows', 'metrics'])
const nonHoldoutSplits = new Set(['dev', 'local', 'redline'])

function expressionName(expr) {
  if (expr?.type === 'Identifier') return expr.name
  if (expr?.type === 'MemberExpression' && (!expr.computed || expr.property.type === 'Literal')) return propertyName(expr.property)
}

function binding(context, id) {
  for (let scope = context.sourceCode.getScope(id); scope; scope = scope.upper) {
    const variable = scope.set.get(id.name)
    if (variable) return variable.defs[0]
  }
}

function constValue(context, id) {
  if (id?.type !== 'Identifier') return
  const def = binding(context, id)
  if (def?.parent?.kind === 'const' && def.node.id.type === 'Identifier') return def.node.init
}

// Preserve unknown path components so a known directory or prefix cannot authorize a dynamic basename.
function artifactPath(context, node, seen = new Set()) {
  const expr = unwrapTypeExpr(node)
  if (!expr || seen.has(expr)) return '\0'
  const next = (part) => artifactPath(context, part, new Set(seen).add(expr))
  if (expr.type === 'Literal' && typeof expr.value === 'string') return expr.value
  if (expr.type === 'Identifier') return next(constValue(context, expr))
  if (expr.type === 'TemplateLiteral') return expr.quasis.map((q, i) =>
    q.value.cooked + (i < expr.expressions.length ? next(expr.expressions[i]) : '')).join('')
  if (expr.type === 'BinaryExpression' && expr.operator === '+') return next(expr.left) + next(expr.right)
  if (expr.type === 'CallExpression' && ['join', 'resolve'].includes(expressionName(expr.callee))) return expr.arguments.map(next).join('/')
  return '\0'
}

// Prove which split can reach a branch. For disjunctions both alternatives must imply the restriction.
function provesSplit(test, holdout, truth = true) {
  if (test.type === 'UnaryExpression' && test.operator === '!') return provesSplit(test.argument, holdout, !truth)
  if (test.type === 'LogicalExpression' && ['&&', '||'].includes(test.operator)) {
    const left = provesSplit(test.left, holdout, truth)
    const right = provesSplit(test.right, holdout, truth)
    return (test.operator === '&&') === truth ? left || right : left && right
  }
  if (test.type === 'CallExpression' && expressionName(test.callee) === 'includes' &&
    test.callee.object?.type === 'ArrayExpression' && expressionName(test.arguments[0]) === 'split') {
    const values = test.callee.object.elements.map((item) => item?.value)
    return values.length > 0 && truth && values.every((value) => holdout ? value === 'holdout' : nonHoldoutSplits.has(value))
  }
  if (test.type !== 'BinaryExpression' || !['===', '!=='].includes(test.operator)) return false
  const literal = expressionName(test.left) === 'split' ? test.right : expressionName(test.right) === 'split' ? test.left : null
  const equal = (test.operator === '===') === truth
  return literal?.value === 'holdout' ? equal === holdout : !holdout && equal && nonHoldoutSplits.has(literal?.value)
}

function exits(node) {
  return node?.type === 'ReturnStatement' || node?.type === 'ThrowStatement' ||
    (node?.type === 'BlockStatement' && node.body.some(exits))
}

function schemaExcludesHoldout(context, schema) {
  const object = constValue(context, schema) ?? schema
  if (object?.type !== 'CallExpression' || !['object', 'strictObject'].includes(expressionName(object.callee)) ||
    object.callee.object?.name !== 'z') return false
  const properties = object.arguments[0]?.properties
  if (!properties || properties.some((prop) => !staticPropertyName(prop))) return false
  const validator = properties.findLast((prop) => staticPropertyName(prop) === 'split')?.value
  if (validator?.type !== 'CallExpression' || validator.callee.object?.name !== 'z') return false
  const [arg] = validator.arguments
  if (expressionName(validator.callee) === 'literal') return nonHoldoutSplits.has(arg?.value)
  return expressionName(validator.callee) === 'enum' && arg?.type === 'ArrayExpression' && arg.elements.length > 0 &&
    arg.elements.every((item) => nonHoldoutSplits.has(item?.value))
}

function validatesManifest(context, statement, preceding) {
  const parse = (node, method) => node?.type === 'CallExpression' && expressionName(node.callee) === method &&
    schemaExcludesHoldout(context, node.callee.object)
  if (statement.type === 'ExpressionStatement') return parse(statement.expression, 'parse')
  if (statement.type !== 'VariableDeclaration') return false
  return statement.declarations.some(({ init, id }) => {
    if (parse(init, 'parse')) return true
    if (statement.kind !== 'const' || !parse(init, 'safeParse')) return false
    function checksFailure(test) {
      if (test.type === 'LogicalExpression' && test.operator === '||') return checksFailure(test.left) || checksFailure(test.right)
      return test.type === 'UnaryExpression' && test.operator === '!' && expressionName(test.argument) === 'success' &&
        test.argument.object?.name === id.name
    }
    return preceding.some((stmt) => stmt.range[0] > statement.range[0] && stmt.type === 'IfStatement' &&
      checksFailure(stmt.test) && exits(stmt.consequent))
  })
}

function splitContext(context, node, checkValidation = false) {
  let holdout = false
  let nonHoldout = false
  let acceptsSplit = false
  function branch(test, truth) {
    holdout ||= provesSplit(test, true, truth)
    nonHoldout ||= provesSplit(test, false, truth)
  }
  for (let child = node, parent = child.parent; parent; child = parent, parent = parent.parent) {
    if (parent.params?.some((param) => param.name === 'split')) acceptsSplit = true
    if (parent.type === 'IfStatement' || parent.type === 'ConditionalExpression') {
      if (child !== parent.test) branch(parent.test, child === parent.consequent)
    } else if (parent.type === 'LogicalExpression' && child === parent.right && ['&&', '||'].includes(parent.operator)) {
      branch(parent.left, parent.operator === '&&')
    } else if (parent.type === 'BlockStatement' || parent.type === 'Program') {
      const preceding = parent.body.slice(0, parent.body.indexOf(child))
      for (const stmt of preceding) {
        if (stmt.type === 'IfStatement' && exits(stmt.consequent)) branch(stmt.test, false)
        if (checkValidation && !nonHoldout) nonHoldout = validatesManifest(context, stmt, preceding)
      }
    }
  }
  return { holdout, nonHoldout, acceptsSplit }
}

function forbiddenDetail(context, prop) {
  const key = prop.computed ? artifactPath(context, prop.key) : staticPropertyName(prop)
  if (!detailKeys.has(key)) return false
  const value = unwrapTypeExpr(prop.value)
  return key !== 'metrics' || value.type !== 'ObjectExpression' || value.properties.length !== 1 ||
    staticPropertyName(value.properties[0]) !== 'overallDelta'
}

// A safe filename or a redacted spread must not mask a raw value elsewhere in the payload.
function rawDetail(context, node, seen = new Set()) {
  const expr = unwrapTypeExpr(node)
  if (!expr || seen.has(expr)) return false
  const next = (part) => rawDetail(context, part, new Set(seen).add(expr))
  if (expr.type === 'Identifier') {
    return detailKeys.has(expr.name) || ['scores', 'score'].includes(expr.name) || next(constValue(context, expr))
  }
  if (expr.type === 'MemberExpression') return detailKeys.has(expressionName(expr))
  if (expr.type === 'ObjectExpression') return expr.properties.some((prop) =>
    prop.type === 'SpreadElement' ? next(prop.argument) : forbiddenDetail(context, prop) || next(prop.value))
  if (expr.type === 'ArrayExpression') return expr.elements.some(next)
  if (expr.type === 'CallExpression' && ['assign', 'stringify'].includes(expressionName(expr.callee))) return expr.arguments.some(next)
  return false
}

// Follow the value reaching the write, including const aliases and returns from local builders.
function redactedSummary(context, node, selected = false, seen = new Set()) {
  const expr = unwrapTypeExpr(node)
  if (!expr || seen.has(expr)) return false
  if (selected && rawDetail(context, expr)) return false
  const visited = new Set(seen).add(expr)
  const next = (part, inHoldout = selected) => redactedSummary(context, part, inHoldout, visited)
  if (expr.type === 'Identifier') return next(constValue(context, expr))
  if (expr.type === 'ConditionalExpression') {
    for (const [truth, arm] of [[true, expr.consequent], [false, expr.alternate]]) {
      if (provesSplit(expr.test, true, truth) && provesSplit(expr.test, false, !truth)) return next(arm, true)
    }
  }
  if (expr.type === 'CallExpression') {
    if (expressionName(expr.callee) === 'stringify') return next(expr.arguments[0])
    const def = expr.callee.type === 'Identifier' && binding(context, expr.callee)
    if (def?.node?.imported?.name === 'report' && relative(context.cwd,
      resolve(context.filename, '..', def.parent.source.value)) === 'tools/evals/src/core/reporter.ts') {
      return !rawDetail(context, expr.arguments[0]) && !rawDetail(context, expr.arguments[3])
    }
    const fn = def?.node?.type === 'FunctionDeclaration' ? def.node : constValue(context, expr.callee) ?? expr.callee
    if (/Function/u.test(fn.type)) return redactedReturns(context, fn, selected, visited)
    // A holdout arm may project the scores, e.g. mapVerdicts(scores).
    return selected
  }
  if (expr.type === 'ObjectExpression') {
    let projected = selected
    for (const prop of expr.properties) {
      if (prop.type === 'SpreadElement') {
        const value = prop.argument
        if (value.type === 'LogicalExpression' && value.operator === '&&' && provesSplit(value.left, false)) continue
        if (!next(value)) return false
        projected = true
      } else if (staticPropertyName(prop) === 'suites') {
        if (!next(prop.value)) return false
        projected = true
      } else if (['manifest', 'telemetry'].includes(staticPropertyName(prop))) {
        if (rawDetail(context, prop.value)) return false
      } else if (!selected || forbiddenDetail(context, prop) || !next(prop.value)) return false
    }
    return projected
  }
  return selected && (expr.type === 'Literal' ||
    (expr.type === 'MemberExpression' && ['verdicts', 'overall'].includes(expressionName(expr))))
}

function redactedReturns(context, fn, selected = false, seen = new Set()) {
  if (!fn.body) return false
  if (fn.body.type !== 'BlockStatement') return redactedSummary(context, fn.body, selected, seen)
  let hasResult = false
  const leaks = hasDescendant(fn.body, (stmt) => {
    if (stmt.type !== 'ReturnStatement') return false
    const { holdout, nonHoldout } = splitContext(context, stmt)
    if (nonHoldout && !holdout) return false
    hasResult = true
    return !redactedSummary(context, stmt.argument, selected || holdout, seen)
  }, true)
  return hasResult && !leaks
}

const noHoldoutDetailOutput = rule(holdoutDetailOutputMessage, (context, report) => ({
  CallExpression(node) {
    if (!fileWriters.has(expressionName(node.callee))) return
    const filename = artifactPath(context, node.arguments[0]).split('/').at(-1)
    const detail = detailFile.test(filename)
    const summary = ['aggregate.local.json', 'report.json'].includes(filename)
    const { holdout, nonHoldout, acceptsSplit } = splitContext(context, node, true)
    if ((holdout || (acceptsSplit && !nonHoldout)) && !holdoutFiles.has(filename)) return report(node)
    if (detail && !nonHoldout) return report(node)
    if (holdoutFiles.has(filename) && !summary && (holdout || !nonHoldout) && rawDetail(context, node.arguments[1])) return report(node)
    if (summary && (holdout || !nonHoldout) &&
      !redactedSummary(context, node.arguments[1], holdout)) report(node)
  },
  Property(node) {
    if (forbiddenDetail(context, node) && splitContext(context, node).holdout) report(node)
  },
  ExportNamedDeclaration(node) {
    if (relativePath(context) !== 'tools/evals/src/core/reporter.ts') return
    const decl = node.declaration
    const check = (fn) => {
      if (!fn || !/Function/u.test(fn.type) || !redactedReturns(context, fn)) report(node)
    }
    if (decl?.id?.name === 'report') check(decl)
    for (const variable of decl?.declarations ?? []) {
      if (variable.id.name === 'report') check(variable.init)
    }
    for (const spec of node.specifiers) {
      if (spec.exported.name === 'report') check(constValue(context, spec.local) ?? binding(context, spec.local)?.node)
    }
  },
}))

export default {
  rules: {
    'no-redline-directives': {
      meta: { type: 'problem', schema: [] },
      create: (context) => redlineDirectives(context),
    },
    'no-holdout-detail-output': noHoldoutDetailOutput,
    'no-product-effect': productEffects(),
    'no-web-platform': webPlatform,
    'no-product-transport': noProductTransport,
    'no-native-textarea-keyboard': noNativeTextareaKeyboard,
    'no-fixed-wait': noFixedWait,
    'no-prompt-cache-breaker': noPromptCacheBreaker,
    'no-spread-live-getters': noSpreadLiveGetters,
    'no-unordered-sql-returning': noUnorderedSqlReturning,
    'no-swallowed-cleanup-before-commit': noSwallowedCleanupBeforeCommit,
    'no-spawn': restrictedModules(childProcess, spawnMessage),
    'no-sqlite': restrictedModules(sqlite, sqliteMessage),
    'no-web-server': restrictedModules(acpSdk, webBoundaryMessage, fromServer),
  },
}
