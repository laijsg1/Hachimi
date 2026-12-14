import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

const placeholderUsers = new Set([
  'example', 'fixture', 'user', 'username', 'your-user', 'your_user',
  'alice', 'bob', 'demo', 'test', 'runner', 'admin', 'name', 'ubuntu', 'hachimi',
])

const allowedTlsFixtures = new Set([
  'apps/server/tests/fixtures/outbound-tls-cert.pem',
  'apps/server/tests/fixtures/outbound-tls-key.pem',
])

const allowedEnvTemplates = /(?:^|\/)\.env\.(?:example|sample|template)$/iu
const sensitiveFileName = /(?:^|\/)(?:\.env(?:\.[^/]+)?|id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?|HANDOFF\.md)$|\.(?:p8|p12|mobileprovision|jks|keystore|pem|local\.(?:md|jsonc?))$/iu
const ignoredLocalFile = /(?:^|\/)(?:\.env(?:\.[^/]+)?|HANDOFF\.md)$|\.(?:p8|p12|mobileprovision|local\.(?:md|jsonc?)|sqlite(?:-(?:wal|shm))?)$/iu
const scannedTextFile = /\.(?:[cm]?[jt]s|[jt]sx|css|html|svg|storyboard|swift|rs|sh|md|jsonc?|ya?ml|toml|plist|pbxproj|xcconfig|entitlements|service|socket|apparmor|logrotate|txt|py)$|(?:^|\/)(?:Caddyfile(?:\.[^/]+)?|Dockerfile(?:\.[^/]+)?|\.gitignore|\.githooks\/[^/]+)$/u
const skippedLockFile = /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|Cargo\.lock)$/u
const testFixturePath = /(?:^|\/)tests?(?:\/|$)|\.(?:test|spec)\.[^.]+$/iu

const userHomePath = /(?:file:\/\/)?(?:\/(?:Users|home)\/([A-Za-z0-9][A-Za-z0-9._-]*)(?=[/\s"'`<>)\]:]|$)|[A-Za-z]:\\Users\\([A-Za-z0-9][A-Za-z0-9._-]*)(?=[\\\s"'`<>)\]:]|$))/gu
const privateKeyHeader = /-----BEGIN (?:RSA |EC |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/u
const secretToken = /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z\-_]{30,}|sk-(?:proj-|live-|test-)?[A-Za-z0-9\-_]{24,}|xox[baprs]-[0-9A-Za-z\-]{10,}|AKIA[0-9A-Z]{16})\b/u
const appleTeamId = /\bDEVELOPMENT_TEAM\s*=\s*"?[A-Z0-9]{10}"?/u
const apnsTeamId = /`?APNS_TEAM_ID`?\s*(?:["']?\s*[:=]\s*["']?|\|\s*`?)(?=[A-Z0-9]{10}\b)(?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)[A-Z0-9]{10}(?=["'`\s|,;]|$)/u
const ipv4Pattern = /(?<![\d.vV])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.])/gu
const sshOrHostLine = /\b(?:ssh|scp|rsync|vps|host)\b|@\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/iu

function normalizePath(filename) {
  return filename.replaceAll('\\', '/')
}

function isAllowedPublicDns(a, b, c, d) {
  return (a === 1 && b === 1 && c === 1 && d === 1)
    || (a === 8 && b === 8 && c === 8 && d === 8)
    || (a === 8 && b === 8 && c === 4 && d === 4)
    || (a === 9 && b === 9 && c === 9 && d === 9)
}

function isNonPublicIpv4(a, b, c, d) {
  if (a > 255 || b > 255 || c > 255 || d > 255) return true
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true
  if (a === 192 && b === 88 && c === 99) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a === 198 && b === 51 && c === 100) return true
  if (a === 203 && b === 0 && c === 113) return true
  return isAllowedPublicDns(a, b, c, d)
}

export function isIgnoredLocalPrivacyFile(filename) {
  const normalized = normalizePath(filename)
  if (allowedEnvTemplates.test(normalized) || allowedTlsFixtures.has(normalized)) return false
  return ignoredLocalFile.test(normalized)
}

export function isPrivacyScannedFile(filename) {
  const normalized = normalizePath(filename)
  if (skippedLockFile.test(normalized) || isIgnoredLocalPrivacyFile(normalized)) return false
  return scannedTextFile.test(normalized)
}

export function inspectPrivacy(source, filename, options = {}) {
  const normalized = normalizePath(filename)
  const violations = []
  const strictFileName = options.strictFileName === true

  if (!allowedEnvTemplates.test(normalized) && !allowedTlsFixtures.has(normalized) && sensitiveFileName.test(normalized)) {
    if (strictFileName || !ignoredLocalFile.test(normalized)) {
      violations.push(normalized + ' 属于敏感本地/凭据文件，禁止提交到仓库（请加入 .gitignore 或移出仓库）。')
    }
  }

  if (typeof source !== 'string' || !source) return violations

  const lines = source.split(/\r\n|\n|\r/u)
  const checkAppleSign = /\.(?:pbxproj|xcconfig|plist)$|tauri\.conf\.json$/u.test(normalized)
  const isTestFile = testFixturePath.test(normalized)
  const isDoc = /\.md$/iu.test(normalized)

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    const lineNumber = index + 1

    for (const match of line.matchAll(userHomePath)) {
      const user = (match[1] ?? match[2] ?? '').toLowerCase()
      if (!user || placeholderUsers.has(user)) continue
      violations.push(normalized + ':' + lineNumber + ' 包含本机绝对路径（' + match[0] + '），请改为仓库相对路径、~/ 或通用占位符（如 /Users/example）。')
    }

    if (!allowedTlsFixtures.has(normalized) && privateKeyHeader.test(line)) {
      violations.push(normalized + ':' + lineNumber + ' 包含私钥 PEM 内容，禁止写入仓库。')
    }

    const tokenMatch = secretToken.exec(line)
    if (tokenMatch) {
      violations.push(normalized + ':' + lineNumber + ' 包含疑似真实平台密钥或 Token，禁止写入仓库。')
    }

    if (checkAppleSign && appleTeamId.test(line)) {
      violations.push(normalized + ':' + lineNumber + ' 包含硬编码 Apple DEVELOPMENT_TEAM，请改用构建变量注入。')
    }

    if (!isTestFile && apnsTeamId.test(line)) {
      violations.push(normalized + ':' + lineNumber + ' 包含硬编码 Apple APNS_TEAM_ID，请改用占位符或本地忽略配置注入。')
    }

    if (isDoc || sshOrHostLine.test(line)) {
      for (const match of line.matchAll(ipv4Pattern)) {
        const octets = match.slice(1, 5).map(Number)
        if (!isNonPublicIpv4(octets[0], octets[1], octets[2], octets[3])) {
          violations.push(normalized + ':' + lineNumber + ' 包含非保留公网 IPv4（' + match[0] + '），请改用占位符或 RFC 5737 示例地址（如 203.0.113.10）。')
        }
      }
    }
  }

  return violations
}

if (import.meta.main) {
  const files = process.argv.slice(2).filter(Boolean)
  const violations = []
  for (const filename of files) {
    const normalized = normalizePath(filename)
    if (skippedLockFile.test(normalized)) continue
    let content = ''
    try {
      const buffer = await readFile(resolve(process.cwd(), filename))
      if (!buffer.subarray(0, 8192).includes(0)) content = buffer.toString('utf8')
    } catch {
      continue
    }
    violations.push(...inspectPrivacy(content, normalized, { strictFileName: true }))
  }
  if (violations.length) {
    console.error(violations.join('\n'))
    process.exitCode = 1
  }
}
