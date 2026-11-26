import { readdir, readFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import tseslint from 'typescript-eslint'
import { classifyDirective, noCommentMessage } from './policy.mjs'

const code = /\.(?:[cm]?[jt]s|[jt]sx)$/u
const markup = /\.(?:css|html|svg|storyboard)$/u
const native = /\.(?:swift|rs|sh)$/u
const generatedNative = /^(?:apps\/web\/ios\/(?:App\/App\/public(?:\/|$)|App\/CapApp-SPM\/Package\.swift$|capacitor-cordova-ios-plugins(?:\/|$))|apps\/desktop\/src-tauri\/target(?:\/|$))/u
const excludedDirs = new Set([
  '.git', '.agents', '.codex', '.aws', 'node_modules', 'dist', 'coverage', 'playwright-report',
  'test-results', 'generated', '__generated__',
])
const nonProduction = /(?:^|\/)(?:tests?|__tests__|fixtures?|__fixtures__)(?:\/|$)|\.(?:test|spec)\.[^.]+$/u

function countLines(source) {
  if (!source) return 0
  const lines = source.split(/\r\n|\n|\r/u)
  return lines.length - Number(lines.at(-1) === '')
}

function hasMarkupComment(source, filename) {
  if (!filename.endsWith('.css')) return source.includes('<!--')
  const tokens = /\/\*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/gu
  return [...source.matchAll(tokens)].some(([token]) => token === '/*')
}

function hasNativeComment(source, filename) {
  if (filename.endsWith('.sh')) {
    const script = source.replace(/^#![^\r\n]*/u, '')
    const tokens = /(?:^|[ \t])#|"(?:\\[\s\S]|[^"\\])*"|'[^']*'/gmu
    return [...script.matchAll(tokens)].some(([token]) => token.endsWith('#'))
  }
  const tokens = /\/\/|\/\*|"(?:\\[\s\S]|[^"\\])*"|'(?:\\.|[^'\r\n])'/gu
  return [...source.matchAll(tokens)].some(([token]) => token === '//' || token === '/*')
}

export function inspectSource(source, filename) {
  const violations = []
  if (!nonProduction.test(filename) && countLines(source) > 400) {
    violations.push(filename + ' 有 ' + countLines(source) + ' 行，自研生产源码上限为 400 行。')
  }

  if ((markup.test(filename) && hasMarkupComment(source, filename)) || (native.test(filename) && hasNativeComment(source, filename))) {
    violations.push(filename + ' ' + noCommentMessage)
  }

  if (code.test(filename) && /eslint|@ts-(?:ignore|nocheck)/u.test(source)) {
    const { ast } = tseslint.parser.parseForESLint(source, { filePath: filename, comment: true, loc: true })
    for (const comment of ast.comments) {
      const { error } = classifyDirective(comment.value)
      if (error) violations.push(filename + ':' + comment.loc.start.line + ' ' + error)
    }
  }
  return violations
}

async function* sourcePaths(root, directory = root) {
  const entries = await readdir(directory, { withFileTypes: true })
  for (const entry of entries) {
    const file = join(directory, entry.name)
    const filename = relative(root, file)
    if (filename === 'references' || generatedNative.test(filename) || /(?:^|\/)framework\/vendor(?:\/|$)/u.test(filename)) continue
    if (entry.isDirectory() && !excludedDirs.has(entry.name)) {
      yield* sourcePaths(root, file)
    }
    if (entry.isFile() && !/\.generated\./u.test(filename) && (code.test(filename) || markup.test(filename) || native.test(filename))) {
      yield { file, filename }
    }
  }
}

export async function checkRepoGuards(root) {
  const violations = []
  let files = 0
  for await (const { file, filename } of sourcePaths(root)) {
    files += 1
    violations.push(...inspectSource(await readFile(file, 'utf8'), filename))
  }
  return { violations, files }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { violations, files } = await checkRepoGuards(fileURLToPath(new URL('../..', import.meta.url)))
  if (violations.length) {
    console.error(violations.join('\n'))
    process.exitCode = 1
  } else {
    console.log('Repo guards: 0 errors, 0 warnings (' + files + ' source files)')
  }
}
