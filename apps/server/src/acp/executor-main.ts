import { createExecutorServer } from './executor-server.ts'
import { scopedWorkerArgs } from './scoped-executor.ts'
import { agyAcpArgs } from './process-launcher.ts'

const cwd = process.env.HACHIMI_WORKSPACE
const socketCount = Number(process.env.LISTEN_FDS)
const executable = process.env.HACHIMI_AGY
if (!cwd || !executable || Number(process.env.LISTEN_PID) !== process.pid || (socketCount !== 1 && socketCount !== 2)) {
  throw new Error('执行器必须由 systemd 套接字启动')
}

const options = { cwd, executable, args: agyAcpArgs }
const { server, close } = createExecutorServer(options)
const scoped = socketCount === 2 ? createExecutorServer({ ...options, args: scopedWorkerArgs }, true, Number(process.env.HACHIMI_BROKER_PORT ?? 18788)) : undefined
function stop() {
  close()
  scoped?.close()
}

process.once('SIGTERM', stop)
process.once('SIGINT', stop)
server.listen({ fd: 3 })
scoped?.server.listen({ fd: 4 })
