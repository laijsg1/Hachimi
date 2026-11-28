import { createAuthExecutor } from './auth-executor.ts'
import { createAuthSocket } from './auth-socket.ts'
import { createExecutorServer } from './executor-server.ts'
import { defaultScopedBrokerPort, scopedWorkerArgs } from './scoped-executor.ts'
import { agyAcpArgs } from './process-launcher.ts'
import { syncVpsRouterToken } from './router-credentials.ts'

const cwd = process.env.HACHIMI_WORKSPACE
const socketCount = Number(process.env.LISTEN_FDS)
const executable = process.env.HACHIMI_AGY
if (!cwd || !executable || Number(process.env.LISTEN_PID) !== process.pid || ![1, 2, 3].includes(socketCount)) {
  throw new Error('执行器必须由 systemd 套接字启动')
}

const options = { cwd, executable, args: agyAcpArgs }
const { server, close } = createExecutorServer(options)
const scoped = socketCount >= 2 ? createExecutorServer({ ...options, args: scopedWorkerArgs, home: '/var/lib/hachimi/workbench-home' }, true, Number(process.env.HACHIMI_BROKER_PORT ?? defaultScopedBrokerPort)) : undefined
const auth = socketCount === 3 ? createAuthSocket(createAuthExecutor(options, {
  syncRouterToken: (signedIn) => syncVpsRouterToken('/var/lib/hachimi/agent', signedIn),
})) : undefined

function stop() {
  close()
  scoped?.close()
  void auth?.close().catch(() => { process.exitCode = 1 })
}

process.once('SIGTERM', stop)
process.once('SIGINT', stop)
server.listen({ fd: 3 })
scoped?.server.listen({ fd: 4 })
auth?.server.listen({ fd: 5 })
