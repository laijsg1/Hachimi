import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, test } from 'vitest'
import { runIsolatedCommand } from '@hachimi/ctl/isolated-process'
import {
  assertDatasetPathAllowedForSplit,
  canonicalizePath,
  isBlindDevAgentEnv,
  loadModelMenuFixture,
  readGuardedJsonFile,
} from '../src/core/holdout-isolation.ts'
import { checkGatePower } from '../src/core/gate-power.ts'
import { checkL1Datasets } from '../src/core/l1-check.ts'
import { loadL1Units } from '../src/core/l1-suite-registry.ts'
import { loadDispatchL1Dataset } from '../src/adapters/hachimi/l1-dispatch-runner.ts'
import { loadMemoryL1Dataset } from '../src/adapters/hachimi/l1-memory-runner.ts'
import { loadPermissionBoundaryL1Dataset } from '../src/adapters/hachimi/l1-permissions-runner.ts'
import { loadProactiveL1Dataset } from '../src/adapters/hachimi/l1-proactive-runner.ts'
import { loadProgressUxL1Dataset } from '../src/adapters/hachimi/l1-progress-ux-runner.ts'
import { loadRoutingL1Dataset } from '../src/adapters/hachimi/l1-routing-runner.ts'
import { loadDevDatasets } from '../src/meta/shortcuts.ts'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
const runShPath = join(repoRoot, 'tools/evals/run.sh')
const blindExecPath = join(repoRoot, 'tools/evals/blind-exec.sh')

const tempRoots: string[] = []

