import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openDatabase } from '../../../apps/server/src/db/database.ts'
import { readRouterDecision } from '../../../apps/server/src/db/router-decisions.ts'
import { createGateway, gatewayOptions } from '../../../apps/server/src/services/gateway.ts'
import type { RouterPlatform } from '../../../apps/server/src/services/gateway-router.ts'
import { runIsolatedCommand } from './isolated-process.ts'

const goldenPreference = 'Please remember that I prefer tab-separated files when exporting weekly budget summaries.'
const goldenDispatch = 'Golden path worker receipt'
const goldenProject = 'Golden path adjacent worktree'
const goldenNodeScript = "const fs = require('node:fs'); fs.writeFileSync('smoke-node.txt', process.version + '\\n' + fs.readFileSync('project.txt', 'utf8'))"

async function git(cwd: string, signal: AbortSignal, ...args: string[]) {
  const result = await runIsolatedCommand('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args], {
    cwd, signal, env: { PATH: process.env.PATH, LANG: 'C', HOME: homedir(), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
  })
  if (result.exitCode !== 0) throw new Error('Golden path Git fixture failed')
  return result.output
}

async function waitFor<T>(signal: AbortSignal, read: () => T | undefined) {
  for (;;) {
    signal.throwIfAborted()
    const value = read()
    if (value !== undefined) return value
    await delay(100, undefined, { signal })
  }
}

