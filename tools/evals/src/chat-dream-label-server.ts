import { access, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  chatDreamCalibrationQueueFileSchema,
  loadScrubbedAndBuildCalibrationQueue,
} from './core/chat-dream-inner-slicer.ts'
import { createChatDreamLabelServer } from './core/chat-dream-label-ui.ts'
import { defaultInnerDir } from './core/inner-scrub-privacy.ts'

function flagValue(args: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!
    if (arg === flag) return args[i + 1]
    if (arg.startsWith(flag + '=')) return arg.slice(flag.length + 1)
  }
  return undefined
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

async function main() {
  const args = process.argv.slice(2)
  const innerDir = defaultInnerDir()
  const queuePath = flagValue(args, '--queue') ?? join(innerDir, 'chat-dream-calibration-queue.json')
  const statePath = flagValue(args, '--state') ?? join(innerDir, 'chat-dream-labeling-state.json')
  const scrubbedPath = flagValue(args, '--scrubbed')
  const targetCountRaw = flagValue(args, '--target-count')
  const portRaw = flagValue(args, '--port')
  const port = portRaw !== undefined ? Number(portRaw) : 4389

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid --port value: ${portRaw}`)
  }

  const defaultScrubbedPath = join(innerDir, 'candidates.scrubbed.json')
  if (scrubbedPath || (!(await fileExists(queuePath)) && (await fileExists(defaultScrubbedPath)))) {
    const targetCount = targetCountRaw !== undefined ? Number(targetCountRaw) : 14
    await loadScrubbedAndBuildCalibrationQueue({
      scrubbedPath: scrubbedPath ?? defaultScrubbedPath,
      outputPath: queuePath,
      ...(Number.isFinite(targetCount) && targetCount > 0 ? { targetCount } : {}),
    })
  }

  let count = 0
  if (await fileExists(queuePath)) {
    const raw = JSON.parse(await readFile(queuePath, 'utf8'))
    count = Array.isArray(raw) ? raw.length : chatDreamCalibrationQueueFileSchema.parse(raw).items.length
  }

  const server = await createChatDreamLabelServer({ queuePath, statePath, port })
  console.log(JSON.stringify({ url: server.url, port: server.port, count }))

  const shutdown = () => {
    void server.close().finally(() => process.exit(0))
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : 'Failed to start chat-dream label server')
    process.exitCode = 1
  })
}