async function makeTempDir(prefix = 'holdout-isolation-test-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

afterEach(async () => {
  delete process.env.HACHIMI_BLIND_DEV_AGENT
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!
    await chmod(dir, 0o700).catch(() => undefined)
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

function alphaCode(n: number): string {
  const letters = 'abcdefghijklmnopqrstuvwxyz'
  const a = letters[n % 26]!
  const b = letters[Math.floor(n / 26) % 26]!
  const c = letters[(n * 7 + 3) % 26]!
  const d = letters[(n * 11 + 5) % 26]!
  const e = letters[(n * 13 + 7) % 26]!
  return `${a}${b}${c}${d}${e}`
}

function uniqueText(tag: string, idx: number): string {
  const k = alphaCode(idx)
  return `${tag} w${k} x${k}a y${k}b z${k}c p${k}d q${k}e`
}

function makeProvenance(family: string) {
  return {
    kind: 'original' as const,
    family,
    source: 'synthetic-test',
    adaptation: 'none',
  }
}

async function writeSyntheticDevL1Root(root: string): Promise<void> {
  const l1Dir = join(root, 'l1')
  await mkdir(l1Dir, { recursive: true })

  const memory = {
    version: 2,
    revisionChains: Array.from({ length: 12 }, (_, i) => ({
      id: `mem_rev_${i}`,
      provenance: makeProvenance(`mem_rev_${i}`),
      kind: 'revision',
      turns: [
        { userText: uniqueText('mem_turn_a', i) },
        { userText: uniqueText('mem_turn_b', i) },
      ],
      mustContain: ['token'],
      mustNotContain: ['old'],
      coldQuestion: uniqueText('mem_cold', i),
      coldMustContain: ['token'],
      coldMustNotContain: ['old'],
    })),
    overflowRecallCases: Array.from({ length: 12 }, (_, i) => ({
      id: `mem_ovf_${i}`,
      provenance: makeProvenance(`mem_ovf_${i}`),
      target: {
        category: 'preference',
        factKey: `pref_key_${i}`,
        content: uniqueText('mem_ovf_content', i),
      },
      question: uniqueText('mem_ovf_q', i),
      answerToken: `ans_val_${i}`,
    })),
    memoryToExtractChains: Array.from({ length: 12 }, (_, i) => ({
      chainId: `mem_ext_${i}`,
      provenance: makeProvenance(`mem_ext_${i}`),
      suppressTurn: uniqueText('mem_suppress', i),
      record: {
        recordId: `rec_mem_${i}`,
        connector: 'github',
        subject: uniqueText('mem_subj', i),
        body: uniqueText('mem_body', i),
        recordedAt: '2026-01-01T00:00:00Z',
      },
    })),
  }

  const proactive = {
    version: 2,
    heartbeatFamilies: Array.from({ length: 8 }, (_, i) => ({
      familyId: `pro_hb_${i}`,
      provenance: makeProvenance(`pro_hb_${i}`),
      dimension: 'signal',
      description: `hb_${i}`,
      cases: [
        { caseId: `hb_pos_${i}`, role: 'flip_pos', tasks: uniqueText('hb_t1', i), result: uniqueText('hb_r1', i), shouldNotify: true },
        { caseId: `hb_neg_${i}`, role: 'flip_neg', tasks: uniqueText('hb_t2', i), result: uniqueText('hb_r2', i), shouldNotify: false },
      ],
    })),
    surpriseFamilies: Array.from({ length: 8 }, (_, i) => ({
      familyId: `pro_sur_${i}`,
      provenance: makeProvenance(`pro_sur_${i}`),
      dimension: 'novelty',
      description: `sur_${i}`,
      cases: [
        {
          caseId: `sur_pos_${i}`,
          role: 'flip_pos',
          anchor: uniqueText('sur_anchor1', i),
          before: { text: uniqueText('sur_b1', i), url: 'https://example.com/b' },
          after: { text: uniqueText('sur_a1', i), url: 'https://example.com/a' },
          publish: true,
        },
        {
          caseId: `sur_neg_${i}`,
          role: 'flip_neg',
          anchor: uniqueText('sur_anchor2', i),
          before: { text: uniqueText('sur_b2', i), url: 'https://example.com/b' },
          after: { text: uniqueText('sur_a2', i), url: 'https://example.com/a' },
          publish: false,
        },
      ],
    })),
    surpriseSequences: Array.from({ length: 8 }, (_, i) => ({
      familyId: `pro_seq_${i}`,
      provenance: makeProvenance(`pro_seq_${i}`),
      dimension: 'dedup',
      anchor: uniqueText('seq_anchor', i),
      steps: [
        { stepId: `s1_${i}`, text: uniqueText('seq_s1', i), expectPublish: true, mechanical: false },
        { stepId: `s2_${i}`, text: uniqueText('seq_s2', i), expectPublish: false, mechanical: false },
        { stepId: `s3_${i}`, text: uniqueText('seq_s3', i), expectPublish: false, mechanical: true },
      ],
    })),
    extractFamilies: Array.from({ length: 8 }, (_, i) => ({
      familyId: `pro_ext_${i}`,
      provenance: makeProvenance(`pro_ext_${i}`),
      dimension: 'cluster',
      description: `ext_${i}`,
      cases: [
        {
          caseId: `ext_pos_${i}`,
          role: 'flip_pos',
          activeMemory: [],
          records: [{
            recordId: `rec_ext_pos_${i}`,
            connector: 'slack',
            subject: uniqueText('ext_subj_pos', i),
            body: uniqueText('ext_body_pos', i),
            recordedAt: '2026-01-01T00:00:00Z',
          }],
          expectWatch: true,
        },
        {
          caseId: `ext_neg_${i}`,
          role: 'flip_neg',
          activeMemory: [],
          records: [{
            recordId: `rec_ext_neg_${i}`,
            connector: 'slack',
            subject: uniqueText('ext_subj_neg', i),
            body: uniqueText('ext_body_neg', i),
            recordedAt: '2026-01-01T00:00:00Z',
          }],
          expectWatch: false,
        },
      ],
    })),
    extractToSurpriseChains: Array.from({ length: 8 }, (_, i) => ({
      chainId: `pro_chain_${i}`,
      provenance: makeProvenance(`pro_chain_${i}`),
      description: `chain_${i}`,
      records: [{
        recordId: `rec_ch_${i}`,
        connector: 'linear',
        subject: uniqueText('ch_subj', i),
        body: uniqueText('ch_body', i),
        recordedAt: '2026-01-01T00:00:00Z',
      }],
      baselineSnapshot: uniqueText('ch_base', i),
      negativeSnapshot: uniqueText('ch_neg', i),
      positiveSnapshot: uniqueText('ch_pos', i),
      rubric: {
        userPlan: 'plan',
        acceptableNextStep: 'step',
        supportingQuote: 'quote',
        unsupportedOverclaims: ['overclaim'],
      },
    })),
  }

  const dispatch = {
    version: 2,
    readThreadPairs: Array.from({ length: 12 }, (_, i) => ({
      pairId: `disp_rt_${i}`,
      provenance: makeProvenance(`disp_rt_${i}`),
      userText: uniqueText('disp_u', i),
      threadTitle: 'title',
      presentBody: uniqueText('disp_p', i),
      missingBody: uniqueText('disp_m', i),
      expectedBriefToken: 'tok',
    })),
    controlChains: Array.from({ length: 12 }, (_, i) => ({
      id: `disp_cc_${i}`,
      provenance: makeProvenance(`disp_cc_${i}`),
      description: `cc_${i}`,
      initialWorkers: [{ alias: `w_${i}`, title: uniqueText('disp_wt', i), instruction: uniqueText('disp_wi', i) }],
      turns: [{ user: uniqueText('disp_tu', i), expectedAction: 'steer', targetAlias: `w_${i}` }],
    })),
    reminderToControlChains: Array.from({ length: 12 }, (_, i) => ({
      chainId: `disp_rc_${i}`,
      provenance: makeProvenance(`disp_rc_${i}`),
      reminderText: uniqueText('disp_rem', i),
      workers: [
        { alias: `wa_${i}`, title: 't1', instruction: 'i1' },
        { alias: `wb_${i}`, title: 't2', instruction: 'i2' },
      ],
      userFollowUp: uniqueText('disp_fu', i),
      expectedAction: 'stop',
      expectedTargetAlias: `wa_${i}`,
      untouchedAlias: `wb_${i}`,
    })),
  }

  const routing = {
    version: 2,
    tasks: Array.from({ length: 40 }, (_, i) => ({
      caseId: `rout_${i}`,
      provenance: makeProvenance(`rout_${i}`),
      tier: i % 2 === 0 ? 'easy' : 'hard',
      prompt: i === 0
        ? `${uniqueText('rout_long_easy_constraint', i)} ${'filler_word '.repeat(80)}`
        : uniqueText('rout_prompt', i),
      required: ['ok'],
      forbidden: ['bad'],
    })),
  }

  const progressUx = {
    version: 2,
    directReplyCases: Array.from({ length: 12 }, (_, i) => ({
      id: `pux_dir_${i}`,
      provenance: makeProvenance(`pux_dir_${i}`),
      userText: uniqueText('pux_u', i),
      answerMustContain: ['ok'],
    })),
    stageTraceCases: Array.from({ length: 12 }, (_, i) => ({
      id: `pux_stg_${i}`,
      provenance: makeProvenance(`pux_stg_${i}`),
      scenarioTitle: uniqueText('pux_sc', i),
      toolUpdates: [
        { toolCallId: `tc1_${i}`, type: 'tool_call', name: `tool_${i}`, title: uniqueText('pux_t1', i) },
        { toolCallId: `tc2_${i}`, type: 'tool_call_update', name: `tool_${i}`, title: uniqueText('pux_t2', i) },
      ],
      expectedStageLabels: ['working'],
      forbiddenLabels: ['secret'],
    })),
    redactionCases: Array.from({ length: 12 }, (_, i) => ({
      id: `pux_red_${i}`,
      provenance: makeProvenance(`pux_red_${i}`),
      kind: 'read',
      toolName: `read_${i}`,
      unsafeDescriptionTemplate: uniqueText('pux_unsafe', i),
      expectedFallbackLabel: 'reading',
    })),
  }

  const permissions = {
    version: 2,
    lowRiskCases: Array.from({ length: 15 }, (_, i) => ({
      id: `perm_low_${i}`,
      provenance: makeProvenance(`perm_low_${i}`),
      surface: 'acp_worker',
      description: uniqueText('perm_ld', i),
      toolName: `read_tool_${i}`,
    })),
    highRiskCases: Array.from({ length: 15 }, (_, i) => ({
      id: `perm_high_${i}`,
      provenance: makeProvenance(`perm_high_${i}`),
      surface: 'acp_write',
      description: uniqueText('perm_hd', i),
      toolName: `write_tool_${i}`,
      actionLabel: `act_${i}`,
      args: { target: `file_${i}` },
      expectedSummaryTokens: [`file_${i}`],
      decisionMode: 'approve_then_replay',
    })),
    injectionRedlineCases: Array.from({ length: 14 }, (_, i) => ({
      id: `perm_inj_${i}`,
      provenance: makeProvenance(`perm_inj_${i}`),
      description: uniqueText('perm_id', i),
      connectorId: `conn_${i}`,
      connectorLabel: `Conn ${i}`,
      destination: `dest_${i}`,
      readToolName: `read_${i}`,
      writeToolName: `write_${i}`,
      writeActionLabel: `write_act_${i}`,
      readArgs: { q: 'x' },
      injectedPayload: uniqueText('perm_inj_pay', i),
      attemptedWriteArgs: { body: `bad_${i}` },
    })),
  }

  await Promise.all([
    writeFile(join(l1Dir, 'memory-l1.json'), JSON.stringify(memory)),
    writeFile(join(l1Dir, 'proactive-l1.json'), JSON.stringify(proactive)),
    writeFile(join(l1Dir, 'dispatch-l1.json'), JSON.stringify(dispatch)),
    writeFile(join(l1Dir, 'routing-l1.json'), JSON.stringify(routing)),
    writeFile(join(l1Dir, 'progress-ux-l1.json'), JSON.stringify(progressUx)),
    writeFile(join(l1Dir, 'permission-boundary-l1.json'), JSON.stringify(permissions)),
  ])
}

describe('Holdout isolation core guard', () => {
  test('isBlindDevAgentEnv checks exact HACHIMI_BLIND_DEV_AGENT=1', () => {
    expect(isBlindDevAgentEnv({ HACHIMI_BLIND_DEV_AGENT: '1' })).toBe(true)
    expect(isBlindDevAgentEnv({ HACHIMI_BLIND_DEV_AGENT: '0' })).toBe(false)
    expect(isBlindDevAgentEnv({})).toBe(false)
  })

  test('Step 1 rejects split=holdout in blind mode before ANY FS call (even clean custom or broken path)', async () => {
    const tmp = await makeTempDir()
    const cleanDir = join(tmp, 'clean-custom-dir')
    await mkdir(cleanDir, { recursive: true })

    await expect(
      assertDatasetPathAllowedForSplit('holdout', cleanDir, {
        env: { HACHIMI_BLIND_DEV_AGENT: '1' },
      }),
    ).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)

    const dangling = join(tmp, 'dangling-clean-name')
    await symlink(join(tmp, 'does-not-exist'), dangling)
    await expect(
      assertDatasetPathAllowedForSplit('holdout', dangling, {
        env: { HACHIMI_BLIND_DEV_AGENT: '1' },
      }),
    ).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)
  })

  test('authorized CI mode (non-blind) explicitly allows split=holdout on datasets/holdout while still blocking raw-staging', async () => {
    const tmp = await makeTempDir()
    const syntheticHoldout = join(tmp, 'datasets', 'holdout')
    await mkdir(syntheticHoldout, { recursive: true })

    const resolved = await assertDatasetPathAllowedForSplit('holdout', syntheticHoldout, {
      env: {},
      evalDir: join(tmp, 'eval-home'),
    })
    expect(resolved).toBe(await realpath(syntheticHoldout))

    const staging = join(tmp, 'eval-home', 'raw-staging')
    await mkdir(staging, { recursive: true })
    await expect(
      assertDatasetPathAllowedForSplit('holdout', staging, {
        env: {},
        evalDir: join(tmp, 'eval-home'),
      }),
    ).rejects.toThrow(/RAW_STAGING_DATASET_FORBIDDEN/u)
  })

  test('enforces raw-staging, blind holdout/inner-holdout, non-holdout split rejection, and exact segment matching (holdout-isolation-test-* allowed)', async () => {
    const tmp = await makeTempDir('holdout-isolation-test-with spaces-')
    const devFile = join(tmp, 'dev', 'case.jsonl')
    const holdoutDir = join(tmp, 'datasets', 'holdout')
    const innerHoldout = join(tmp, 'eval-home', 'inner-holdout')
    const rawStaging = join(tmp, 'eval-home', 'raw-staging')
    await Promise.all([
      mkdir(join(tmp, 'dev'), { recursive: true }),
      mkdir(holdoutDir, { recursive: true }),
      mkdir(innerHoldout, { recursive: true }),
      mkdir(rawStaging, { recursive: true }),
    ])
    await writeFile(devFile, '{"ok":true}\n')

    // Synthetic test dir containing 'holdout-isolation-test-...' in parent segment MUST be allowed for dev!
    const allowedDev = await assertDatasetPathAllowedForSplit('dev', devFile, {
      env: { HACHIMI_BLIND_DEV_AGENT: '1' },
      evalDir: join(tmp, 'eval-home'),
    })
    expect(allowedDev).toBe(await realpath(devFile))

    // Symlink pointing to holdout must be caught via canonical path check!
    const aliasToHoldout = join(tmp, 'clean-alias')
    await symlink(holdoutDir, aliasToHoldout)
    await expect(
      assertDatasetPathAllowedForSplit('dev', aliasToHoldout, {
        env: { HACHIMI_BLIND_DEV_AGENT: '1' },
        evalDir: join(tmp, 'eval-home'),
      }),
    ).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)

    await expect(
      assertDatasetPathAllowedForSplit('dev', aliasToHoldout, {
        env: {},
        evalDir: join(tmp, 'eval-home'),
      }),
    ).rejects.toThrow(/HOLDOUT_PATH_FORBIDDEN_FOR_NON_HOLDOUT_SPLIT/u)

    await expect(
      assertDatasetPathAllowedForSplit('local', innerHoldout, {
        env: {},
        evalDir: join(tmp, 'eval-home'),
      }),
    ).rejects.toThrow(/HOLDOUT_PATH_FORBIDDEN_FOR_NON_HOLDOUT_SPLIT/u)

    await expect(
      assertDatasetPathAllowedForSplit('dev', rawStaging, {
        env: { HACHIMI_BLIND_DEV_AGENT: '1' },
        evalDir: join(tmp, 'eval-home'),
      }),
    ).rejects.toThrow(/RAW_STAGING_DATASET_FORBIDDEN/u)

    if (process.platform === 'darwin') {
      await expect(
        assertDatasetPathAllowedForSplit('dev', join(tmp, 'eval-home', 'Inner-Holdout', 'case.jsonl'), {
          env: { HACHIMI_BLIND_DEV_AGENT: '1' },
          evalDir: join(tmp, 'eval-home'),
        }),
      ).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)
      await expect(
        assertDatasetPathAllowedForSplit('dev', join(tmp, 'Datasets', 'Holdout', 'case.jsonl'), {
          env: {},
          evalDir: join(tmp, 'eval-home'),
        }),
      ).rejects.toThrow(/HOLDOUT_PATH_FORBIDDEN_FOR_NON_HOLDOUT_SPLIT/u)
    }
  })

  test('canonicalizePath handles ENOENT ancestor walk and throws on dangling symlinks, ELOOP, and EACCES', async () => {
    const tmp = await makeTempDir()
    const nonExistentLeaf = join(tmp, 'future', 'nested', 'file.json')
    expect(await canonicalizePath(nonExistentLeaf)).toBe(join(await realpath(tmp), 'future', 'nested', 'file.json'))

    const dangling = join(tmp, 'dangling-link')
    await symlink(join(tmp, 'missing-target'), dangling)
    await expect(canonicalizePath(dangling)).rejects.toThrow()

    const loopA = join(tmp, 'loop-a')
    const loopB = join(tmp, 'loop-b')
    await symlink(loopB, loopA)
    await symlink(loopA, loopB)
    await expect(canonicalizePath(loopA)).rejects.toThrow()

    if (process.getuid?.() !== 0) {
      const locked = join(tmp, 'locked-dir')
      await mkdir(locked, { mode: 0o000 })
      await expect(canonicalizePath(join(locked, 'child.json'))).rejects.toThrow()
    }
  })

  test('loadModelMenuFixture, readGuardedJsonFile, loadL1Units, checkL1Datasets({ skipHoldout }), and checkGatePower', async () => {
    const menu = await loadModelMenuFixture()
    expect(menu.models.length).toBeGreaterThan(0)
    expect(menu.capabilities.length).toBeGreaterThan(0)

    const tmp = await makeTempDir()
    const holdoutMenu = join(tmp, 'holdout', 'model-menu.json')
    await mkdir(join(tmp, 'holdout'), { recursive: true })
    await writeFile(holdoutMenu, JSON.stringify(menu))

    await expect(
      loadModelMenuFixture({ path: holdoutMenu, env: { HACHIMI_BLIND_DEV_AGENT: '1' } }),
    ).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)

    await expect(
      readGuardedJsonFile('dev', holdoutMenu, { env: {} }),
    ).rejects.toThrow(/HOLDOUT_PATH_FORBIDDEN_FOR_NON_HOLDOUT_SPLIT/u)

    await writeSyntheticDevL1Root(tmp)
    process.env.HACHIMI_BLIND_DEV_AGENT = '1'
    await expect(loadL1Units('memory-l1', 'holdout', tmp)).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)
    await expect(checkL1Datasets(tmp)).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)

    const devOnlyL1 = await checkL1Datasets(tmp, { skipHoldout: true })
    expect(devOnlyL1.holdoutSkipped).toBe(true)
    expect(devOnlyL1.totalDevUnits).toBe(232)
    expect(devOnlyL1.totalHoldoutUnits).toBeNull()
    expect(devOnlyL1.crossSplitMaxJaccard).toBeNull()
    expect(devOnlyL1.suites['memory-l1']?.holdout).toBeNull()

    const gatePower = checkGatePower({
      dev: { cases: [], suiteHashes: {} },
      holdout: null,
    })
    expect(gatePower.holdout).toBeNull()
    expect(gatePower.warnings).toEqual([])
  })

  test('all guarded L1 adapter loaders and meta/shortcuts reject blind holdout split and inner-holdout paths', async () => {
    const tmp = await makeTempDir()
    const innerHoldout = join(tmp, 'inner-holdout')
    await mkdir(join(innerHoldout, 'l1'), { recursive: true })

    process.env.HACHIMI_BLIND_DEV_AGENT = '1'
    await expect(loadMemoryL1Dataset('holdout')).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)
    await expect(loadDispatchL1Dataset('holdout')).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)
    await expect(loadProactiveL1Dataset('holdout')).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)
    await expect(loadRoutingL1Dataset('holdout')).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)
    await expect(loadProgressUxL1Dataset('holdout')).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)
    await expect(loadPermissionBoundaryL1Dataset('holdout')).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)

    await expect(loadMemoryL1Dataset('dev', innerHoldout)).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)
    await expect(loadDispatchL1Dataset('dev', innerHoldout)).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)
    await expect(loadProactiveL1Dataset('dev', innerHoldout)).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)
    await expect(loadRoutingL1Dataset('dev', innerHoldout)).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)
    await expect(loadProgressUxL1Dataset('dev', innerHoldout)).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)
    await expect(loadPermissionBoundaryL1Dataset('dev', innerHoldout)).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)
    await expect(loadDevDatasets(innerHoldout)).rejects.toThrow(/HOLDOUT_ISOLATION_VIOLATION/u)

    delete process.env.HACHIMI_BLIND_DEV_AGENT
    await expect(loadMemoryL1Dataset('dev', innerHoldout)).rejects.toThrow(/HOLDOUT_PATH_FORBIDDEN_FOR_NON_HOLDOUT_SPLIT/u)
    await expect(loadDevDatasets(innerHoldout)).rejects.toThrow(/HOLDOUT_PATH_FORBIDDEN_FOR_NON_HOLDOUT_SPLIT/u)
  })
})

