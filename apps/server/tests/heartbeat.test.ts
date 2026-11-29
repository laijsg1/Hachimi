import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import type { HeartbeatState } from '../src/db/heartbeat.ts'
import { heartbeatFromEnvironment } from '../src/proactive/heartbeat-config.ts'
import { _heartbeatHasActiveTasks, activeHeartbeatTasks, duringActiveHours, shouldNotify } from '../src/proactive/heartbeat-policy.ts'
import { createHeartbeat } from '../src/proactive/heartbeat.ts'

describe('Heartbeat preflight and evaluator', () => {
  it('reads only actual content under the exact Active Tasks heading', () => {
    for (const text of [
      '',
      '# Heartbeat\n<!--\n## Active Tasks\n- hidden\n-->\n## Notes\n- ignore',
      '## Active Tasks today\n- wrong heading',
      '## Active Tasks\n<!-- multi\nline -->\n## Notes\n- ignore',
      '## Active Tasks\n# Other\n- ignore',
      '~~~md\n## Active Tasks\n- hidden\n~~~',
      '## Active Tasks\n- [ ]\n### Subheading',
      '## Active Tasks\n<!-- unclosed\n- ignore',
    ]) expect(_heartbeatHasActiveTasks(text), text).toBe(false)
    expect(activeHeartbeatTasks('## Active Tasks <!-- heading -->\n- 检查资料 <!-- note -->\n## Notes\n- ignore'))
      .toBe('- 检查资料')
    fc.assert(fc.property(fc.string().filter((text) => !text.includes('-->')), (text) => {
      expect(_heartbeatHasActiveTasks('## Active Tasks\n<!--\n' + text + '\n-->')).toBe(false)
    }))
  })

  it('honors local IANA time, overnight windows, and exclusive end times', () => {
    const east = { startMinute: 9 * 60, endMinute: 18 * 60, timeZone: 'Asia/Shanghai' }
    expect(duringActiveHours(Date.UTC(2026, 10, 26, 1), east)).toBe(true)
    expect(duringActiveHours(Date.UTC(2026, 10, 26, 10), east)).toBe(false)
    const overnight = { startMinute: 22 * 60, endMinute: 6 * 60, timeZone: 'America/New_York' }
    expect(duringActiveHours(Date.UTC(2026, 6, 20, 3), overnight)).toBe(true)
    expect(duringActiveHours(Date.UTC(2026, 6, 20, 10), overnight)).toBe(false)
    expect(duringActiveHours(Date.UTC(2026, 0, 20, 10), overnight)).toBe(true)
  })

  it('enables by default in non-isolated mode, disables in isolated mode unless true, and fails closed on evaluator output', () => {
    expect(heartbeatFromEnvironment({}, '/unused', false)).toMatchObject({ workspace: '/unused', intervalMs: 1_800_000 })
    expect(heartbeatFromEnvironment({ HACHIMI_HEARTBEAT_ENABLED: 'false' }, '/unused', false)).toBeUndefined()
    expect(heartbeatFromEnvironment({}, '/unused', true)).toBeUndefined()
    expect(heartbeatFromEnvironment({ HACHIMI_HEARTBEAT_ENABLED: 'true' }, '/unused', true)).toMatchObject({ workspace: '/unused' })
    for (const text of ['', 'true', '{"should_notify":false,"should_notify":true}', '{"should_notify":false}', '{"should_notify":"true"}',
      '```json\n{"should_notify":true}\n```', '{"should_notify":true,"reason":"extra"}']) expect(shouldNotify(text)).toBe(false)
    expect(shouldNotify('{"should_notify":true}')).toBe(true)
  })

  it.each([
    { hours: { startMinute: 9 * 60, endMinute: 18 * 60, timeZone: 'UTC' }, check: 'quiet_hours' },
    { hours: { startMinute: 0, endMinute: 0, timeZone: 'UTC' }, check: 'daily_limit' },
  ])('uses zero executor calls at $check', async ({ hours, check }) => {
    const workspace = await mkdtemp(join(tmpdir(), 'hachimi-heartbeat-'))
    const now = Date.UTC(2026, 10, 26, 8)
    let state: HeartbeatState = {
      day: '2026-11-26', calls: 2, errors: 0, paused: false, lastCheckAtMs: now - 1, lastCheck: 'silent',
    }
    let called = 0
    const heartbeat = createHeartbeat({ workspace, intervalMs: 100, activeHours: hours, dailyLimit: 2, errorLimit: 3 }, {
      readState: () => state,
      saveState(current) { state = current },
      target: () => 'session',
      defer: (session, run) => run(session),
      async execute() { called++; return {} },
      publish() { throw new Error('意外通知') },
    }, () => now)
    try {
      await writeFile(join(workspace, 'HEARTBEAT.md'), '## Active Tasks\n- 检查网页')
      heartbeat.start()
      await expect.poll(() => state.lastCheck, { interval: 20 }).toBe(check)
      expect(called).toBe(0)
      expect(state.calls).toBe(2)
    } finally {
      await heartbeat.close()
      await rm(workspace, { recursive: true, force: true })
    }
  })

  it.each([
    { plan: ['巡检发现', '{"should_notify":true}'], check: 'notified', messages: ['巡检发现'] },
    { plan: ['巡检发现', '{"should_notify":"true"}'], check: 'silent', messages: [] },
    { plan: [429], check: 'paused', messages: ['Heartbeat 巡检已暂停 · 执行器限流'] },
    { plan: [401], check: 'paused', messages: ['Heartbeat 巡检已暂停 · 执行器认证失效'] },
    { plan: [500, 500], check: 'paused', messages: ['Heartbeat 巡检已暂停 · 执行器连续失败'] },
  ])('handles evaluator and circuit outcome $check for $plan', async ({ plan, check, messages }) => {
    const workspace = await mkdtemp(join(tmpdir(), 'hachimi-heartbeat-'))
    let state: HeartbeatState | undefined
    let calls = 0
    const delivered: string[] = []
    const heartbeat = createHeartbeat({
      workspace, intervalMs: 100, activeHours: { startMinute: 0, endMinute: 0, timeZone: 'UTC' },
      dailyLimit: 4, errorLimit: 2,
    }, {
      readState: () => state,
      saveState(current) { state = current },
      target: () => calls < plan.length ? 'session' : undefined,
      defer: (session, run) => run(session),
      async execute() {
        const result = plan[calls++]
        return typeof result === 'string' ? { text: result } : { status: result }
      },
      publish(_session, text, paused) {
        delivered.push(text)
        if (paused) state = paused
      },
    })
    try {
      await writeFile(join(workspace, 'HEARTBEAT.md'), '## Active Tasks\n- 检查网页')
      heartbeat.start()
      await expect.poll(() => state?.lastCheck, { interval: 20 }).toBe(check)
      expect(state?.calls).toBe(plan.length)
      expect(calls).toBe(plan.length)
      expect(delivered).toEqual(messages)
    } finally {
      await heartbeat.close()
      await rm(workspace, { recursive: true, force: true })
    }
  })
})
