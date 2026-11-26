import { createIsolation, startIsolatedServer, validateLocalApnsUrl } from './isolated-process.ts'

const url = process.argv[2]
if (!url || process.argv.length !== 3) throw new Error('用法：pnpm --filter @hachimi/ctl start http://127.0.0.1:<port>')
const apns = validateLocalApnsUrl(url)
const isolation = await createIsolation()
try {
  const server = await startIsolatedServer(isolation, apns)
  const stop = () => { void server.stop() }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  console.log(JSON.stringify({ url: server.url, workspace: isolation.workspace }))
  await server.exited
} finally {
  await isolation.cleanup()
}
