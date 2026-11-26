import { createIsolation, startIsolatedServer, validateLocalApnsUrl } from './isolated-process.ts'

const url = process.argv[2]
if (!url || process.argv.length !== 3) throw new Error('用法：pnpm --filter @hachimi/ctl start http://127.0.0.1:<port>')
const apns = validateLocalApnsUrl(url)
const isolation = await createIsolation()
try {
  const { HACHIMI_AUTH_TOKEN, HACHIMI_TEST_GATE_DIR, FAKE_AGY_SCENARIO, FAKE_AGY_DUMP, FAKE_AGY_GATE_DIR } = process.env
  const server = await startIsolatedServer(isolation, apns, {
    authToken: HACHIMI_AUTH_TOKEN,
    gateDir: HACHIMI_TEST_GATE_DIR,
    fakeAgy: FAKE_AGY_SCENARIO && FAKE_AGY_DUMP
      ? { scenarioPath: FAKE_AGY_SCENARIO, dumpPath: FAKE_AGY_DUMP, gateDir: FAKE_AGY_GATE_DIR }
      : undefined,
  })
  const stop = () => { void server.stop() }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  console.log(JSON.stringify({ url: server.url, workspace: isolation.workspace }))
  await server.exited
} finally {
  await isolation.cleanup()
}
