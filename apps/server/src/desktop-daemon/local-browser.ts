import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { lstat, mkdir, readlink, rm } from 'node:fs/promises'
import os from 'node:os'
import { basename, join } from 'node:path'
import { chromium, type BrowserContext, type CDPSession } from 'playwright-core'
import { DesktopDaemonError } from './scope-types.ts'

export type LocalBrowserMode = 'headless'

export type BrowserVersionInfo = {
  userAgent: string
  product?: string
}

export type LocalBrowserLaunchResult = {
  context: BrowserContext
  instanceId: string
  browserVersion: BrowserVersionInfo | null
  executablePath: string
  isGoogleChrome: boolean
}

export const macOsBrowserCandidates = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
] as const

export const linuxBrowserCandidates = [
  '/opt/google/chrome/chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/microsoft-edge',
] as const

const commonBrowserArgs = [
  '--window-size=1280,800',
  '--disable-blink-features=AutomationControlled',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-background-timer-throttling',
  '--no-first-run',
  '--no-default-browser-check',
] as const

const headlessBrowserArgs = ['--headless=new', '--mute-audio'] as const

const singletonArtifacts = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'] as const

function isArcExecutable(executablePath: string): boolean {
  const normalized = executablePath.replace(/\\/gu, '/')
  return /(?:^|\/)Arc\.app(?:\/|$)/iu.test(normalized) || basename(normalized).toLowerCase() === 'arc'
}

/** Returns true when the executable points to official Google Chrome. */
export function isOfficialGoogleChrome(executablePath: string): boolean {
  const normalized = executablePath.replace(/\\/gu, '/')
  return (
    normalized === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
    || /(?:^|\/)Google Chrome\.app\/Contents\/MacOS\/Google Chrome$/u.test(normalized)
    || normalized === '/opt/google/chrome/chrome'
    || normalized === '/usr/bin/google-chrome'
    || normalized === '/usr/bin/google-chrome-stable'
  )
}

/** Resolves the Chromium browser executable path, excluding Arc. */
export function detectLocalBrowserExecutable(
  explicitPath?: string,
  exists: (candidate: string) => boolean = existsSync,
  playwrightExecutable: () => string = () => chromium.executablePath(),
  platform: NodeJS.Platform = process.platform,
): { executablePath: string; isGoogleChrome: boolean } {
  if (explicitPath !== undefined) {
    if (!explicitPath.trim() || isArcExecutable(explicitPath)) {
      throw new Error(`Unsupported local browser executable: ${explicitPath}`)
    }
    if (!exists(explicitPath)) {
      throw new Error(`Local browser executable not found: ${explicitPath}`)
    }
    return {
      executablePath: explicitPath,
      isGoogleChrome: isOfficialGoogleChrome(explicitPath),
    }
  }

  const candidates: string[] = [
    ...macOsBrowserCandidates,
    ...(platform === 'linux' ? linuxBrowserCandidates : []),
  ]
  try {
    const pwPath = playwrightExecutable()
    if (pwPath && !isArcExecutable(pwPath)) {
      candidates.push(pwPath)
    }
  } catch {
    // Playwright executablePath() may throw if no browser binary was downloaded.
  }

  for (const candidate of candidates) {
    if (!isArcExecutable(candidate) && exists(candidate)) {
      return {
        executablePath: candidate,
        isGoogleChrome: isOfficialGoogleChrome(candidate),
      }
    }
  }

  throw new Error('No supported Chromium browser executable found')
}

export type SingletonLockState =
  | { status: 'absent' }
  | { status: 'stale_cleaned'; pid: number }
  | { status: 'live_pid'; pid: number }
  | { status: 'unknown' }

/** Inspects SingletonLock, cleaning up only when its owner PID is confirmed dead (ESRCH). */
export async function inspectSingletonLock(
  profileDir: string,
  isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
): Promise<SingletonLockState> {
  const lockPath = join(profileDir, 'SingletonLock')
  let stat
  try {
    stat = await lstat(lockPath)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return { status: 'absent' }
    }
    return { status: 'unknown' }
  }

  if (!stat.isSymbolicLink()) return { status: 'unknown' }
  const target = await readlink(lockPath).catch(() => '')
  const pidMatch = /-(\d+)$/u.exec(target)
  if (!pidMatch?.[1]) return { status: 'unknown' }
  const pid = Number.parseInt(pidMatch[1], 10)
  if (!Number.isSafeInteger(pid) || pid <= 0) return { status: 'unknown' }

  if (isPidAlive(pid)) return { status: 'live_pid', pid }

  await Promise.all(singletonArtifacts.map((name) => rm(join(profileDir, name), { force: true })))
  return { status: 'stale_cleaned', pid }
}

