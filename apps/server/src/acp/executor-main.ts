import { createExecutorServer } from './executor-server.ts'

const cwd = process.env.HACHIMI_WORKSPACE
const executable = process.env.HACHIMI_AGY
if (!cwd || !executable || Number(process.env.LISTEN_PID) !== process.pid || process.env.LISTEN_FDS !== '1') {
  throw new Error('执行器必须由 systemd 套接字启动')
}

const options = { cwd, executable, args: ['acp', '--mode', 'auto'] }
const { server, close } = createExecutorServer(options)
process.once('SIGTERM', close)
process.once('SIGINT', close)
server.listen({ fd: 3 })
