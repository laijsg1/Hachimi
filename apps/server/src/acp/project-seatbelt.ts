import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs'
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
  keychains?: string; readOnlyPaths?: readonly string[]; protectedPaths: readonly string[]; reports: string; report: string; cacheRoot?: string; deniedPorts: readonly number[]
}) {
  const { home, executable, roots, runtime, keychains, readOnlyPaths = [], protectedPaths, reports, report, deniedPorts } = options
  const osPaths = ['/System/Library', '/usr/lib', '/usr/libexec', '/usr/bin', '/bin', '/sbin', '/usr/share', '/Library/Developer/CommandLineTools',
    ...xcodeDeveloperPaths(),
    '/Library/Keychains', '/Library/Security', '/Library/Preferences', '/private/var/db/mds',
    '/private/etc/ssl', '/private/etc/hosts', '/private/etc/passwd', '/private/etc/group', '/private/etc/localtime',
    '/private/var/db/timezone', '/private/var/select', '/var/select', '/dev/null', '/dev/random', '/dev/urandom', '/dev/zero']
  const readable = [...new Set([...osPaths, ...roots, ...runtime, home, report])].map(subpath).join(' ')
  const writable = [...roots, home, report, '/private/var/db/mds'].map(subpath).join(' ')
  const homeException = '(require-not (require-any ' + projectPathAliases(home).map(subpath).join(' ') + '))'
  const protectedFiles = [...protectedPaths, ...options.cacheRoot ? projectPathAliases(options.cacheRoot) : []]
    .map((path) => '(require-all ' + subpath(path) + ' ' + homeException + ')').join(' ')
  const readOnlyAliases = [...new Set([
    ...(keychains ? projectPathAliases(keychains) : []),
    ...readOnlyPaths.flatMap((path) => projectPathAliases(path)),
  ])].map(subpath).join(' ')
  const otherReports = projectPathAliases(reports).map((path, i) =>
    '(require-all ' + subpath(path) + ' (require-not ' + literal(path) + ') (require-not ' + subpath(projectPathAliases(report)[i]!) + '))').join(' ')
  const hidden = [
    matches('/vault\\.enc'), matches('/\\.agents/hooks\\.json$'), matches('/\\.gemini/antigravity-cli/.*token'),
    matches('/hachimi-worker-[^/]+/worker\\.sock$'), matches('/hachimi-project-policy-[^/]+(/|$)'),
    '(require-all ' + matches('/hachimi-project-worker-[^/]+(/|$)') + ' ' + homeException + ')',
  ]
  const machNames = ['com.apple.system.logger', 'com.apple.system.notification_center', 'com.apple.mDNSResponder',
    'com.apple.SecurityServer', 'com.apple.securityd.xpc', 'com.apple.trustd', 'com.apple.trustd.agent',
    'com.apple.ocspd', 'com.apple.secd', 'com.apple.cfprefsd.agent', 'com.apple.cfprefsd.daemon',
    'com.apple.distributed_notifications@Uv3', 'com.apple.system.opendirectoryd.libinfo']
  const token = literal(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'))
  return [
    '(version 1)', '(deny default)', '(import "system.sb")', '(allow user-preference-read)', '(allow ipc-posix-shm*)',
    '(allow pseudo-tty)', '(allow file-read* file-write* file-ioctl (literal "/dev/ptmx") (regex #"^/dev/ttys[0-9]+$"))',
    '(allow signal (target same-sandbox))', '(allow sysctl-read)',
    '(allow process-fork)', '(allow process-exec ' + readable + ' ' + literal(executable) + ')',
    '(allow file-read* ' + readable + ' ' + literal(executable)
      + ' (regex #"^/private/var/folders/[^/]+/[^/]+/C(/|$)") (regex #"^/private/var/folders/[^/]+/[^/]+/T/xcrun_db$"))',
    ...(readOnlyAliases ? ['(allow file-read* ' + readOnlyAliases + ')'] : []),
    '(allow file-read-metadata ' + seatbeltAncestors([...osPaths, ...roots, ...runtime, home, report, executable, '/private/var/folders', ...readOnlyPaths]).map(literal).join(' ')
      + ' (regex #"^/private/var/folders/[^/]+/[^/]+(/T)?$"))',
    '(allow file-write* ' + writable + ' ' + literal('/dev/null') + ' (regex #"^/private/var/folders/[^/]+/[^/]+/C/mds(/|$)"))',
    '(deny file-read* file-write* ' + otherReports + ' ' + protectedFiles + ' ' + [hidden[0], hidden[1], ...hidden.slice(3)].join(' ') + ')',
    ...(protectedFiles ? ['(deny process-exec ' + protectedFiles + ')'] : []),
    ...(readOnlyAliases ? ['(deny file-write* ' + readOnlyAliases + ')'] : []),
    '(deny file-write-create file-write-unlink ' + matches('/\\.agents$') + ')',
    '(deny file-write* ' + projectPathAliases(reports).map(literal).join(' ') + ')',
    '(deny file-read* (require-all ' + hidden[2] + ' (require-not ' + token + ')))',
    '(deny file-write* ' + subpath(join(home, '.gemini', 'config')) + ' ' + literal(join(home, '.gemini', 'config'))
      + ' ' + literal(join(home, '.gemini')) + ' ' + literal(home) + ' ' + token + ')',
    '(allow mach-lookup ' + machNames.map((name) => '(global-name ' + quote(name) + ')').join(' ') + ')',
    '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
    '(allow network-bind (local ip "localhost:*"))',
    '(allow network-inbound (local ip "localhost:*"))',
    '(allow network-outbound (remote tcp))',
    ...deniedPorts.map((port) => '(deny network-outbound (remote tcp "localhost:' + port + '"))'),
    '',
  ].join('\n')
}

export function xcodeDeveloperPaths(): string[] {
  const link = '/private/var/db/xcode_select_link'
  if (!existsSync(link)) return []
  try {
    const realDev = realpathSync(link)
    const root = realDev.endsWith('.app/Contents/Developer') ? dirname(dirname(realDev)) : realDev
    return [...new Set([link, '/var/db/xcode_select_link', ...(existsSync(root) ? [root] : [])])]
  } catch {
    return []
  }
}

export function nodeSharedLibraryPaths(execPath: string): string[] {
  const realExec = existsSync(execPath) ? realpathSync(execPath) : execPath
  if (!existsSync(realExec)) return []
  const candidates = [join(dirname(dirname(realExec)), 'lib')]
  const homebrewPrefix = realExec.startsWith('/opt/homebrew/')
    ? '/opt/homebrew'
    : (realExec.startsWith('/usr/local/Cellar/') || realExec.startsWith('/usr/local/opt/') ? '/usr/local' : undefined)
  if (homebrewPrefix) {
    candidates.push(join(homebrewPrefix, 'Cellar'), join(homebrewPrefix, 'opt'), join(homebrewPrefix, 'lib'))
    const etcDir = join(homebrewPrefix, 'etc')
    try {
      for (const entry of readdirSync(etcDir)) {
        if (entry.startsWith('openssl')) candidates.push(join(etcDir, entry))
      }
    } catch { /* ignore missing or unreadable etc directory */ }
    candidates.push(join(etcDir, 'ca-certificates'))
  }
  if (realExec.startsWith('/opt/local/')) {
    candidates.push('/opt/local/lib', '/opt/local/etc/openssl')
  }
  if (realExec.startsWith('/nix/store/')) {
    candidates.push('/nix/store')
  }
  return [...new Set(candidates)].filter((path) => existsSync(path))
}

export function canonicalRuntime(paths: readonly string[]) {
  return [...new Set(paths.map((path) => realpathSync(path)))].filter((path) => {
    const info = statSync(path)
    return info.isDirectory() || info.isFile()
  })
}