/** Polls until SingletonLock is absent or stale-cleaned, never deleting a live or unknown lock. */
export async function waitForSingletonLockRelease(
  profileDir: string,
  timeoutMs = 2_500,
  intervalMs = 50,
  isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
): Promise<SingletonLockState> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const state = await inspectSingletonLock(profileDir, isPidAlive)
    if (state.status === 'absent' || state.status === 'stale_cleaned') return state
    const remaining = deadline - Date.now()
    if (remaining <= 0) return state
    await new Promise((resolve) => setTimeout(resolve, Math.min(intervalMs, remaining)))
  }
}

/** Removes stale Chrome SingletonLock/Socket/Cookie when the lock PID is dead (ESRCH). */
export async function cleanupStaleSingletonLock(
  profileDir: string,
  isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
): Promise<{ cleaned: boolean; pid?: number }> {
  const state = await inspectSingletonLock(profileDir, isPidAlive)
  return state.status === 'stale_cleaned' ? { cleaned: true, pid: state.pid } : { cleaned: false }
}

function isSingletonLockError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error)
  return /ProcessSingleton|SingletonLock|profile appears to be in use|Failed to create a ProcessSingleton/iu.test(msg)
}

function defaultIsPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
      return false
    }
    return true
  }
}

/** Builds Chromium launch arguments for built-in headless pipe mode. */
export function buildLocalBrowserArgs(isGoogleChrome: boolean): string[] {
  const args: string[] = [...headlessBrowserArgs, ...commonBrowserArgs]
  if (!isGoogleChrome) {
    args.push('--use-mock-keychain')
  }
  return args
}

