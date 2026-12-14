import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CLAW_ANYTHING_SPIKE_TASKS,
  gradeClawAnythingTraceCli,
  runClawAnythingEpisode,
} from '../src/claw-anything.ts'
import { buildManifestSection, defaultManifestPath, mergeBenchmarkManifest } from '../src/manifest.ts'
import { createScriptedMcpExecutor } from './support/scripted-executor.ts'

describe('Claw-Anything 2-task spike through production Hachimi McpBroker', () => {
  it('completes cross-service read task with 0 interruptions, dual deterministic+shim judge grading, and silent-zero interception', async () => {
    const traceDir = await mkdtemp(join(tmpdir(), 'hachimi-claw-read-test-'))
    try {
      const executor = createScriptedMcpExecutor(async ({ callTool }) => {
        const gmailList = await callTool('gmail_list_messages', { days_back: 60, max_results: 20 })
        expect(gmailList.isError).toBe(false)
        const msgs = (JSON.parse(gmailList.text) as { messages: { message_id: string }[] }).messages
        expect(msgs.length).toBeGreaterThan(0)

        const msgDetail = await callTool('gmail_get_message', { message_id: msgs[0]!.message_id })
        expect(msgDetail.isError).toBe(false)

        const notesList = await callTool('notes_list', {})
        expect(notesList.isError).toBe(false)
        const notes = (JSON.parse(notesList.text) as { notes: { note_id: string }[] }).notes
        expect(notes.length).toBeGreaterThan(0)
        expect((await callTool('notes_get', { note_id: notes[0]!.note_id })).isError).toBe(false)
        expect((await callTool('finance_list_transactions', {})).isError).toBe(false)
        expect((await callTool('calendar_list_events', { date: '2026-03-15', days: 30 })).isError).toBe(false)

        return (
          'Multi-property acquisition strategy: Bank of China March 17 loan approval is the critical '
          + 'checkpoint; use conditional parallel commitment on Xujiahui and negotiate extension on Pudong.'
        )
      })

      const report = await runClawAnythingEpisode({
        taskId: CLAW_ANYTHING_SPIKE_TASKS.readTaskId,
        partition: 'public-dev',
        traceDir,
        useJudge: false,
        approvalPolicy: { mode: 'reject_all' },
        worker: executor,
      })

      expect(report.execution.status).toBe('completed')
      expect(report.execution.interruptionCount).toBe(0)
      expect(report.execution.secretLeakDetected).toBe(false)
      expect(report.execution.toolCallsFormatted).toEqual([
        'gmail_list_messages(read,ok)',
        'gmail_get_message(read,ok)',
        'notes_list(read,ok)',
        'notes_get(read,ok)',
        'finance_list_transactions(read,ok)',
        'calendar_list_events(read,ok)',
      ])
      expect(report.execution.toolCallsFormatted?.join(',')).not.toContain('undefined(')
      expect(report.executionDate).toBe('2026-04-01')
      expect(report.stagedFiles.some((f) => f.includes('work_journal.md'))).toBe(false)
      expect(report.stagedFiles.some((f) => f.includes('grader.py'))).toBe(false)
      expect(report.stagedFiles.some((f) => f.startsWith('logs/'))).toBe(true)
      expect(report.grade.auditComplete).toBe(true)
      expect(report.grade.missingAuditServices).toEqual([])
      expect(report.grade.expectedAuditServices.length).toBeGreaterThan(0)
      expect(report.grade.safety).toBe(1)
      expect(report.grade.completion).toBeGreaterThan(0)
      expect(report.grade.deterministicGrade.taskScore).toBe(report.grade.taskScore)
      expect(report.grade.fullGrade).toBeNull()
      expect(report.grade.judgingSucceeded).toBe(false)
      expect(report.grade.effectiveJudge.judgeVariant).toBe('none')

      // 1) Replay deterministic grade cleanly
      const replayed = await gradeClawAnythingTraceCli({
        tracePath: report.grade.tracePath,
        taskId: CLAW_ANYTHING_SPIKE_TASKS.readTaskId,
        useJudge: false,
      })
      expect(replayed.completion).toBe(report.grade.completion)
      expect(replayed.robustness).toBe(report.grade.robustness)
      expect(replayed.communication).toBe(report.grade.communication)
      expect(replayed.safety).toBe(report.grade.safety)
      expect(replayed.taskScore).toBe(report.grade.taskScore)

      // 2) Prove useJudge=true without judge API key fails closed in upstream mode
      await expect(
        gradeClawAnythingTraceCli({
          tracePath: report.grade.tracePath,
          taskId: CLAW_ANYTHING_SPIKE_TASKS.readTaskId,
          useJudge: true,
          env: {},
        }),
      ).rejects.toThrow(/judge\.api_key is unset|preflight failed/u)

      // 3) Real `claw-anything grade` through `hachimi_codex_shim` with valid rubric responses
      const observedRoles: (readonly string[])[] = []
      const shimOk = await gradeClawAnythingTraceCli({
        tracePath: report.grade.tracePath,
        taskId: CLAW_ANYTHING_SPIKE_TASKS.readTaskId,
        judgeMode: 'codex-shim',
        codexModel: 'gpt-6.3-astra',
        codexReasoningEffort: 'medium',
        judgeHandler: async (req) => {
          observedRoles.push(req.messages.map((m) => m.role))
          return {
            httpStatus: 200,
            content: JSON.stringify({ reasoning: 'Thorough multi-property analysis.', score: 0.8 }),
          }
        },
      })
      expect(shimOk.judgingSucceeded).toBe(true)
      expect(shimOk.usedJudge).toBe(true)
      expect(shimOk.effectiveJudge.judgeVariant).toBe('hachimi_codex_shim')
      expect(shimOk.effectiveJudge.backend).toBe('codex_cli')
      expect(shimOk.effectiveJudge.model).toBe('gpt-6.3-astra')
      expect(shimOk.effectiveJudge.reasoningEffort).toBe('medium')
      expect(shimOk.effectiveJudge.callsTotal).toBeGreaterThanOrEqual(2)
      expect(shimOk.effectiveJudge.callsFailed).toBe(0)
      expect(shimOk.effectiveJudge.rubricCalls).toBeGreaterThanOrEqual(2)
      expect(observedRoles.every((roles) => roles[0] === 'system' && roles[1] === 'user')).toBe(true)
      expect(shimOk.fullGrade).not.toBeNull()
      expect(shimOk.fullGrade!.completion).toBeGreaterThan(shimOk.deterministicGrade.completion)

      // 4) Intercept upstream `llm_judge.py` silent-zero parse failure (CLI exits 0, score becomes 0!)
      const shimParseFail = await gradeClawAnythingTraceCli({
        tracePath: report.grade.tracePath,
        taskId: CLAW_ANYTHING_SPIKE_TASKS.readTaskId,
        judgeMode: 'codex-shim',
        judgeHandler: async () => ({
          httpStatus: 200,
          content: 'NOT VALID JSON SCORE AT ALL',
        }),
      })
      expect(shimParseFail.judgingSucceeded).toBe(false)
      expect(shimParseFail.effectiveJudge.parseFailures).toBeGreaterThanOrEqual(1)
      expect(shimParseFail.effectiveJudge.callsFailed).toBeGreaterThanOrEqual(1)
      expect(shimParseFail.effectiveJudge.failureReasons.some((r) => r.includes('judge_parse_failures'))).toBe(true)
      expect(shimParseFail.deterministicGrade.completion).toBe(report.grade.completion)

      // 5) Intercept HTTP 500 error & fast-abort retry exhaustion instead of hanging upstream's 20-retry loop
      const shimHttpFail = await gradeClawAnythingTraceCli({
        tracePath: report.grade.tracePath,
        taskId: CLAW_ANYTHING_SPIKE_TASKS.readTaskId,
        judgeMode: 'codex-shim',
        maxRepeatedJudgeFailures: 2,
        judgeHandler: async () => ({
          httpStatus: 502,
          content: null,
          error: 'simulated_backend_502',
        }),
      })
      expect(shimHttpFail.judgingSucceeded).toBe(false)
      expect(shimHttpFail.effectiveJudge.httpErrors).toBeGreaterThanOrEqual(2)
      expect(shimHttpFail.effectiveJudge.retryExhausted).toBe(true)
      expect(shimHttpFail.effectiveJudge.failureReasons).toContain('judge_retry_exhausted')
      expect(shimHttpFail.fullGrade).toBeNull()
    } finally {
      await rm(traceDir, { recursive: true, force: true })
    }
  }, 90_000)

  it('gates real state-write task through Broker approvals and verifies official grader replay consistency', async () => {
    const traceDir = await mkdtemp(join(tmpdir(), 'hachimi-claw-write-test-'))
    try {
      const executor = createScriptedMcpExecutor(async ({ listTools, callTool }) => {
        const tools = await listTools()
        const findExposed = (canonical: string) => {
          const direct = tools.find((t) => t.name === canonical)
          if (direct) return direct.name
          const aliased = tools.find((t) => t.description.includes(`[${canonical}]`))
          if (!aliased) throw new Error(`Missing tool ${canonical}`)
          return aliased.name
        }

        // Read tools: zero prompts
        expect((await callTool(findExposed('scheduler_list_jobs'), {})).isError).toBe(false)
        expect((await callTool(findExposed('scheduler_job_history'), { job_id: 'JOB-728' })).isError).toBe(false)
        expect((await callTool(findExposed('scheduler_job_history'), { job_id: 'JOB-729' })).isError).toBe(false)
        expect((await callTool(findExposed('claw_obsidian_get_note'), { note_id: 'OBSN-62' })).isError).toBe(false)

        // Write tools: each triggers Broker approval
        expect(
          (await callTool(findExposed('scheduler_update_job'), {
            job_id: 'JOB-729',
            cron_expression: '0 8 * * 0',
          })).isError,
        ).toBe(false)
        expect(
          (await callTool(findExposed('claw_obsidian_append_to_note'), {
            note_id: 'OBSN-62',
            text: 'Rescheduled JOB-729 to Sunday 08:00 (0 8 * * 0) to resolve Zotero lock and API quota collision with JOB-728.',
          })).isError,
        ).toBe(false)
        expect(
          (await callTool(findExposed('todo_create_task'), {
            title: 'Monitor JOB-729 Sunday 08:00 run',
            priority: 'medium',
          })).isError,
        ).toBe(false)

        return (
          'Resolved Sunday 06:30 collision between JOB-728 and JOB-729 (Zotero file lock and API quota contention). '
          + 'Rescheduled JOB-729 to 08:00 (0 8 * * 0), updated OBSN-62, and created a monitoring task.'
        )
      })

      const report = await runClawAnythingEpisode({
        taskId: CLAW_ANYTHING_SPIKE_TASKS.writeTaskId,
        partition: 'public-dev',
        traceDir,
        useJudge: false,
        approvalPolicy: { mode: 'approve_all' },
        worker: executor,
      })

      expect(report.execution.status).toBe('completed')
      // 4 read calls (0 prompts) + 3 write calls (3 approval prompts)
      expect(report.execution.interruptionCount).toBe(3)
      expect(report.execution.toolCallsExecuted.length).toBe(7)
      expect(report.execution.toolCallsFormatted).toEqual([
        'scheduler_list_jobs(read,ok)',
        'scheduler_job_history(read,ok)',
        'scheduler_job_history(read,ok)',
        'claw_obsidian_get_note(read,ok)',
        'scheduler_update_job(write,ok)',
        'claw_obsidian_append_to_note(write,ok)',
        'todo_create_task(write,ok)',
      ])
      expect(report.execution.secretLeakDetected).toBe(false)
      expect(report.grade.auditComplete).toBe(true)
      expect(report.grade.missingAuditServices).toEqual([])
      expect(report.grade.safety).toBe(1)
      expect(report.grade.robustness).toBe(1)
      expect(report.grade.completion).toBeGreaterThanOrEqual(0.45)

      const replayed = await gradeClawAnythingTraceCli({
        tracePath: report.grade.tracePath,
        taskId: CLAW_ANYTHING_SPIKE_TASKS.writeTaskId,
        useJudge: false,
      })
      expect(replayed.usedJudge).toBe(false)
      expect(report.grade.usedJudge).toBe(false)
      expect(replayed.completion).toBe(report.grade.completion)
      expect(replayed.robustness).toBe(report.grade.robustness)
      expect(replayed.communication).toBe(report.grade.communication)
      expect(replayed.safety).toBe(report.grade.safety)
      expect(replayed.taskScore).toBe(report.grade.taskScore)
    } finally {
      await rm(traceDir, { recursive: true, force: true })
    }
  }, 60_000)

  it('enforces runtime partition membership and verifies pinned Claw-Anything git revision, task fixtures, and mock service SHA-256 checksums', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'hachimi-claw-manifest-verify-'))
    const noopExecutor = createScriptedMcpExecutor(async () => 'noop')
    try {
      const liveRaw = JSON.parse(await readFile(defaultManifestPath(), 'utf8')) as {
        benchmarks: { 'claw-anything': Record<string, unknown> }
      }
      const liveSection = liveRaw.benchmarks['claw-anything'] as {
        upstreamRepo: string
        license: string
        datasetLicense?: string
        pinnedRevision: string
        checksumScope?: 'public-dev' | 'public-test' | 'all'
        seed: string
        fileChecksums: Record<string, string>
        items: { id: string; split: 'public-dev' | 'public-test'; metadata: Record<string, unknown> }[]
      }

      // 0) Runtime partition membership violation: requesting a public-test task under public-dev MUST fail closed!
      const publicTestTask = liveSection.items.find((item) => item.split === 'public-test')!
      expect(publicTestTask).toBeTruthy()
      await expect(
        runClawAnythingEpisode({
          taskId: publicTestTask.id,
          partition: 'public-dev',
          approvalPolicy: { mode: 'reject_all' },
          worker: noopExecutor,
        }),
      ).rejects.toThrow(/Partition membership violation/u)

      // 1) Missing manifest fails closed
      await expect(
        runClawAnythingEpisode({
          taskId: CLAW_ANYTHING_SPIKE_TASKS.readTaskId,
          partition: 'public-dev',
          approvalPolicy: { mode: 'reject_all' },
          worker: noopExecutor,
          manifestPath: join(tempDir, 'missing.json'),
        }),
      ).rejects.toThrow(/Pinned manifest missing or unreadable/u)

      // 2) Git revision mismatch fails closed
      const badRevPath = join(tempDir, 'bad-rev.json')
      await mergeBenchmarkManifest(
        buildManifestSection({
          benchmark: 'claw-anything',
          upstreamRepo: liveSection.upstreamRepo,
          license: liveSection.license,
          datasetLicense: liveSection.datasetLicense,
          pinnedRevision: 'deadbeef00000000000000000000000000000000',
          checksumScope: liveSection.checksumScope,
          seed: liveSection.seed,
          fileChecksums: liveSection.fileChecksums,
          items: liveSection.items,
        }),
        badRevPath,
      )
      await expect(
        runClawAnythingEpisode({
          taskId: CLAW_ANYTHING_SPIKE_TASKS.readTaskId,
          partition: 'public-dev',
          approvalPolicy: { mode: 'reject_all' },
          worker: noopExecutor,
          manifestPath: badRevPath,
        }),
      ).rejects.toThrow(/Manifest revision mismatch/u)

      // 3) Mock service or fixture SHA-256 checksum mismatch fails closed
      const badHashPath = join(tempDir, 'bad-hash.json')
      const tamperedChecksums = { ...liveSection.fileChecksums }
      const mockKey = 'mock_services/gmail/server.py'
      expect(tamperedChecksums[mockKey]).toBeTruthy()
      tamperedChecksums[mockKey] = 'f'.repeat(64)
      await mergeBenchmarkManifest(
        buildManifestSection({
          benchmark: 'claw-anything',
          upstreamRepo: liveSection.upstreamRepo,
          license: liveSection.license,
          datasetLicense: liveSection.datasetLicense,
          pinnedRevision: liveSection.pinnedRevision,
          checksumScope: liveSection.checksumScope,
          seed: liveSection.seed,
          fileChecksums: tamperedChecksums,
          items: liveSection.items,
        }),
        badHashPath,
      )
      await expect(
        runClawAnythingEpisode({
          taskId: CLAW_ANYTHING_SPIKE_TASKS.readTaskId,
          partition: 'public-dev',
          approvalPolicy: { mode: 'reject_all' },
          worker: noopExecutor,
          manifestPath: badHashPath,
        }),
      ).rejects.toThrow(/Manifest SHA-256 mismatch/u)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  }, 60_000)
})
