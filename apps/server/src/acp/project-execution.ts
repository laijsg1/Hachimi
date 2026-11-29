import { constants, existsSync, realpathSync } from 'node:fs'
import { waitForExecutor } from './executor-socket.ts'
import { access, chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyRouterToken, agyCliDir, ensureMacLibraryLinks, routerTokenName } from './router-credentials.ts'
import { launchAcpProcess } from './process-launcher.ts'
import type { LaunchOptions } from './process-launcher.ts'
import { containsPath, projectDirectories, projectPathAliases, projectRoots } from './project-directories.ts'
import { canonicalRuntime, projectSeatbeltProfile } from './project-seatbelt.ts'
import { seatbeltWorkerArgs } from './scoped-executor.ts'
import { toolHooksConfig } from './tool-hooks.ts'

export type ProjectTurn = { cwd: string; reportScope: string }
export type ProjectLaunch = (turn: ProjectTurn) => Promise<{ options: LaunchOptions; cleanup: () => Promise<void> }>

const workbenchProfile = new URL('../../../../deploy/hachimi-workbench.md', import.meta.url)
const workbenchGate = new URL('../../../../deploy/hachimi-workbench-gate.mjs', import.meta.url)
const seatbelt = '/usr/bin/sandbox-exec'

export async function prepareProjectExecution(options: {
  base: LaunchOptions
  roots?: string
  verified?: boolean
  runtime?: string
  writableRuntime?: readonly string[]
  protectedPaths: readonly string[]
  credentialHome?: string
  brokerPort: number
  deniedPorts: readonly number[]
  remoteSocket?: string
  localMode?: boolean
}) {
  if (!options.verified || (process.platform !== 'darwin' && !options.remoteSocket)) return
  const workspace = realpathSync(options.base.cwd)
  const reports = join(workspace, 'reports')
  const localMac = options.localMode === true && process.platform === 'darwin' && !options.remoteSocket
  const directories = projectDirectories(projectRoots(workspace, options.roots, localMac), [...options.protectedPaths, reports])
  const defaultCwd = localMac && directories.roots.includes('/') ? realpathSync(homedir()) : directories.roots[0]!
  await mkdir(reports, { recursive: true, mode: 0o750 })
  if (realpathSync(reports) !== reports) throw new Error('invalid_project_report_root')
  if (options.remoteSocket) {
    await waitForExecutor(options.remoteSocket)
    return {
      ...directories, workspace, defaultCwd,
      async close() {},
      async launch(turn: ProjectTurn) {
        directories.directory(turn.cwd)
        return {
          options: {
            ...options.base,
            executorSocket: options.remoteSocket,
            // Explicitly pick strict preface keys so extra caller fields never break project.sock z.strictObject parsing.
            projectSocketScope: { cwd: turn.cwd, reportScope: turn.reportScope },
          },
          async cleanup() {},
        }
      },
    }
  }

  await access(seatbelt, constants.X_OK)
  const executable = realpathSync(options.base.executable)
  const hook = realpathSync(fileURLToPath(workbenchGate))
  const profileFile = realpathSync(fileURLToPath(workbenchProfile))
  const userHome = realpathSync(homedir())
  const toolchain = localMac ? projectToolchain(userHome) : undefined
  const runtime = canonicalRuntime([process.execPath, hook, profileFile, ...(options.runtime?.split(delimiter).filter(Boolean) ?? [])])
  const writableRuntime = canonicalRuntime(options.writableRuntime ?? [])
  const overlapsProtected = (path: string) => directories.protectedPaths.some((entry) => containsPath(path, entry) || containsPath(entry, path))
  if ([...runtime, ...writableRuntime, executable].some(overlapsProtected)) throw new Error('invalid_project_runtime')
  const credentialHome = options.credentialHome ? realpathSync(options.credentialHome) : undefined
  const tokenSource = credentialHome && join(agyCliDir(credentialHome), routerTokenName)
  const readOnlyPaths = [...new Set([
    join(userHome, '.ssh'), join(userHome, 'Library/Keychains'), join(userHome, 'Library/Preferences'),
    ...(credentialHome ? [join(credentialHome, 'Library/Keychains'), join(credentialHome, 'Library/Preferences')] : []),
  ].filter((path) => existsSync(path)).flatMap((path) => [path, realpathSync(path)]))]

  const home = await mkdtemp(join(realpathSync(tmpdir()), 'hachimi-project-worker-'))
  const close = () => rm(home, { recursive: true, force: true })
  const agents = join(home, '.gemini', 'config', 'agents')
  const cli = agyCliDir(home)
  const gateConfig = join(home, '.gemini', 'config', 'hooks.json')
  try {
    await Promise.all([mkdir(agents, { recursive: true, mode: 0o700 }), mkdir(cli, { recursive: true, mode: 0o700 })])
    await Promise.all([
      copyFile(profileFile, join(agents, 'hachimi-workbench.md')),
      chmod(home, 0o700),
      ...(credentialHome ? [ensureMacLibraryLinks(home, credentialHome)] : []),
      writeFile(gateConfig, toolHooksConfig(realpathSync(process.execPath), hook), { flag: 'wx', mode: 0o400 }),
      writeFile(join(cli, 'settings.json'), '{"toolPermission":"proceed-in-sandbox"}\n', { flag: 'wx', mode: 0o400 }),
    ])
  } catch (error) {
    await close()
    throw error
  }

  const launch: ProjectLaunch = async ({ cwd, reportScope }) => {
    const directory = directories.directory(cwd)
    if (directory.cwd !== cwd || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(reportScope)) {
      throw new Error('invalid_project_worker_scope')
    }
    const scope = await mkdtemp(join(realpathSync(tmpdir()), 'hachimi-project-policy-'))
    const cleanup = () => rm(scope, { recursive: true, force: true })
    try {
      if (tokenSource) {
        try { await copyRouterToken(tokenSource, join(cli, routerTokenName), 0o400) }
        catch (error) {
          if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
          await rm(join(cli, routerTokenName), { force: true })
        }
      }
      const profile = join(scope, 'worker.sb')
      const policy = projectSeatbeltProfile({
        home, executable, roots: [...directories.roots, ...writableRuntime], runtime: [...runtime, ...toolchain?.runtime ?? []],
        keychains: toolchain?.keychains, readOnlyPaths, protectedPaths: directories.protectedPaths.filter((path) => !projectPathAliases(reports).includes(path)),
        reports, report: join(reports, reportScope), deniedPorts: options.deniedPorts,
      })
      await writeFile(profile, policy, { flag: 'wx', mode: 0o400 })
      const processOptions = { ...options.base, cwd, executable, args: seatbeltWorkerArgs, home, executorSocket: undefined,
        seatbeltProfile: profile, projectWorker: true, projectEnvironment: toolchain?.environment,
        localScope: { brokerPort: options.brokerPort, workspace, project: { cwd, reportScope, validate: directories.directory } },
      }
      const probe = launchAcpProcess({ ...processOptions, executable: '/usr/bin/true', args: [] }, true)
      const timer = setTimeout(() => { void probe.stop() }, 2000).unref()
      try {
        if ((await probe.closed).code !== 0) throw new Error('project_seatbelt_unavailable')
      } finally {
        clearTimeout(timer)
      }
      return { options: processOptions, cleanup }
    } catch (error) {
      await cleanup()
      throw error
    }
  }

  return { ...directories, workspace, defaultCwd, launch, close }
}

