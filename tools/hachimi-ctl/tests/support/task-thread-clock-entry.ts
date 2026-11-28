import { readFileSync } from 'node:fs'

const path = process.env.HACHIMI_TEST_TASK_THREAD_CLOCK
const currentTime = Date.now
if (path) Date.now = () => currentTime() + Number(readFileSync(path, 'utf8'))
await import('../../../../apps/server/src/http/main.ts')
