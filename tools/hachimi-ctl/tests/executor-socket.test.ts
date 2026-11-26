import { once } from 'node:events'
import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { connectAcpClient } from '@hachimi/server/acp/client'
import { createExecutorServer } from '../../../apps/server/src/acp/executor-server.ts'
import { launchSocketExecutor, waitForExecutor } from '../../../apps/server/src/acp/executor-socket.ts'
import { createIsolation } from '../src/isolated-process.ts'

function isRunning(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false
    throw error
  }
}

it('drains the previous OS process when the gateway socket is lost before admitting a replacement', async () => {
  const isolation = await createIsolation()
  const path = join(isolation.root, 'acp.sock')
  const dumpPath = join(isolation.root, 'dump.json')
  const { server, close } = createExecutorServer({
    executable: isolation.executable, args: ['acp', '--sandbox'], cwd: isolation.workspace,
    environment: isolation.environment,
    fakeAgy: {
      scenarioPath: fileURLToPath(new URL('../fixtures/dot-stop.json', import.meta.url)),
      dumpPath, gateDir: isolation.gateDir,
    },
  })
  server.listen(path)
  await once(server, 'listening')
  const closed = once(server, 'close')
  try {
    await waitForExecutor(path)
    const old = await launchSocketExecutor(path)
    const client = connectAcpClient(old, {
      onUpdate: () => undefined, onPermission: async () => ({ outcome: 'cancelled' }),
    })
    try {
      await client.initialize()
      const { sessionId, modeId } = await client.newSession(isolation.workspace)
      expect(modeId).toBe('accept-edits')
      const prompt = client.prompt(sessionId, [{ type: 'text', text: '模拟执行期间网关失联' }]).catch(() => undefined)
      await expect.poll(() => access(join(isolation.gateDir, 'dot_hang.reached')).then(() => true, () => false), { timeout: 6000 }).toBe(true)
      const record: { pid: number } = JSON.parse((await readFile(dumpPath + '.prompts', 'utf8')).trim())
      expect(isRunning(record.pid)).toBe(true)
      old.stdin.destroy()
      await waitForExecutor(path)
      expect(isRunning(record.pid)).toBe(false)
      await prompt
    } finally {
      client.close()
      await old.stop()
    }
  } finally {
    close()
    await closed
    await isolation.cleanup()
  }
}, 15000)
