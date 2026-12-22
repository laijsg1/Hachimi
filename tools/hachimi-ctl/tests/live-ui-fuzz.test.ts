import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { decodePairingBundle, encodePairingBundle } from '@hachimi/protocol'
import { addFinding, listFindings, updateFinding } from '../src/fuzz-report-bug.ts'
import {
  buildFuzzProxyStartArgs,
  buildHachimiSupplement,
  buildIsolatedAgentEnv,
  buildPiLocalConfig,
  parsePositiveIntOption,
  resolveSkillPaths,
  rewritePairingBundleOrigin,
} from '../src/live-ui-fuzz.ts'

const tempRoots: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('fuzz-report-bug', () => {
  it('adds, updates, lists findings and copies raw PNG screenshots atomically', () => {
    const runDir = makeTempDir('hachimi-bug-report-')
    const srcShotDir = makeTempDir('hachimi-src-shots-')
    const firstShot = join(srcShotDir, 'mobile overlap.png')
    const secondShot = join(srcShotDir, 'confirmed-view.png')
    const firstBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02])
    const secondBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x03, 0x04])
    writeFileSync(firstShot, firstBytes)
    writeFileSync(secondShot, secondBytes)

    const added = addFinding({
      runDir,
      title: 'Composer clipped in 390x844',
      severity: 'P1',
      status: 'suspected',
      surface: 'Mobile 390x844 / zh-CN',
      steps: 'Resize to 390x844 and open composer',
      expected: 'Send button stays inside viewport',
      actual: 'Send button overflows right edge by 12px',
      evidence: 'getBoundingClientRect().right = 402',
      screenshot: firstShot,
    })

    expect(added.id).toBe('BUG-001')
    expect(added.status).toBe('suspected')
    expect(added.screenshot).toBe(join(runDir, 'screenshots', 'BUG-001-mobile_overlap.png'))
    expect(existsSync(added.screenshot!)).toBe(true)
    expect(readFileSync(added.screenshot!)).toEqual(firstBytes)

    const updated = updateFinding({
      runDir,
      id: 'BUG-001',
      status: 'confirmed',
      evidence: 'Reproduced across reload; scrollWidth=402 > innerWidth=390',
      screenshot: secondShot,
    })

    expect(updated.status).toBe('confirmed')
    expect(updated.title).toBe('Composer clipped in 390x844')
    expect(updated.screenshot).toBe(join(runDir, 'screenshots', 'BUG-001-confirmed-view.png'))
    expect(readFileSync(updated.screenshot!)).toEqual(secondBytes)

    const persisted = listFindings(runDir)
    expect(persisted).toHaveLength(1)
    expect(persisted[0]).toMatchObject({
      id: 'BUG-001',
      severity: 'P1',
      status: 'confirmed',
      evidence: 'Reproduced across reload; scrollWidth=402 > innerWidth=390',
      screenshot: join(runDir, 'screenshots', 'BUG-001-confirmed-view.png'),
    })
  })

  it('rejects duplicate ids on add and unknown ids on update', () => {
    const runDir = makeTempDir('hachimi-bug-err-')
    addFinding({ runDir, id: 'BUG-010', title: 'First finding' })
    expect(() => addFinding({ runDir, id: 'BUG-010', title: 'Duplicate' })).toThrow(/Duplicate finding id/u)
    expect(() => updateFinding({ runDir, id: 'BUG-999', status: 'confirmed' })).toThrow(/Finding not found/u)
  })
})

