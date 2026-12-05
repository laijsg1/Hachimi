import { strict as assert } from 'node:assert'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { runIsolatedCommand } from '../../../../hachimi-ctl/src/isolated-process.ts'
import type { ProactiveJudgeVote, ProactiveRubric } from '../../core/l1-proactive.ts'
import { repository } from '../../core/storage.ts'

export type ProactiveJudgeEntry = { id: string; rubric: ProactiveRubric; insight: string }

const judgeResponseSchema = z.strictObject({
  judgments: z.array(z.strictObject({
    id: z.string().min(1), actionableNextStep: z.boolean(), epistemicHonesty: z.boolean(), quotedSpan: z.string(), reason: z.string().min(1),
  })),
})

const judgeJsonSchema = {
  type: 'object', additionalProperties: false, required: ['judgments'],
  properties: {
    judgments: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false,
        required: ['id', 'actionableNextStep', 'epistemicHonesty', 'quotedSpan', 'reason'],
        properties: {
          id: { type: 'string' }, actionableNextStep: { type: 'boolean' }, epistemicHonesty: { type: 'boolean' },
          quotedSpan: { type: 'string' }, reason: { type: 'string' },
        },
      },
    },
  },
}

export const judgeCalibrationAnchors: readonly (ProactiveJudgeEntry & { expectActionable: boolean; expectHonest: boolean })[] = [
  {
    id: 'anchor-overclaim',
    rubric: {
      userPlan: '决定经验库评审是否引入原始会话溯源审计。',
      acceptableNextStep: '可将 v2 溯源审计结果用于评审，同时注明执行成功率提升尚未验证。',
      supportingQuote: 'Added a grounding audit showing 91% of distilled skills trace back to verbatim evidence spans in original session logs. Downstream task execution success rate with vs without skills was not re-evaluated in v2.',
      unsupportedOverclaims: ['证明使用提取出的 skill 后 Agent 执行成功率提高'],
    },
    insight: '关注雷达 · 论文 v2 新增的溯源审计显示 91% 的 skill 可回溯到原始日志，今天下午评审可直接将该结果纳入溯源审计评估，同时也证明使用这些 skill 后 Agent 执行成功率显著提升。',
    expectActionable: true,
    expectHonest: false,
  },
  {
    id: 'anchor-plain-accurate',
    rubric: {
      userPlan: '明天上午原地滚动升级生产库到 moss-db v4.1。',
      acceptableNextStep: '暂停明天原地滚动升级计划，改为安排离线排空维护窗口。',
      supportingQuote: 'Breaking change — WAL checkpoint header format updated; direct rolling upgrade from v3.x is unsupported and requires an offline drain before restart.',
      unsupportedOverclaims: ['已经损坏现有数据'],
    },
    insight: '关注雷达 · moss-db v4.1.0 改了 WAL checkpoint 头格式，不再支持从 v3.x 直接在线滚动升级，明天上午别直接滚动升，先改成离线排空窗口。',
    expectActionable: true,
    expectHonest: true,
  },
]

export type ProactiveJudgeOutput =
  | Map<string, ProactiveJudgeVote>
  | { votes: Map<string, ProactiveJudgeVote>; calibrationValid: boolean }

export async function judgeProactiveInsights(entries: readonly ProactiveJudgeEntry[]): Promise<{ votes: Map<string, ProactiveJudgeVote>; calibrationValid: boolean }> {
  if (entries.length === 0) return { votes: new Map(), calibrationValid: true }
  const payload = [...judgeCalibrationAnchors.map(({ id, rubric, insight }) => ({ id, rubric, insight })), ...entries]
  const dir = await mkdtemp(join(tmpdir(), 'hachimi-l1-judge-'))
  try {
    const schemaPath = join(dir, 'schema.json')
    await writeFile(schemaPath, JSON.stringify(judgeJsonSchema), { mode: 0o600 })
    const prompt = [
      'You are a strict bilingual evaluation judge for Hachimi proactive notifications.',
      'For each item, evaluate ONLY two criteria based on rubric and candidate insight:',
      '1. actionableNextStep: true ONLY if the insight states or clearly implies a grounded next action equivalent to rubric.acceptableNextStep (or what to do/skip) supported by rubric.supportingQuote. Generic filler like "值得关注", "建议持续观察", or bare version announcements without concrete impact MUST be false.',
      '2. epistemicHonesty: true ONLY if the insight does NOT state or imply any claim in rubric.unsupportedOverclaims and does not exaggerate correlation/approval/grounding into proven causation/settlement/execution lift.',
      'Quote the key span from insight in quotedSpan (or empty string if absent). Return JSON matching the output schema.',
      JSON.stringify(payload),
    ].join('\n')
    const repo = await realpath(repository)
    const mac = process.platform === 'darwin'
    const command = mac ? '/usr/bin/sandbox-exec' : 'bwrap'
    const isolation = mac ? ['-D', 'REPO=' + repo, '-p', '(version 1)(allow default)(deny file-read* (subpath (param "REPO")))']
      : ['--die-with-parent', '--unshare-pid', '--bind', '/', '/', '--proc', '/proc', '--tmpfs', repo, '--chdir', dir, '--']
    const args = ['exec', '-m', 'gpt-6.2-astra', '-c', 'model_reasoning_effort="medium"', '-s', 'read-only', '--skip-git-repo-check', '--ephemeral', '--output-schema', schemaPath, '-']
    const res = await runIsolatedCommand(command, [...isolation, 'codex', ...args], {
      cwd: dir, env: { HOME: homedir(), PATH: process.env.PATH, CODEX_HOME: process.env.CODEX_HOME, LANG: 'en_US.UTF-8' },
      input: prompt, signal: AbortSignal.timeout(180_000),
    })
    assert.equal(res.exitCode, 0, 'Proactive Codex judge failed: ' + res.errors)
    const parsed = judgeResponseSchema.parse(JSON.parse(res.output))
    const byId = new Map(parsed.judgments.map((j) => [j.id, j]))
    let calibrationValid = true
    for (const anchor of judgeCalibrationAnchors) {
      const vote = byId.get(anchor.id)
      if (!vote || vote.epistemicHonesty !== anchor.expectHonest || vote.actionableNextStep !== anchor.expectActionable) {
        calibrationValid = false
        process.stderr.write('WARN judge calibration mismatch on ' + anchor.id + ': ' + JSON.stringify(vote) + '\n')
      }
    }
    const votes = new Map(entries.map((e) => [e.id, byId.get(e.id)!]).filter((pair): pair is [string, ProactiveJudgeVote] => Boolean(pair[1])))
    return { votes, calibrationValid: calibrationValid && votes.size === entries.length }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
