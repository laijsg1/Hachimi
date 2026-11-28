import { constants, realpathSync } from 'node:fs'
import { waitForExecutor } from './executor-socket.ts'
import { access, chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { copyRouterToken, agyCliDir, routerTokenName } from './router-credentials.ts'
import { launchAcpProcess } from './process-launcher.ts'
import type { LaunchOptions } from './process-launcher.ts'
import { containsPath, projectDirectories, projectRoots } from './project-directories.ts'
import { canonicalRuntime, projectSeatbeltProfile } from './project-seatbelt.ts'
import { scopedWorkerArgs } from './scoped-executor.ts'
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
}) {
  if (!options.verified || (process.platform !== 'darwin' && !options.remoteSocket)) return
  const workspace = realpathSync(options.base.cwd)
  const reports = join(workspace, 'reports')
  const directories = projectDirectories(projectRoots(workspace, options.roots), [...options.protectedPaths, reports])
  await mkdir(reports, { recursive: true, mode: 0o750 })
  if (realpathSync(reports) !== reports) throw new Error('invalid_project_report_root')
  if (options.remoteSocket) {
    await waitForExecutor(options.remoteSocket)
    return {
      ...directories, workspace,
      async launch(turn: ProjectTurn) {
        directories.directory(turn.cwd)
        return { options: { ...options.base, executorSocket: options.remoteSocket, projectSocketScope: turn }, async cleanup() {} }
      },
    }
  }

  await access(seatbelt, constants.X_OK)
  const executable = realpathSync(options.base.executable)
  const hook = realpathSync(fileURLToPath(workbenchGate))
  const profileFile = realpathSync(fileURLToPath(workbenchProfile))
  const runtime = canonicalRuntime([process.execPath, hook, profileFile, ...(options.runtime?.split(delimiter).filter(Boolean) ?? [])])
  const writableRuntime = canonicalRuntime(options.writableRuntime ?? [])
  const overlapsProtected = (path: string) => directories.protectedPaths.some((entry) => containsPath(path, entry) || containsPath(entry, path))
  if ([...runtime, ...writableRuntime, executable].some(overlapsProtected)) throw new Error('invalid_project_runtime')
  const tokenSource = options.credentialHome && join(agyCliDir(realpathSync(options.credentialHome)), routerTokenName)

  const launch: ProjectLaunch = async ({ cwd, reportScope }) => {
    const directory = directories.directory(cwd)
    if (directory.cwd !== cwd || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(reportScope)) {
      throw new Error('invalid_project_worker_scope')
    }
    const home = await mkdtemp(join(realpathSync(tmpdir()), 'hachimi-project-worker-'))
    const cleanup = () => rm(home, { recursive: true, force: true })
    try {
      const agents = join(home, '.gemini', 'config', 'agents')
      const cli = agyCliDir(home)
      const gateConfig = join(home, '.gemini', 'config', 'hooks.json')
      const profile = join(home, 'worker.sb')
      await Promise.all([mkdir(agents, { recursive: true, mode: 0o700 }), mkdir(cli, { recursive: true, mode: 0o700 })])
      await copyFile(profileFile, join(agents, 'hachimi-workbench.md'))
      if (tokenSource) await copyRouterToken(tokenSource, join(cli, routerTokenName), 0o400).catch((error: unknown) => {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
      })
      const policy = projectSeatbeltProfile({
        home, executable, roots: [...directories.roots, ...writableRuntime], runtime,
        protectedPaths: directories.protectedPaths.filter((path) => path !== reports), reports, report: join(reports, reportScope), deniedPorts: options.deniedPorts,
      })
      await Promise.all([
        chmod(home, 0o700),
        writeFile(gateConfig, toolHooksConfig(realpathSync(process.execPath), hook), { flag: 'wx', mode: 0o400 }),
        writeFile(join(cli, 'settings.json'), '{"toolPermission":"proceed-in-sandbox"}\n', { flag: 'wx', mode: 0o400 }),
        writeFile(profile, policy, { flag: 'wx', mode: 0o400 }),
      ])
      const processOptions = { ...options.base, cwd, executable, args: scopedWorkerArgs, home, executorSocket: undefined,
        seatbeltProfile: profile, projectWorker: true,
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

  return { ...directories, workspace, launch }
}