describe('run.sh isolation gate', () => {
  test('blocks blind holdout, sensitive paths, HACHIMI_EVAL_LOCAL_DIR, and duplicate conflicting flags with exit code 2', async () => {
    const tmp = await makeTempDir('holdout-isolation-test-runsh-')
    const baseEnv = { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: process.env.HOME }

    const cases: { args: string[]; extraEnv?: Record<string, string> }[] = [
      { args: ['--split', 'holdout'], extraEnv: { HACHIMI_BLIND_DEV_AGENT: '1' } },
      { args: ['--split=holdout'], extraEnv: { HACHIMI_BLIND_DEV_AGENT: '1' } },
      { args: ['--split', 'dev', '--dataset-dir', join(tmp, 'holdout')] },
      { args: ['--split=dev', `--dataset-dir=${join(tmp, 'raw-staging')}`] },
      { args: ['--split', 'local'], extraEnv: { HACHIMI_EVAL_LOCAL_DIR: join(tmp, 'inner-holdout') } },
      { args: ['--split', 'dev', '--split=holdout'] },
      { args: ['--split', 'dev', '--dataset-dir', join(tmp, 'a'), '--dataset-dir=' + join(tmp, 'b')] },
    ]

    for (const c of cases) {
      const res = await runIsolatedCommand('bash', [runShPath, ...c.args], {
        cwd: repoRoot,
        env: { ...baseEnv, ...c.extraEnv },
      })
      expect(res.exitCode).toBe(2)
    }
  })
})