function defaultUserAgentForPlatform(version: string): string {
  if (process.platform === 'darwin') {
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`
  }
  if (process.platform === 'win32') {
    return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`
  }
  return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${version} Safari/537.36`
}

function metadataPlatform(): { platform: string; navigatorPlatform: string; platformVersion: string } {
  if (process.platform === 'darwin') {
    return { platform: 'macOS', navigatorPlatform: 'MacIntel', platformVersion: '15.0.0' }
  }
  if (process.platform === 'win32') {
    return { platform: 'Windows', navigatorPlatform: 'Win32', platformVersion: '10.0.0' }
  }
  return { platform: 'Linux', navigatorPlatform: 'Linux x86_64', platformVersion: os.release() }
}

/** Overrides User-Agent and Client Hints metadata on a CDP session to strip HeadlessChrome. */
export async function applyStealthToPage(
  cdp: Pick<CDPSession, 'send'>,
  browserVersion: string | BrowserVersionInfo,
): Promise<void> {
  const rawUa = typeof browserVersion === 'string'
    ? (browserVersion.includes('Mozilla/') ? browserVersion : defaultUserAgentForPlatform(browserVersion))
    : browserVersion.userAgent
  const product = typeof browserVersion === 'string'
    ? (browserVersion.includes('Mozilla/') ? undefined : `Chrome/${browserVersion}`)
    : browserVersion.product

  const cleanUa = rawUa.replace(/HeadlessChrome\//gu, 'Chrome/')
  const fullVersion = /Chrome\/(\d+\.\d+\.\d+\.\d+)/u.exec(product ?? '')?.[1]
    ?? /Chrome\/(\d+\.\d+\.\d+\.\d+)/u.exec(cleanUa)?.[1]
    ?? '131.0.0.0'
  const major = fullVersion.split('.')[0] ?? '131'
  const { platform, navigatorPlatform, platformVersion } = metadataPlatform()

  await cdp.send('Emulation.setUserAgentOverride', {
    userAgent: cleanUa,
    platform: navigatorPlatform,
    userAgentMetadata: {
      brands: [
        { brand: 'Chromium', version: major },
        { brand: 'Google Chrome', version: major },
        { brand: 'Not_A Brand', version: '24' },
      ],
      fullVersionList: [
        { brand: 'Chromium', version: fullVersion },
        { brand: 'Google Chrome', version: fullVersion },
        { brand: 'Not_A Brand', version: '24.0.0.0' },
      ],
      fullVersion,
      platform,
      platformVersion,
      architecture: process.arch === 'arm64' ? 'arm' : 'x86',
      model: '',
      mobile: false,
      bitness: '64',
    },
  })
}

export class LocalBrowserManager {
  readonly profileDir: string
  private readonly explicitExecutablePath?: string
  private readonly isPidAlive: (pid: number) => boolean
  private context: BrowserContext | null = null
  private instanceId: string | null = null
  private browserVersion: BrowserVersionInfo | null = null
  private launchInFlight: Promise<LocalBrowserLaunchResult> | null = null
  private closingContext = false
  private closed = false

  constructor(options: {
    profileDir: string
    executablePath?: string
    isPidAlive?: (pid: number) => boolean
  }) {
    this.profileDir = options.profileDir
    this.explicitExecutablePath = options.executablePath
    this.isPidAlive = options.isPidAlive ?? defaultIsPidAlive
  }

  getMode(): LocalBrowserMode {
    return 'headless'
  }

  getContext(): BrowserContext | null {
    return this.context
  }

  getInstanceId(): string | null {
    return this.instanceId
  }

  getBrowserVersion(): BrowserVersionInfo | null {
    return this.browserVersion
  }

  async launch(): Promise<LocalBrowserLaunchResult> {
    if (this.closed) {
      throw new Error('local_browser_manager_closed')
    }
    if (this.context && this.instanceId) {
      const resolved = detectLocalBrowserExecutable(this.explicitExecutablePath)
      return {
        context: this.context,
        instanceId: this.instanceId,
        browserVersion: this.browserVersion,
        executablePath: resolved.executablePath,
        isGoogleChrome: resolved.isGoogleChrome,
      }
    }
    if (this.launchInFlight) {
      return this.launchInFlight
    }
    this.launchInFlight = this.doLaunch().finally(() => {
      this.launchInFlight = null
    })
    return this.launchInFlight
  }

  private async doLaunch(): Promise<LocalBrowserLaunchResult> {
    await mkdir(this.profileDir, { recursive: true, mode: 0o700 })
    await inspectSingletonLock(this.profileDir, this.isPidAlive)

    let executablePath: string
    let isGoogleChrome: boolean
    let args: string[]
    try {
      const detected = detectLocalBrowserExecutable(this.explicitExecutablePath)
      executablePath = detected.executablePath
      isGoogleChrome = detected.isGoogleChrome
      args = buildLocalBrowserArgs(isGoogleChrome)
    } catch (error) {
      process.stderr.write(`[local-browser] executable probe failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
      throw new DesktopDaemonError('browser_launch_failed', 503, '内置浏览器启动失败，请重试', true)
    }

    const launchOnce = () => chromium.launchPersistentContext(this.profileDir, {
      executablePath,
      headless: false,
      chromiumSandbox: true,
      viewport: { width: 1280, height: 800 },
      ignoreDefaultArgs: ['--enable-automation'],
      args,
    })

    let context: BrowserContext
    try {
      context = await launchOnce()
    } catch (error) {
      if (isSingletonLockError(error)) {
        const lock = await waitForSingletonLockRelease(this.profileDir, 1_500, 50, this.isPidAlive)
        if (lock.status === 'absent' || lock.status === 'stale_cleaned') {
          try {
            context = await launchOnce()
          } catch (retryError) {
            process.stderr.write(`[local-browser] launch retry failed: ${retryError instanceof Error ? retryError.stack ?? retryError.message : String(retryError)}\n`)
            if (isSingletonLockError(retryError)) {
              throw new DesktopDaemonError('browser_profile_locked', 503, '浏览器配置目录正被占用，请稍后重试', true)
            }
            throw new DesktopDaemonError('browser_launch_failed', 503, '内置浏览器启动失败，请重试', true)
          }
        } else {
          process.stderr.write(`[local-browser] profile locked (${lock.status}): ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
          throw new DesktopDaemonError('browser_profile_locked', 503, '浏览器配置目录正被占用，请稍后重试', true)
        }
      } else {
        process.stderr.write(`[local-browser] launch failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
        throw new DesktopDaemonError('browser_launch_failed', 503, '内置浏览器启动失败，请重试', true)
      }
    }

    if (this.closed) {
      await context.close().catch(() => undefined)
      throw new Error('local_browser_manager_closed')
    }

    const instanceId = randomUUID()
    let browserVersion: BrowserVersionInfo | null = null
    const browser = context.browser()
    if (browser) {
      const browserCdp = await browser.newBrowserCDPSession().catch(() => null)
      if (browserCdp) {
        try {
          const info = await browserCdp.send('Browser.getVersion')
          browserVersion = { userAgent: info.userAgent, product: info.product }
        } catch {
          browserVersion = { userAgent: defaultUserAgentForPlatform(browser.version()), product: `Chrome/${browser.version()}` }
        } finally {
          await browserCdp.detach().catch(() => undefined)
        }
      } else {
        browserVersion = { userAgent: defaultUserAgentForPlatform(browser.version()), product: `Chrome/${browser.version()}` }
      }
    }

    this.context = context
    this.instanceId = instanceId
    this.browserVersion = browserVersion

    context.once('close', () => {
      if (this.closingContext || this.context !== context) return
      this.context = null
      this.instanceId = null
      this.browserVersion = null
    })

    return { context, instanceId, browserVersion, executablePath, isGoogleChrome }
  }

  private async closeCurrentContext(): Promise<void> {
    if (this.launchInFlight) {
      await this.launchInFlight.catch(() => undefined)
    }
    const current = this.context
    if (!current) return
    this.closingContext = true
    try {
      try {
        await current.close()
      } catch (error) {
        process.stderr.write(`[local-browser] close error: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`)
      }
      if (this.context === current) {
        this.context = null
        this.instanceId = null
        this.browserVersion = null
      }
      await waitForSingletonLockRelease(this.profileDir, 2_500, 50, this.isPidAlive)
    } finally {
      this.closingContext = false
    }
  }

  async close(): Promise<void> {
    this.closed = true
    await this.closeCurrentContext()
  }
}