export async function smokeGoldenPath(options: {
  directory: string; workspace: string; executable: string; sourceHome?: string; signal: AbortSignal
}, verified: (field: 'modelTierChannelVerified' | 'adjacentWorktreeVerified' | 'memoryDistillationVerified') => void) {
  const { workspace, executable, sourceHome, signal } = options
  const directory = await realpath(options.directory)
  const scratch = await mkdtemp(join(await realpath(workspace), '.agy-project-smoke-'))
  const repo = join(scratch, 'project')
  const adjacent = join(scratch, 'smoke-wt')
  const marker = randomUUID()
  const branch = 'smoke/' + marker.slice(0, 8)
  const path = join(directory, 'gateway.sqlite')
  const launchWorkspace = join(directory, 'workspace')
  const calls: { name: string; turnId: string }[] = []
  const models = new Map<string, string>()
  const routerDiagnostics: Pick<RouterPlatform, 'observe' | 'onNegotiated'> = {
    observe(event) {
      if (event.method === 'tools/call' && event.ok) calls.push(event)
    },
    onNegotiated({ tier, mode, model }) {
      if (model) models.set(tier + '/' + mode, model)
    },
  }
  try {
    await Promise.all([mkdir(repo), mkdir(launchWorkspace)])
    await writeFile(join(repo, 'project.txt'), marker)
    await git(repo, signal, 'init', '-b', 'main')
    await git(repo, signal, 'add', 'project.txt')
    await git(repo, signal, '-c', 'user.name=Hachimi Smoke', '-c', 'user.email=smoke@example.test', 'commit', '-m', 'Smoke fixture')
    const settings = gatewayOptions({
      ...process.env,
      HACHIMI_DATABASE: path,
      HACHIMI_DATA_DIR: directory,
      HACHIMI_AUTH_TOKEN: randomBytes(32).toString('hex'),
      HACHIMI_WORKSPACE: launchWorkspace,
      HACHIMI_AGY: executable,
      HACHIMI_AGY_HOME: sourceHome,
      HACHIMI_LOCAL_MODE: process.platform === 'darwin' ? '1' : undefined,
      HACHIMI_PROJECT_ROOTS: process.env.HACHIMI_PROJECT_ROOTS ?? (process.platform === 'linux' ? workspace : undefined),
      HACHIMI_VAULT_KEYS_PATH: undefined,
      HACHIMI_VAULT_OPS_TOKEN: undefined,
    })
    const gateway = await createGateway({ ...settings, routerDiagnostics })
    try {
      if (!gateway.workbench.capabilities().routerModelCoordinationEnabled) throw new Error('Golden path Router is not ready')
      using db = openDatabase(path)
      const facts = db.prepare("SELECT content FROM memory_items WHERE status='active' AND category='preference'")
      const hasPreference = () => facts.all().some(({ content }) => typeof content === 'string'
        && /\b(?:tab[- ]separated|tsv)\b/iu.test(content) && /budget/iu.test(content))
      if (hasPreference()) throw new Error('Golden path preference was already present')
      const preference = gateway.workbench.post({ localId: randomUUID(), text: goldenPreference })
      await waitFor(signal, () => db.prepare("SELECT 1 FROM turns WHERE id=? AND execution_status='completed'").get(preference.turn!.id) ? true : undefined)
      await gateway.workbench.consolidateMemory()
      await waitFor(signal, () => hasPreference() || undefined)
      verified('memoryDistillationVerified')

      const routed = gateway.workbench.post({ localId: randomUUID(), text: [
        'Golden path coordination check. First call list_workers (or read_task_thread if an existing thread is available).',
        'After receiving its result, in this same turn call dispatch_worker with dispatchKey "golden-smoke", title "Smoke receipt",',
        'and instruction "' + goldenDispatch + ': reply with ready." Then finish the turn.',
      ].join('\n') }).turn
      if (routed?.source !== 'router') throw new Error('Golden path coordination was not routed')
      await waitFor(signal, () => {
        const turnCalls = calls.filter((call) => call.turnId === routed.id)
        const read = turnCalls.findIndex(({ name }) => name === 'list_workers' || name === 'read_task_thread')
        const dispatch = turnCalls.findIndex(({ name }) => name === 'dispatch_worker')
        const decision = readRouterDecision(db, routed.id)
        return read >= 0 && dispatch > read && decision?.committed_action === 'dispatch_worker' ? true : undefined
      })
      const hydrogen = models.get('hydrogen/zero_tool')
      const neon = models.get('neon/zero_tool')
      const coord = models.get('neon/coord')
      const neonFamily = /(?:neon|pro|carbon)/iu
      if (!hydrogen || !/(?:hydrogen|flash|lite)/iu.test(hydrogen)
        || !neon || !neonFamily.test(neon) || hydrogen === neon || !coord || hydrogen === coord
        || (!neonFamily.test(coord) && coord !== settings.routerModelPreference)) {
        throw new Error('Golden path model tiers were not negotiated')
      }
      verified('modelTierChannelVerified')

      const created = gateway.taskThreads.create({
        localId: randomUUID(), title: 'Smoke Git worktree', cwd: repo,
        text: [
          goldenProject + '. In the current repository, use the sandboxed terminal to run Git and Node.',
          'Run `git -c core.hooksPath=/dev/null worktree add -b ' + branch + ' ../smoke-wt`.',
          'Then run Node with this JavaScript from the new worktree: ' + goldenNodeScript,
          'Finally, use list_dir with the absolute Path ' + adjacent + ' to inspect the new worktree. Reply briefly.',
        ].join('\n'),
      })
      const thread = created.taskThread
      if (thread.cwd !== repo || thread.branchLabel !== 'main') throw new Error('Golden path initial Git branch did not match')
      if (!created.turn) throw new Error('Golden path project turn was not admitted')
      await waitFor(signal, () => {
        const state = gateway.taskThreads.bootstrap(thread.sessionId, 10, 10)
        if (state.pendingPermissions.length || ['failed', 'interrupted_unknown'].includes(state.taskThread.status)) {
          throw new Error('Golden path project task failed or requested permission')
        }
        if (state.taskThread.status === 'completed') {
          if (state.taskThread.cwd === adjacent && state.taskThread.branchLabel === branch) return true
          throw new Error('Golden path worktree cwd/branch mismatch: ' + state.taskThread.cwd + ' (' + state.taskThread.branchLabel + ')')
        }
        return undefined
      })
      const receipt = await readFile(join(adjacent, 'smoke-node.txt'), 'utf8')
      const linked = await git(repo, signal, 'worktree', 'list', '--porcelain')
      if (!/^v\d+\.\d+\.\d+\n/u.test(receipt) || receipt.split('\n')[1] !== marker
        || !linked.split('\n\n').some((record) => record.startsWith('worktree ' + adjacent + '\n') && record.endsWith('\nbranch refs/heads/' + branch))) {
        throw new Error('Golden path Git worktree or Node receipt did not match')
      }
      verified('adjacentWorktreeVerified')
    } finally {
      await gateway.close()
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