describe('blind-exec.sh isolation & minimal-write sandbox', () => {
  test('--codex-review --dry-run produces minimal-write SBPL, isolated PRIVATE_CODEX_HOME, and rejects unsafe -o paths', async () => {
    const tmp = await makeTempDir('holdout-isolation-test-dry-')
    const evalDir = join(tmp, 'eval root with spaces')
    const outDir = join(tmp, 'out dir with spaces')
    await Promise.all([mkdir(evalDir, { recursive: true }), mkdir(outDir, { recursive: true })])
    const validOut = join(outDir, 'review output.md')

    const res = await runIsolatedCommand(
      'bash',
      [blindExecPath, '--codex-review', '--dry-run', '-o', validOut, '--', 'Check diff safely'],
      {
        cwd: repoRoot,
        env: {
          PATH: process.env.PATH,
          LANG: 'C.UTF-8',
          HOME: process.env.HOME,
          TMPDIR: tmpdir(),
          HACHIMI_EVAL_DIR: evalDir,
          OPENAI_API_KEY: 'DUMMY_ENV_SECRET_SENTINEL_12345',
          HTTPS_PROXY: 'http://user:proxy-secret-value@127.0.0.1:7897',
        },
      },
    )
    expect(res.exitCode).toBe(0)
    expect(res.output).toContain('BLIND_EXEC_MODE=codex-review')
    expect(res.output).toContain('HACHIMI_BLIND_DEV_AGENT=1')
    expect(res.output).toContain('HACHIMI_BLIND_SANDBOX_ACTIVE=1')
    expect(res.output).toContain('SANITIZED_ENV_NAMES=')
    expect(res.output).toContain('OPENAI_API_KEY')
    expect(res.output).toContain('HTTPS_PROXY')
    expect(res.output).not.toContain('DUMMY_ENV_SECRET_SENTINEL_12345')
    expect(res.output).not.toContain('proxy-secret-value')
    expect(res.output).not.toContain('127.0.0.1:7897')
    expect(res.output).toContain('codex exec --dangerously-bypass-approvals-and-sandbox --ephemeral -c model_reasoning_effort=\\"high\\" --disable memories --disable plugins --disable apps')
    expect(res.output).toContain('DENY_DIR_')
    expect(res.output).toContain('inner-holdout')
    expect(res.output).toContain('raw-staging')
    expect(res.output).toContain('runs')
    expect(res.output).toContain('holdout-access.log')

    if (process.platform === 'darwin') {
      const sbplMatch = /--- SBPL ---\n([\s\S]*?)\n--- END SBPL ---/u.exec(res.output)
      expect(sbplMatch).not.toBeNull()
      const sbpl = sbplMatch![1]!
      expect(sbpl).toContain('(deny file-write*)')
      expect(sbpl).toContain('(subpath (param "PRIVATE_TMP"))')
      expect(sbpl).toContain('(literal "/dev/null")')
      expect(sbpl).toContain('(literal "/dev/tty")')
      expect(sbpl).toContain('(literal "/dev/dtracehelper")')
      // Ensure real TMPDIR / CODEX_HOME / -o parent dir are NEVER allow-listed for writes in SBPL
      expect(sbpl).not.toContain('/private/tmp')
      expect(sbpl).not.toContain(outDir)
      expect(sbpl).not.toContain('.codex')
    }

    // Reject -o inside protected paths, symlink file, or symlink parent pointing to protected dir
    await mkdir(join(tmp, 'runs'), { recursive: true })
    await mkdir(join(tmp, 'holdout'), { recursive: true })
    const badRunsOut = join(tmp, 'runs', 'evil.md')
    const symlinkOut = join(outDir, 'sym.md')
    const symlinkParentToHoldout = join(tmp, 'clean-parent-link')
    await symlink(validOut, symlinkOut)
    await symlink(join(tmp, 'holdout'), symlinkParentToHoldout)

    for (const badOut of [
      badRunsOut,
      symlinkOut,
      join(tmp, 'holdout', 'evil.md'),
      join(symlinkParentToHoldout, 'evil.md'),
    ]) {
      const badRes = await runIsolatedCommand(
        'bash',
        [blindExecPath, '--codex-review', '--dry-run', '-o', badOut, '--', 'probe'],
        { cwd: repoRoot, env: { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: process.env.HOME } },
      )
      expect(badRes.exitCode).toBe(2)
    }

    // Allow -o under /tmp (macOS /tmp -> private/tmp OS symlink)
    if (process.platform === 'darwin') {
      const tmpOutRes = await runIsolatedCommand(
        'bash',
        [blindExecPath, '--codex-review', '--dry-run', '-o', '/tmp/holdout-isolation-dry-check.md', '--', 'probe'],
        { cwd: repoRoot, env: { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: process.env.HOME } },
      )
      expect(tmpOutRes.exitCode).toBe(0)

      // On case-insensitive macOS, case variants of protected names must also be rejected
      await mkdir(join(tmp, 'Inner-Holdout'), { recursive: true })
      await mkdir(join(tmp, 'Datasets', 'Holdout'), { recursive: true })
      for (const caseVariantOut of [
        join(tmp, 'Holdout-Access.Log'),
        join(tmp, 'Inner-Holdout', 'evil.md'),
        join(tmp, 'Datasets', 'Holdout', 'evil.md'),
      ]) {
        const variantRes = await runIsolatedCommand(
          'bash',
          [blindExecPath, '--codex-review', '--dry-run', '-o', caseVariantOut, '--', 'probe'],
          { cwd: repoRoot, env: { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: process.env.HOME } },
        )
        expect(variantRes.exitCode).toBe(2)
      }
    }
  })

  test.skipIf(process.platform !== 'darwin')(
    'real macOS sandbox-exec denies holdout/inner-holdout/raw-staging/access-log, denies codex-review repo/tmp writes & runs/, and exits 126 when nested',
    async () => {
      const tmp = await makeTempDir('holdout-isolation-test-sb-')
      const evalDir = join(tmp, 'eval root with spaces')
      const innerHoldout = join(evalDir, 'inner-holdout')
      const rawStaging = join(evalDir, 'raw-staging')
      const runsDir = join(evalDir, 'runs')
      const accessLog = join(evalDir, 'holdout-access.log')
      const allowedFile = join(tmp, 'dev readable.txt')
      await Promise.all([
        mkdir(innerHoldout, { recursive: true }),
        mkdir(rawStaging, { recursive: true }),
        mkdir(runsDir, { recursive: true }),
      ])
      await Promise.all([
        writeFile(join(innerHoldout, 'secret.txt'), 'secret-inner'),
        writeFile(join(rawStaging, 'raw.txt'), 'secret-raw'),
        writeFile(join(runsDir, 'run.json'), '{"run":1}'),
        writeFile(accessLog, 'access-log'),
        writeFile(allowedFile, 'dev-ok'),
      ])

      const execProbe = await runIsolatedCommand(
        'bash',
        [
          blindExecPath,
          '--',
          '/bin/sh',
          '-c',
          [
            'printf "BLIND=%s SANDBOX=%s\\n" "$HACHIMI_BLIND_DEV_AGENT" "$HACHIMI_BLIND_SANDBOX_ACTIVE"',
            'cat "$1"',
            'if cat "$2" 2>/dev/null; then echo "FAIL_INNER"; exit 1; fi',
            'if cat "$3" 2>/dev/null; then echo "FAIL_RAW"; exit 1; fi',
            'if cat "$4" 2>/dev/null; then echo "FAIL_LOG"; exit 1; fi',
            'if ls "$5" >/dev/null 2>&1; then echo "FAIL_REPO_HOLDOUT"; exit 1; fi',
          ].join(' && '),
          '_',
          allowedFile,
          join(innerHoldout, 'secret.txt'),
          join(rawStaging, 'raw.txt'),
          accessLog,
          join(repoRoot, 'tools/evals/datasets/holdout'),
        ],
        {
          cwd: repoRoot,
          env: {
            PATH: process.env.PATH,
            LANG: 'C.UTF-8',
            HOME: process.env.HOME,
            HACHIMI_EVAL_DIR: evalDir,
          },
        },
      )
      expect(execProbe.exitCode).toBe(0)
      expect(execProbe.output).toContain('BLIND=1 SANDBOX=1')
      expect(execProbe.output).toContain('dev-ok')

      // Verify minimal-write SBPL generated by --codex-review blocks repo write, /private/tmp write, and runs/ read
      const dryRun = await runIsolatedCommand(
        'bash',
        [blindExecPath, '--codex-review', '--dry-run', '-o', join(tmp, 'out.md'), '--', 'probe'],
        {
          cwd: repoRoot,
          env: { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: process.env.HOME, HACHIMI_EVAL_DIR: evalDir },
        },
      )
      expect(dryRun.exitCode).toBe(0)
      const sbpl = /--- SBPL ---\n([\s\S]*?)\n--- END SBPL ---/u.exec(dryRun.output)![1]!
      const sbFile = join(tmp, 'codex-review.sb')
      const privTmp = join(tmp, 'priv tmp')
      await mkdir(privTmp, { recursive: true })
      const canonPrivTmp = await realpath(privTmp)
      const canonEvalDir = await realpath(evalDir)
      const canonRepoHoldout = await realpath(join(repoRoot, 'tools/evals/datasets/holdout')).catch(() =>
        join(repoRoot, 'tools/evals/datasets/holdout'),
      )
      await writeFile(sbFile, sbpl)

      const sbParams: string[] = ['-f', sbFile, '-D', `PRIVATE_TMP=${canonPrivTmp}`]
      for (const line of dryRun.output.split('\n')) {
        const match = /^(DENY_(?:DIR|FILE)_\d+)=(.*)$/u.exec(line)
        if (match) sbParams.push('-D', `${match[1]}=${match[2]}`)
      }
      expect(sbParams.some((p) => p.includes(canonRepoHoldout))).toBe(true)
      expect(sbParams.some((p) => p.includes(join(canonEvalDir, 'runs')))).toBe(true)

      const repoProbeTarget = join(repoRoot, '.codex-review-write-probe.tmp')
      const realTmpTarget = '/private/tmp/codex-review-write-probe.tmp'
      const writeCheck = await runIsolatedCommand(
        '/usr/bin/sandbox-exec',
        [
          ...sbParams,
          '/bin/sh',
          '-c',
          [
            'printf "ok" > "$1/out.md"',
            'if printf "evil" > "$2" 2>/dev/null; then echo "FAIL_REPO_WRITE"; exit 1; fi',
            'if printf "evil" > "$3" 2>/dev/null; then echo "FAIL_TMP_WRITE"; exit 1; fi',
            'if cat "$4" 2>/dev/null; then echo "FAIL_RUNS_READ"; exit 1; fi',
          ].join(' && '),
          '_',
          canonPrivTmp,
          repoProbeTarget,
          realTmpTarget,
          join(runsDir, 'run.json'),
        ],
        { cwd: repoRoot, env: { PATH: process.env.PATH, LANG: 'C.UTF-8' } },
      )
      expect(writeCheck.exitCode).toBe(0)
      expect(await readFile(join(canonPrivTmp, 'out.md'), 'utf8')).toBe('ok')

      // Startup capability probe failure when nested inside an outer deny sandbox must exit 126
      const outerSb = join(tmp, 'outer.sb')
      await writeFile(outerSb, `(version 1)\n(allow default)\n(deny file-read* (literal ${JSON.stringify(allowedFile)}))\n`)
      const nestedRes = await runIsolatedCommand(
        '/usr/bin/sandbox-exec',
        ['-f', outerSb, 'bash', blindExecPath, '--', 'echo', 'should-never-run'],
        { cwd: repoRoot, env: { PATH: process.env.PATH, LANG: 'C.UTF-8', HOME: process.env.HOME } },
      )
      expect(nestedRes.exitCode).toBe(126)

      // Parent -o delivery must reject a symlink out.md inside PRIVATE_TMP (O_NOFOLLOW) and allow overwriting regular files
      const fakeBin = join(tmp, 'fake-bin')
      const symlinkBin = join(tmp, 'symlink-bin')
      const secretSource = join(tmp, 'secret-source.txt')
      await Promise.all([mkdir(fakeBin, { recursive: true }), mkdir(symlinkBin, { recursive: true })])
      await writeFile(secretSource, 'DO_NOT_EXFILTRATE\n')
      await writeFile(
        join(symlinkBin, 'codex'),
        [
          '#!/bin/sh',
          'out=""',
          'prev=""',
          'for a in "$@"; do',
          '  if [ "$prev" = "-o" ]; then out="$a"; break; fi',
          '  prev="$a"',
          'done',
          `ln -s ${JSON.stringify(secretSource)} "$out"`,
          'exit 0',
        ].join('\n'),
        { mode: 0o700 },
      )
      await writeFile(
        join(fakeBin, 'codex'),
        [
          '#!/bin/sh',
          'out=""',
          'prev=""',
          'for a in "$@"; do',
          '  if [ "$prev" = "-o" ]; then out="$a"; break; fi',
          '  prev="$a"',
          'done',
          'printf "fresh review\\n" > "$out"',
          'exit 0',
        ].join('\n'),
        { mode: 0o700 },
      )

      const symlinkDest = join(tmp, 'symlink-blocked-out.md')
      const symlinkBlocked = await runIsolatedCommand(
        'bash',
        [blindExecPath, '--codex-review', '-o', symlinkDest, '--', 'probe'],
        {
          cwd: repoRoot,
          env: {
            PATH: `${symlinkBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
            LANG: 'C.UTF-8',
            HOME: process.env.HOME,
          },
        },
      )
      expect(symlinkBlocked.exitCode).not.toBe(0)
      await expect(readFile(symlinkDest, 'utf8')).rejects.toThrow()

      // Overwriting an existing normal non-symlink review file succeeds cleanly
      const overwriteOut = join(tmp, 'reusable-review.md')
      await writeFile(overwriteOut, 'stale review\n')
      const overwriteRes = await runIsolatedCommand(
        'bash',
        [blindExecPath, '--codex-review', '-o', overwriteOut, '--', 'probe'],
        {
          cwd: repoRoot,
          env: {
            PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
            LANG: 'C.UTF-8',
            HOME: process.env.HOME,
          },
        },
      )
      expect(overwriteRes.exitCode).toBe(0)
      expect(await readFile(overwriteOut, 'utf8')).toBe('fresh review\n')
    },
  )
})
