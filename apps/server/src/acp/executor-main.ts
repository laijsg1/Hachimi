import { createSessionCache, prepareSessionCacheRoot } from './session-cache-home.ts'
import { readWorkbenchPromptBody } from './local-profile.ts'
import { createAuthExecutor } from './auth-executor.ts'
import { createAuthSocket } from './auth-socket.ts'
import { assertLinuxIsolationReady } from './linux-isolation.ts'
import {
  linuxProjectExecutor, linuxWorkerCache, linuxWorkerLauncher, linuxWorkspaceLauncher,
} from './linux-project-executor.ts'
import { createExecutorServer } from './executor-server.ts'
import { defaultScopedBrokerPort, scopedWorkerArgs } from './scoped-executor.ts'
import { agyAcpArgs } from './process-launcher.ts'
import { syncVpsRouterToken } from './router-credentials.ts'

const cwd = process.env.HACHIMI_WORKSPACE
const socketCount = Number(process.env.LISTEN_FDS)
const executable = process.env.HACHIMI_AGY
if (!cwd || !executable || Number(process.env.LISTEN_PID) !== process.pid || ![1, 2, 3, 4].includes(socketCount)) {
  throw new Error('执行器必须由 systemd 套接字启动')
}

const backend = await assertLinuxIsolationReady('executor', ['/var/lib/hachimi/gateway', '/etc/hachimi/gateway'], cwd)
const credentialHome = '/var/lib/hachimi/agent'
const options = { cwd, executable, args: agyAcpArgs }
const workerBase = { ...options, home: credentialHome }
const prepareWorker = backend === 'bwrap-systemd' ? linuxWorkspaceLauncher(workerBase) : undefined
const { server, close } = createExecutorServer(options, false, undefined, undefined, undefined, prepareWorker)
const port = Number(process.env.HACHIMI_BROKER_PORT ?? defaultScopedBrokerPort)
const cache = socketCount >= 2 ? createSessionCache(await prepareSessionCacheRoot('/run/hachimi-worker-cache', 'worker')) : undefined
await cache?.purge()
const workerPrompt = cache && await readWorkbenchPromptBody()
const cacheBoundary = cache && workerPrompt ? linuxWorkerCache(linuxWorkerLauncher(workerBase), cache, credentialHome, workerPrompt, 'scoped') : undefined
const scoped = socketCount >= 2 ? createExecutorServer({ ...options, args: scopedWorkerArgs },
  true, port, undefined, cacheBoundary) : undefined
const auth = socketCount >= 3 ? createAuthSocket(createAuthExecutor(options, {
  syncRouterToken: (signedIn) => syncVpsRouterToken('/var/lib/hachimi/agent', signedIn),
})) : undefined

const launchProject = socketCount === 4 && linuxWorkerLauncher(workerBase, process.env.HACHIMI_PROJECT_ROOTS, process.env.HACHIMI_PROJECT_RUNTIME)
const projects = launchProject && cache && workerPrompt ? createExecutorServer(options, true, port,
  linuxProjectExecutor(launchProject),
  linuxWorkerCache(launchProject, cache, credentialHome, workerPrompt, 'project')) : undefined

function stop() {
  close()
  scoped?.close()
  projects?.close()
  void auth?.close().catch(() => { process.exitCode = 1 })
}

process.once('SIGTERM', stop)
process.once('SIGINT', stop)
server.listen({ fd: 3 })
scoped?.server.listen({ fd: 4 })
auth?.server.listen({ fd: 5 })
projects?.server.listen({ fd: 6 })