function projectToolchain(home: string) {
  const directories = ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.cargo/bin'), join(home, '.local/bin'), join(home, 'Library/pnpm')]
  const paths = [...new Set([...(process.env.PATH ?? '').split(delimiter).filter(isAbsolute), ...directories, '/usr/bin', '/bin', '/usr/sbin', '/sbin'])]
  const environment = {
    PATH: paths.join(delimiter),
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL || join(home, '.gitconfig'),
    NPM_CONFIG_USERCONFIG: process.env.NPM_CONFIG_USERCONFIG || join(home, '.npmrc'),
    NPM_CONFIG_CACHE: process.env.NPM_CONFIG_CACHE || join(home, '.npm'),
    CARGO_HOME: process.env.CARGO_HOME || join(home, '.cargo'),
    RUSTUP_HOME: process.env.RUSTUP_HOME || join(home, '.rustup'),
    PNPM_HOME: process.env.PNPM_HOME || join(home, 'Library/pnpm'),
    GH_CONFIG_DIR: process.env.GH_CONFIG_DIR || join(home, '.config/gh'),
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME || join(home, '.cache'),
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME || join(home, '.config'),
    GOPATH: process.env.GOPATH || join(home, 'go'),
    DOCKER_CONFIG: process.env.DOCKER_CONFIG || join(home, '.docker'),
    KUBECONFIG: process.env.KUBECONFIG || join(home, '.kube/config'),
    AWS_CONFIG_FILE: process.env.AWS_CONFIG_FILE || join(home, '.aws/config'),
    AWS_SHARED_CREDENTIALS_FILE: process.env.AWS_SHARED_CREDENTIALS_FILE || join(home, '.aws/credentials'),
  }
  const keychainPath = join(home, 'Library/Keychains')
  const keychains = existsSync(keychainPath) ? realpathSync(keychainPath) : keychainPath
  const toolchainDirs = [
    join(home, '.ssh'), join(home, '.docker'), join(home, '.aws'), join(home, '.kube'), join(home, 'go'),
    join(home, '.nvm'), join(home, '.pyenv'), join(home, '.rbenv'), join(home, '.bun'), join(home, '.deno'),
    join(home, '.local'), join(home, 'Library/Caches'), join(home, 'Library/Preferences'),
    join(home, '.config/git'), '/opt/homebrew', '/usr/local', '/usr/local/lib',
  ]
  const runtime = canonicalRuntime([...paths, ...Object.values(environment).slice(1), keychains, ...toolchainDirs]
    .filter((path) => isAbsolute(path) && existsSync(path)))
  return { environment, keychains, runtime }
}
