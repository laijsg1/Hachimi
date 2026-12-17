import { constants, existsSync, realpathSync, statSync } from 'node:fs'
import { waitForExecutor } from './executor-socket.ts'
import { access, mkdir, mkdtemp, realpath, rm, rmdir, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { launchAcpProcess } from './process-launcher.ts'
import type { LaunchOptions } from './process-launcher.ts'
import { toolHomeEnvironment } from './tool-home.ts'
import { containsPath, projectDirectories, projectPathAliases, projectRoots } from './project-directories.ts'
import { canonicalRuntime, nodeRuntimeLibraryPaths, projectSeatbeltProfile } from './project-seatbelt.ts'
import { seatbeltWorkerArgs } from './scoped-executor.ts'
import { prepareWorkerHome, workerGatePath, workerProfilePath } from './worker-home-profile.ts'
import type { WorkerActivation } from './worker-cache-scope.ts'

export type ProjectTurn = { cwd: string; reportScope: string; observation?: boolean; clean?: boolean; runHome?: string; activation?: WorkerActivation }
export type ProjectLaunch = (turn: ProjectTurn) => Promise<{ options: LaunchOptions; cleanup: () => Promise<void> }>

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
  cacheRoot?: string
  allowedCwdRoot?: string
  ordinary?: boolean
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
            projectSocketScope: { cwd: turn.cwd, reportScope: turn.reportScope, ...(turn.activation && { activation: turn.activation }) },
          },
          async cleanup() {},
        }
      },
    }
  }

  await access(seatbelt, constants.X_OK)
  const executable = realpathSync(options.base.executable)
  const hook = realpathSync(workerGatePath)
  const profileFile = realpathSync(workerProfilePath)
  const userHome = realpathSync(homedir())
  const credentialHome = options.credentialHome ? realpathSync(options.credentialHome) : undefined
  const effectiveHome = credentialHome ?? userHome
  const toolchain = localMac ? projectToolchain(effectiveHome) : undefined
  const runtime = canonicalRuntime([process.execPath, hook, profileFile, ...(options.runtime?.split(delimiter).filter(Boolean) ?? [])])
  const readOnlyRuntime = [...new Set(
    nodeRuntimeLibraryPaths(realpathSync(process.execPath))
      .filter((path) => existsSync(path))
      .flatMap((path) => [path, realpathSync(path)]),
  )]
  const writableRuntime = canonicalRuntime(options.writableRuntime ?? [])
  const overlapsProtected = (path: string) => directories.protectedPaths.some((entry) => containsPath(entry, path) || (!options.ordinary && containsPath(path, entry)))
  if ([...runtime, ...writableRuntime, executable].some(overlapsProtected)) throw new Error('invalid_project_runtime')
  const readOnlyPaths = [...new Set([
    ...(!options.ordinary ? [join(userHome, '.ssh'), join(effectiveHome, '.ssh')] : []),
    join(userHome, 'Library/Keychains'), join(userHome, 'Library/Preferences'),
    ...(credentialHome ? [join(credentialHome, 'Library/Keychains'), join(credentialHome, 'Library/Preferences')] : []),
  ].filter((path) => existsSync(path)).flatMap((path) => [path, realpathSync(path)]))]

  const launch: ProjectLaunch = async ({ cwd, reportScope, runHome, activation, observation, clean }) => {
    const allowedCwd = options.allowedCwdRoot === dirname(cwd) ? cwd : undefined
    const validate = allowedCwd ? (path: string) => {
      if (path !== allowedCwd || realpathSync(path) !== path || !statSync(path).isDirectory()) throw new Error('invalid_project_directory')
      return { cwd: path }
    } : directories.directory
    const directory = validate(cwd)
    if (directory.cwd !== cwd || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(reportScope)) {
      throw new Error('invalid_project_worker_scope')
    }
    const temporary = realpathSync(tmpdir())
    const scope = await mkdtemp(join(temporary, 'hachimi-project-policy-'))
    let ephemeral: string | undefined
    const cleanup = async () => {
      await Promise.all([rm(scope, { recursive: true, force: true }), observation && rmdir(join(reports, reportScope)).catch(() => undefined), ephemeral && rm(ephemeral, { recursive: true, force: true })])
    }
    try {
      const home = runHome ?? (ephemeral = await mkdtemp(join(temporary, 'hachimi-project-worker-')))
      await prepareWorkerHome(home, observation ? undefined : credentialHome)
      const report = join(reports, reportScope)
      await mkdir(report, { mode: 0o750 })
      if (await realpath(report) !== report) throw new Error('invalid_project_report_root')
      const allowed = options.ordinary ? [cwd] : directories.roots
      const personal = [userHome, effectiveHome]
      // Never treat '/' or a user's HOME as the project for a clean command.
      const sandboxRoots = clean ? [...new Set([workspace, cwd])].filter(path =>
        (allowedCwd === path || allowed.some(root => containsPath(root, path)))
        && !personal.some(base => {
          if (containsPath(path, base)) return true
          if (!containsPath(base, path) || path === workspace || path === allowedCwd) return false
          const top = relative(base, path).split(sep)[0]!
          return top.startsWith('.') || top === 'Library'
        })) : allowed
      const launchCwd = clean && !sandboxRoots.includes(cwd) ? sandboxRoots[0] : cwd
      if (!launchCwd) throw new Error('clean_project_unavailable')
      const effectiveHomeInRoots = sandboxRoots.some((root) => containsPath(root, effectiveHome))
        && !directories.protectedPaths.some((path) => containsPath(path, effectiveHome))
      const profile = join(scope, 'worker.sb')
      const policy = projectSeatbeltProfile({
        home, allowedCwd, executable, roots: clean ? sandboxRoots : [...sandboxRoots, ...writableRuntime],
        runtime: clean ? ['/opt/homebrew', '/usr/local'] : [...runtime, ...toolchain?.runtime ?? []],
        readOnlyRuntime: clean ? [] : readOnlyRuntime, keychains: clean ? undefined : toolchain?.keychains,
        readOnlyPaths: clean ? [] : readOnlyPaths, privateHomes: clean ? personal : undefined,
        protectedPaths: directories.protectedPaths.filter((path) => !projectPathAliases(reports).includes(path)),
        reports, report, deniedPorts: options.deniedPorts, cacheRoot: options.cacheRoot,
      })
      await writeFile(profile, policy, { flag: 'wx', mode: 0o400 })
      const processOptions = { ...options.base, cwd: launchCwd, executable, home, executorSocket: undefined,
        args: localMac ? [...seatbeltWorkerArgs, '--gemini-dir', join(home, '.gemini')] : seatbeltWorkerArgs,
        ...(localMac && effectiveHomeInRoots && { envHome: effectiveHome }),
        seatbeltProfile: profile, workerActivation: activation, projectWorker: true, projectEnvironment: toolchain && {
          ...toolchain.environment, ...((!effectiveHomeInRoots || !directories.roots.includes('/')) && { TMPDIR: home }),
        },
        localScope: { brokerPort: options.brokerPort, workspace, project: { cwd, reportScope, preparedReport: true, validate } },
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

  return { ...directories, workspace, defaultCwd, launch, async close() {} }
}

function projectToolchain(home: string) {
  const tools = toolHomeEnvironment(home, true)
  const paths = tools.PATH.split(delimiter)
  const environment = {
    ...tools,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL || join(home, '.gitconfig'),
    NPM_CONFIG_USERCONFIG: process.env.NPM_CONFIG_USERCONFIG || join(home, '.npmrc'),
    NPM_CONFIG_CACHE: process.env.NPM_CONFIG_CACHE || join(home, '.npm'),
    CARGO_HOME: process.env.CARGO_HOME || join(home, '.cargo'),
    RUSTUP_HOME: process.env.RUSTUP_HOME || join(home, '.rustup'),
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
