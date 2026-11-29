import { resolve, relative, sep } from 'node:path'
import {
  acpSdk, childProcess, classifyDirective, exemptionHint, productTransport,
  spawnMessage, sqlite, sqliteMessage, transportMessage, webBoundaryMessage,
} from './policy.mjs'

function propertyName(node) {
  if (!node) return undefined
  if (node.type === 'Identifier') return node.name
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked
  return undefined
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

export default {
  rules: {
    'no-redline-directives': {
      meta: { type: 'problem', schema: [] },
      create: (context) => redlineDirectives(context),
    },
    'no-product-effect': productEffects(),
    'no-web-platform': webPlatform,
    'no-product-transport': noProductTransport,
    'no-native-textarea-keyboard': noNativeTextareaKeyboard,
    'no-fixed-wait': noFixedWait,
    'no-spawn': restrictedModules(childProcess, spawnMessage),
    'no-sqlite': restrictedModules(sqlite, sqliteMessage),
    'no-web-server': restrictedModules(acpSdk, webBoundaryMessage, fromServer),
  },
}
