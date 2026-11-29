import { realpathSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { projectPathAliases } from './project-directories.ts'

const quote = JSON.stringify
const literal = (path: string) => '(literal ' + quote(path) + ')'
const subpath = (path: string) => '(subpath ' + quote(path) + ')'
export function seatbeltAncestors(paths: readonly string[]) {
  const result = new Set<string>()
  for (const path of paths) {
    for (let current = dirname(path); !result.has(current); current = dirname(current)) result.add(current)
  }
  return [...result]
}

const matches = (pattern: string) => '(regex #"' + pattern + '")'

export function projectSeatbeltProfile(options: {
  home: string; executable: string; roots: readonly string[]; runtime: readonly string[]
  keychains?: string; protectedPaths: readonly string[]; reports: string; report: string; deniedPorts: readonly number[]
}) {
  const { home, executable, roots, runtime, keychains, protectedPaths, reports, report, deniedPorts } = options
  const osPaths = ['/System/Library', '/usr/lib', '/usr/libexec', '/usr/bin', '/bin', '/sbin', '/usr/share', '/Library/Developer/CommandLineTools',
    '/private/etc/ssl', '/private/etc/hosts', '/private/etc/passwd', '/private/etc/group', '/private/etc/localtime',
    '/private/var/db/timezone', '/private/var/select', '/var/select', '/dev/null', '/dev/random', '/dev/urandom', '/dev/zero']
  const readable = [...new Set([...osPaths, ...roots, ...runtime, home, report])].map(subpath).join(' ')
  const writable = [...roots, home, report].map(subpath).join(' ')
  const protectedFiles = protectedPaths.map(subpath).join(' ')
  const otherReports = projectPathAliases(reports).map((path, i) =>
    '(require-all ' + subpath(path) + ' (require-not ' + literal(path) + ') (require-not ' + subpath(projectPathAliases(report)[i]!) + '))').join(' ')
  const hidden = [
    matches('/vault\\.enc'), matches('/\\.agents/hooks\\.json$'), matches('/\\.gemini/antigravity-cli/.*token'),
    matches('/hachimi-worker-[^/]+/worker\\.sock$'), matches('/hachimi-project-policy-[^/]+(/|$)'),
  ]
  const token = literal(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'))
  return [
    '(version 1)', '(deny default)', '(import "dyld-support.sb")',
    '(allow signal (target self))', '(allow sysctl-read)',
    '(allow process-fork)', '(allow process-exec ' + readable + ' ' + literal(executable) + ')',
    '(allow file-read* ' + readable + ' ' + literal(executable) + ')',
    '(allow file-read-metadata ' + seatbeltAncestors([...osPaths, ...roots, ...runtime, home, report, executable]).map(literal).join(' ') + ')',
    '(allow file-write* ' + writable + ' ' + literal('/dev/null') + ')',
    '(deny file-read* file-write* ' + otherReports + ' ' + protectedFiles + ' ' + [hidden[0], hidden[1], ...hidden.slice(3)].join(' ') + ')',
    ...(protectedFiles ? ['(deny process-exec ' + protectedFiles + ')'] : []),
    ...(keychains ? ['(deny file-write* ' + projectPathAliases(keychains).map(subpath).join(' ') + ')',
      '(allow mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc") (global-name "com.apple.trustd"))'] : []),
    '(deny file-write-create file-write-unlink ' + matches('/\\.agents$') + ')',
    '(deny file-write* ' + projectPathAliases(reports).map(literal).join(' ') + ')',
    '(deny file-read* (require-all ' + hidden[2] + ' (require-not ' + token + ')))',
    '(deny file-write* ' + subpath(join(home, '.gemini', 'config')) + ' ' + literal(join(home, '.gemini', 'config'))
      + ' ' + literal(join(home, '.gemini')) + ' ' + literal(home) + ' ' + token + ')',
    '(allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center")'
      + ' (global-name "com.apple.mDNSResponder"))',
    '(allow network-outbound (remote tcp))',
    ...deniedPorts.map((port) => '(deny network-outbound (remote tcp "localhost:' + port + '"))'),
    '',
  ].join('\n')
}

export function canonicalRuntime(paths: readonly string[]) {
  return [...new Set(paths.map((path) => realpathSync(path)))].filter((path) => {
    const info = statSync(path)
    return info.isDirectory() || info.isFile()
  })
}