describe('live-ui-fuzz helpers', () => {
  it('resolves valid skill directory and throws an actionable error when files are missing', () => {
    const validSkill = makeTempDir('hachimi-skill-ok-')
    mkdirSync(join(validSkill, 'scripts'), { recursive: true })
    writeFileSync(join(validSkill, 'SKILL.md'), '# Skill')
    writeFileSync(join(validSkill, 'scripts', 'fuzz-ctl.mjs'), '// ctl')

    expect(resolveSkillPaths(validSkill)).toEqual({
      skillDir: validSkill,
      skillMd: join(validSkill, 'SKILL.md'),
      fuzzCtl: join(validSkill, 'scripts', 'fuzz-ctl.mjs'),
    })

    const missingSkill = makeTempDir('hachimi-skill-missing-')
    expect(() => resolveSkillPaths(missingSkill)).toThrow(/SKILL\.md.*--skill-dir/u)

    writeFileSync(join(missingSkill, 'SKILL.md'), '# Skill only')
    expect(() => resolveSkillPaths(missingSkill)).toThrow(/fuzz-ctl\.mjs.*--skill-dir/u)
  })

  it('builds Pi local config for GLM (zai) and DeepSeek (deepseek) with vision Playwright MCP', () => {
    const screenshotsDir = join('/tmp', 'fuzz-run', 'screenshots')
    const glmConfig = buildPiLocalConfig({
      modelId: 'glm-5.3-flash',
      baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
      pwMcpBin: '/usr/local/bin/playwright-mcp',
      screenshotsDir,
      chromeExe: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      headed: false,
    })

    expect(glmConfig.providerId).toBe('hachimi-glm')
    expect(glmConfig.modelRef).toBe('hachimi-glm/glm-5.3-flash')
    expect(glmConfig.modelsJson.providers['hachimi-glm']!.apiKey).toBe('${FUZZ_LLM_API_KEY}')
    expect(glmConfig.modelsJson.providers['hachimi-glm']!.models[0]!.compat).toEqual({ thinkingFormat: 'zai' })
    expect(glmConfig.settingsJson).toEqual({ images: { autoResize: false, blockImages: false } })
    expect(glmConfig.mcpJson.mcpServers.playwright).toEqual({
      command: '/usr/local/bin/playwright-mcp',
      args: [
        '--headless',
        '--executable-path=/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
        '--caps=vision',
        '--image-responses=allow',
        '--isolated',
        `--output-dir=${screenshotsDir}`,
      ],
      exposure: 'direct',
    })

    const deepseekConfig = buildPiLocalConfig({
      modelId: 'deepseek-reasoner',
      baseUrl: 'https://api.deepseek.com/v1',
      pwMcpBin: '/usr/local/bin/playwright-mcp',
      screenshotsDir,
      headed: true,
    })

    expect(deepseekConfig.providerId).toBe('hachimi-deepseek')
    expect(deepseekConfig.modelRef).toBe('hachimi-deepseek/deepseek-reasoner')
    expect(deepseekConfig.modelsJson.providers['hachimi-deepseek']!.models[0]!.compat).toEqual({
      thinkingFormat: 'deepseek',
    })
    expect(deepseekConfig.mcpJson.mcpServers.playwright.args).not.toContain('--headless')
    expect(deepseekConfig.mcpJson.mcpServers.playwright.args).toContain('--caps=vision')
    expect(deepseekConfig.mcpJson.mcpServers.playwright.args).toContain('--image-responses=allow')
    expect(deepseekConfig.mcpJson.mcpServers.playwright.args).toContain(`--output-dir=${screenshotsDir}`)
  })

  it('builds isolated agent env stripping unrelated secrets while keeping FUZZ_LLM_API_KEY', () => {
    const env = buildIsolatedAgentEnv({
      apiKey: 'canary-llm-key',
      runDir: '/tmp/fuzz-run-1',
      baseEnv: {
        PATH: '/usr/bin:/bin',
        HOME: '/tmp/home',
        TMPDIR: '/tmp',
        LANG: 'en_US.UTF-8',
        GITHUB_TOKEN: 'canary-github-token',
        AUDIT_VM_SSH_KEY: 'canary-ssh-key',
        AWS_SECRET_ACCESS_KEY: 'canary-aws-secret',
      },
    })

    expect(env).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/tmp/home',
      TMPDIR: '/tmp',
      LANG: 'en_US.UTF-8',
      FUZZ_LLM_API_KEY: 'canary-llm-key',
      FUZZ_RUN_DIR: '/tmp/fuzz-run-1',
    })
    expect(env).not.toHaveProperty('GITHUB_TOKEN')
    expect(env).not.toHaveProperty('AUDIT_VM_SSH_KEY')
    expect(env).not.toHaveProperty('AWS_SECRET_ACCESS_KEY')
  })

  it('builds Hachimi supplement referencing real UI, fuzz-ctl.mjs, fuzz-report-bug.ts, and FEATURE_MAP.md', () => {
    const supplement = buildHachimiSupplement({
      skillMdPath: '/tmp/skill/SKILL.md',
      fuzzCtlPath: '/tmp/skill/scripts/fuzz-ctl.mjs',
      reportBugCliPath: '/repo/tools/hachimi-ctl/src/fuzz-report-bug.ts',
      sandboxCliPath: '/repo/tools/hachimi-ctl/src/ui-fuzz-sandbox.ts',
      featureMapPath: '/repo/docs/FEATURE_MAP.md',
      targetUrl: 'http://127.0.0.1:41234',
      mode: 'fake-agy',
      runDir: '/tmp/fuzz-run-1',
      screenshotsDir: '/tmp/fuzz-run-1/screenshots',
      sandboxRunId: 'hachimi-fuzz-123',
      pairingCode: 'hachimi-pair-v1:canary_pair_code',
    })

    expect(supplement).toContain('ALL user-facing interactions MUST happen in the real browser UI')
    expect(supplement).toContain('/tmp/skill/scripts/fuzz-ctl.mjs')
    expect(supplement).toContain('/repo/tools/hachimi-ctl/src/fuzz-report-bug.ts')
    expect(supplement).toContain('/repo/docs/FEATURE_MAP.md')
    expect(supplement).toContain('hachimi-pair-v1:canary_pair_code')
    expect(supplement).toContain('next-turn')
    expect(supplement).toContain('"type":"(turn[.]stream|reply[.]preview)"')
    expect(supplement).toContain('After every 3–5 recorded UI actions')
    expect(supplement).toContain('Restart the count from that total')
    expect(supplement).not.toContain('Unpair')

    const externalSupplement = buildHachimiSupplement({
      skillMdPath: '/tmp/skill/SKILL.md',
      fuzzCtlPath: '/tmp/skill/scripts/fuzz-ctl.mjs',
      reportBugCliPath: '/repo/tools/hachimi-ctl/src/fuzz-report-bug.ts',
      sandboxCliPath: '/repo/tools/hachimi-ctl/src/ui-fuzz-sandbox.ts',
      featureMapPath: '/repo/docs/FEATURE_MAP.md',
      targetUrl: 'http://127.0.0.1:41234',
      mode: 'external',
      runDir: '/tmp/fuzz-run-2',
      screenshotsDir: '/tmp/fuzz-run-2/screenshots',
      raceCompleted: true,
    })
    expect(externalSupplement).toContain('"type":"(turn[.]stream|reply[.]preview)"')
    expect(externalSupplement).toContain('Unpair')
    expect(externalSupplement).toContain('Revoke')
    expect(externalSupplement).toContain('Generate Pairing Code')
    expect(externalSupplement).toContain('取消配对')
    expect(externalSupplement).toContain('撤销')
    expect(externalSupplement).toContain('生成配对码')
    expect(externalSupplement).toContain('already completed the mandatory WS Stop/follow-up race')
  })

  it('rejects missing screenshot files, rewrites external pairing bundle origin to proxy, and validates positive integers', () => {
    const runDir = makeTempDir('hachimi-missing-shot-')
    expect(() => addFinding({
      runDir,
      title: 'Missing screenshot should fail',
      screenshot: join(runDir, 'does-not-exist.png'),
    })).toThrow(/Screenshot file not found/u)
    expect(listFindings(runDir)).toEqual([])

    const original = encodePairingBundle({
      v: 1,
      url: 'http://127.0.0.1:8787',
      code: 'canary_pair_code_123',
      label: 'Audit Owner',
    })
    const rewritten = rewritePairingBundleOrigin(original, 'http://127.0.0.1:54321/')
    expect(decodePairingBundle(rewritten)).toEqual({
      v: 1,
      url: 'http://127.0.0.1:54321',
      code: 'canary_pair_code_123',
      label: 'Audit Owner',
    })

    expect(parsePositiveIntOption(undefined, '--steps', 25, 10_000)).toBe(25)
    expect(parsePositiveIntOption('120000', '--timeout-ms', 600_000, 2_147_483_647)).toBe(120_000)
    expect(() => parsePositiveIntOption('0', '--steps', 25, 10_000)).toThrow(/Invalid --steps/u)
    expect(() => parsePositiveIntOption('-5', '--timeout-ms', 600_000, 2_147_483_647)).toThrow(/Invalid --timeout-ms/u)
    expect(() => parsePositiveIntOption('Infinity', '--timeout-ms', 600_000, 2_147_483_647)).toThrow(/Invalid --timeout-ms/u)
    expect(() => parsePositiveIntOption('3000000000', '--timeout-ms', 600_000, 2_147_483_647)).toThrow(/Invalid --timeout-ms/u)
  })

  it('omits --target-steps and --race-completed when targeting an older fuzz-ctl.mjs', () => {
    const legacyArgs = buildFuzzProxyStartArgs({
      fuzzCtlPath: '/old/fuzz-ctl.mjs',
      fuzzCtlSource: "parseArgs({ options: { target: { type: 'string' } } })",
      staticDir: '/dist',
      upstreamTargetUrl: 'http://127.0.0.1:8787',
      mode: 'external',
      targetSteps: 50,
      afterRace: true,
    })
    expect(legacyArgs).not.toContain('--target-steps')
    expect(legacyArgs).not.toContain('--race-completed')

    const modernArgs = buildFuzzProxyStartArgs({
      fuzzCtlPath: '/new/fuzz-ctl.mjs',
      fuzzCtlSource: "options: { 'target-steps': { type: 'string' }, 'race-completed': { type: 'boolean' } }",
      proxyPort: 43210,
      staticDir: '/dist',
      upstreamTargetUrl: 'http://127.0.0.1:8787',
      mode: 'external',
      targetSteps: 50,
      afterRace: true,
    })
    expect(modernArgs).toContain('--target-steps')
    expect(modernArgs).toContain('50')
    expect(modernArgs).toContain('--race-completed')
  })
})
