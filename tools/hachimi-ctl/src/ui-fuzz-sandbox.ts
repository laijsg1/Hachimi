import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { appendFile, chmod, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { pairingCreateResponseSchema, primaryBootstrapSchema, taskPanelResponseSchema } from '@hachimi/protocol'
import { ambientFuzzVariants, collectComposioXray, composioWriteSteps, provisionTempVaultKeys, runComposioSubcommand, startComposioFuzzMock, withAmbientActiveHours } from './composio-fuzz-mock.ts'
import type { ComposioFuzzMock } from './composio-fuzz-mock.ts'
import { createIsolation, runIsolatedCommand, startIsolatedServer } from './isolated-process.ts'
import { startRealLocalGateway } from './real-local-fixture.ts'

export type FuzzScenarioProfile = 'normal' | 'approval' | 'slow-gate' | 'report' | 'subtask' | 'rich-reply' | 'rich-subtask' | 'composio-write'

export type SandboxState = {
  runId: string
  mode: 'fake-agy' | 'real-agy'
  pid: number
  startedAtMs: number
  gatewayUrl: string
  authToken: string
  opsPort: number | null
  opsToken: string | null
  proxyPort: number
  proxyOrigin: string
  distDir: string
  repoDir?: string
  scenarioPath: string | null
  gateDir: string | null
  gatewayLogPath: string
  wireLogPath: string | null
  lastGateName: string | null
  lastLogOffset: number
  composioBrokerUrl?: string | null
  composioControlUrl?: string | null
  composioControlToken?: string | null
}

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url))
const webDistSource = join(repoRoot, 'apps/web/dist')
const webSrcSource = join(repoRoot, 'apps/web/src')
const sandboxBaseDir = join(tmpdir(), 'hachimi-ui-fuzz')
const latestPointerPath = join(sandboxBaseDir, 'latest.json')
const bootstrapQuery = 'limit=50&taskLimit=20&taskThreads=1&taskThreadsV2=1&taskThreadsV3=1&taskThreadsV4=1&taskThreadsV5=1&taskThreadsV6=1&taskThreadsV7=1'

export async function allocateFreePort(): Promise<number> {
  const listener = createServer().listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const address = listener.address()
  const closed = once(listener, 'close')
  listener.close()
  await closed
  if (!address || typeof address === 'string') throw new Error('Unable to allocate loopback port')
  return address.port
}

async function latestMtimeMs(dir: string): Promise<number> {
  let newest = 0
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      const sub = await latestMtimeMs(full)
      if (sub > newest) newest = sub
    } else if (entry.isFile()) {
      const info = await stat(full)
      if (info.mtimeMs > newest) newest = info.mtimeMs
    }
  }
  return newest
}

export async function isDistFresh(distDir: string, srcDir: string): Promise<boolean> {
  try {
    const indexStat = await stat(join(distDir, 'index.html'))
    const srcMtime = await latestMtimeMs(srcDir)
    return indexStat.mtimeMs >= srcMtime
  } catch {
    return false
  }
}

export function buildFuzzScenario(profile: FuzzScenarioProfile, gateName?: string) {
  const suffix = gateName || `fuzz-gate-${randomBytes(4).toString('hex')}`
  const commonVariants: Record<string, unknown>[] = [
    {
      channel: 'intent',
      steps: [{ type: 'intent_reply', intent: 'none' }],
    },
    {
      channel: 'thread_title',
      steps: [
        {
          type: 'update',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '{"title":"探索子任务","statusLabel":null}' },
          },
        },
      ],
    },
    {
      channel: 'memory_triage',
      steps: [
        {
          type: 'update',
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: '{"shouldExtract":false,"reason":"fuzz_sandbox"}' },
          },
        },
      ],
    },
    ...ambientFuzzVariants(),
  ]

  const defaultWorkerSteps = [
    { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在处理你的请求，' } } },
    { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '这里是隔离沙盒 Worker 的流式输出回复。' } } },
  ]

  let routerSteps: Record<string, unknown>[]
  let workerSteps: Record<string, unknown>[] = defaultWorkerSteps

  if (profile === 'approval') {
    routerSteps = [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好的，我派发后台任务来执行这项操作，执行前会请你确认。' } } },
      {
        type: 'coord_call',
        name: 'dispatch_worker',
        callId: `fuzz-approval-${randomBytes(3).toString('hex')}`,
        input: { dispatchKey: '$unique', title: '外部写入确认任务', instruction: '向目标系统提交变更并在执行前请求审批', complexityScore: 0.7 },
      },
    ]
    workerSteps = [
      {
        type: 'permission',
        toolCall: { toolCallId: `fuzz-perm-${randomBytes(3).toString('hex')}`, kind: 'execute', title: '提交模拟外部变更' },
        options: [
          { name: 'Allow once', kind: 'allow_once', optionId: 'fuzz-allow-once' },
          { name: 'Allow always', kind: 'allow_always', optionId: 'fuzz-allow-always' },
          { name: 'Reject once', kind: 'reject_once', optionId: 'fuzz-reject-once' },
        ],
        rejectedText: '已按你的决定取消该外部操作，未产生任何副作用。',
      },
      { type: 'effect', name: 'fuzz-approved-write' },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已获得批准，模拟外部写入已完成。' } } },
    ]
  } else if (profile === 'slow-gate') {
    routerSteps = [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '收到，已启动慢速后台任务（挂起在闸门等待放行或停止/插话）。' } } },
      {
        type: 'coord_call',
        name: 'dispatch_worker',
        callId: `fuzz-slow-${randomBytes(3).toString('hex')}`,
        input: { dispatchKey: '$unique', title: '长耗时流式任务', instruction: '分阶段输出并等待闸门放行', complexityScore: 0.8 },
      },
    ]
    workerSteps = [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一阶段预览已输出，正在等待外部闸门放行……' } } },
      { type: 'gate', name: suffix },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n\n闸门已放行，后台任务顺利完成。' } } },
    ]
  } else if (profile === 'report') {
    routerSteps = [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在为你整理并生成可下载的 Markdown 报告。' } } },
      {
        type: 'coord_call',
        name: 'dispatch_worker',
        callId: `fuzz-report-${randomBytes(3).toString('hex')}`,
        input: { dispatchKey: '$unique', title: '生成探索报告', instruction: '产出可下载报告文件', complexityScore: 0.7 },
      },
    ]
    workerSteps = [
      { type: 'report', name: 'fuzz-report.md', label: '下载探索报告', content: '# 隔离沙盒探索报告\n\n- 状态：正常\n- 来源：ui-fuzz-sandbox\n' },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '报告已生成，点击上方链接可验证鉴权下载。' } } },
    ]
  } else if (profile === 'rich-reply') {
    const svgChart = [
      '<svg xmlns="http://www.w3.org/2000/svg" width="520" height="220" viewBox="0 0 520 220" fill="none">',
      '<defs>',
      '<linearGradient id="g1" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#4f56d9"/><stop offset="100%" stop-color="#4f56d9" stop-opacity="0.72"/></linearGradient>',
      '<linearGradient id="g2" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#169870"/><stop offset="100%" stop-color="#169870" stop-opacity="0.72"/></linearGradient>',
      '<linearGradient id="g3" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#d18426"/><stop offset="100%" stop-color="#d18426" stop-opacity="0.72"/></linearGradient>',
      '<linearGradient id="g4" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="#7c5cd6"/><stop offset="100%" stop-color="#7c5cd6" stop-opacity="0.78"/></linearGradient>',
      '</defs>',
      '<rect width="520" height="220" rx="14" fill="#fafafc"/>',
      '<text x="24" y="30" fill="#111113" font-family="-apple-system,BlinkMacSystemFont,PingFang SC,system-ui,sans-serif" font-size="13.5" font-weight="600">季度增长趋势</text>',
      '<text x="24" y="47" fill="#626268" font-family="-apple-system,BlinkMacSystemFont,PingFang SC,system-ui,sans-serif" font-size="11.5">核心转化指数 · Q1–Q4</text>',
      '<line x1="24" y1="74" x2="496" y2="74" stroke="#e8e8ee" stroke-dasharray="3 4"/>',
      '<line x1="24" y1="112" x2="496" y2="112" stroke="#e8e8ee" stroke-dasharray="3 4"/>',
      '<line x1="24" y1="150" x2="496" y2="150" stroke="#e8e8ee" stroke-dasharray="3 4"/>',
      '<line x1="24" y1="184" x2="496" y2="184" stroke="#dcdce3"/>',
      '<rect x="54" y="126" width="64" height="58" rx="8" fill="url(#g1)"/>',
      '<rect x="166" y="92" width="64" height="92" rx="8" fill="url(#g2)"/>',
      '<rect x="278" y="106" width="64" height="78" rx="8" fill="url(#g3)"/>',
      '<rect x="390" y="68" width="64" height="116" rx="8" fill="url(#g4)"/>',
      '<path d="M86 114 C132 108, 152 82, 198 82 C244 82, 264 96, 310 94 C356 92, 376 62, 422 58" stroke="#1c1c1e" stroke-width="2" stroke-linecap="round" opacity="0.28"/>',
      '<circle cx="86" cy="114" r="3.5" fill="#4f56d9" stroke="#fafafc" stroke-width="1.5"/>',
      '<circle cx="198" cy="82" r="3.5" fill="#169870" stroke="#fafafc" stroke-width="1.5"/>',
      '<circle cx="310" cy="94" r="3.5" fill="#d18426" stroke="#fafafc" stroke-width="1.5"/>',
      '<circle cx="422" cy="58" r="3.5" fill="#7c5cd6" stroke="#fafafc" stroke-width="1.5"/>',
      '<g font-family="-apple-system,BlinkMacSystemFont,system-ui,sans-serif" font-size="11.5" font-weight="600" fill="#111113" text-anchor="middle">',
      '<text x="86" y="104">58</text><text x="198" y="72">92</text><text x="310" y="84">78</text><text x="422" y="48">116</text>',
      '</g>',
      '<g font-family="-apple-system,BlinkMacSystemFont,system-ui,sans-serif" font-size="11.5" fill="#626268" text-anchor="middle">',
      '<text x="86" y="203">Q1</text><text x="198" y="203">Q2</text><text x="310" y="203">Q3</text><text x="422" y="203">Q4</text>',
      '</g>',
      '</svg>',
    ].join('')
    const widgetHtml = [
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>预算模拟组件</title>',
      '<script src="https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js"></script></head>',
      '<body class="bg-transparent text-[var(--foreground)] antialiased p-0 m-0">',
      '<div class="py-1 space-y-3.5 min-w-0">',
      '  <div class="flex items-start justify-between gap-3 pr-9">',
      '    <div class="min-w-0">',
      '      <strong class="block text-sm font-semibold tracking-tight text-[var(--foreground)]">互动预算器</strong>',
      '      <p class="text-xs text-[var(--muted-foreground)] mt-0.5">拖动倍率或微调基准，实时测算月度预算</p>',
      '    </div>',
      '    <span id="themeBadge" class="shrink-0 inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium border border-[var(--card-border)] bg-[var(--card)] text-[var(--muted-foreground)]">light</span>',
      '  </div>',
      '  <div class="grid grid-cols-1 sm:grid-cols-[1.25fr_1fr] gap-2.5">',
      '    <div class="rounded-xl border border-[var(--card-border)] bg-[var(--card)] px-3.5 py-3 flex flex-col justify-between gap-2.5">',
      '      <div>',
      '        <div class="text-xs text-[var(--muted-foreground)]">预估月度总额</div>',
      '        <div id="amt" class="mt-1 text-2xl font-semibold tracking-tight tabular-nums text-[var(--foreground)]">¥1200</div>',
      '      </div>',
      '      <div class="space-y-1.5">',
      '        <div class="flex h-1.5 w-full overflow-hidden rounded-full bg-[var(--secondary)]">',
      '          <span class="h-full" style="width:52%;background:var(--chart-1)"></span>',
      '          <span class="h-full" style="width:30%;background:var(--chart-2)"></span>',
      '          <span class="h-full" style="width:18%;background:var(--chart-3)"></span>',
      '        </div>',
      '        <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--muted-foreground)]">',
      '          <span class="inline-flex items-center gap-1"><i class="inline-block size-2 rounded-full" style="background:var(--chart-1)"></i>算力 52%</span>',
      '          <span class="inline-flex items-center gap-1"><i class="inline-block size-2 rounded-full" style="background:var(--chart-2)"></i>存储 30%</span>',
      '          <span class="inline-flex items-center gap-1"><i class="inline-block size-2 rounded-full" style="background:var(--chart-3)"></i>预留 18%</span>',
      '        </div>',
      '      </div>',
      '    </div>',
      '    <div class="rounded-xl border border-[var(--card-border)] bg-[var(--card)] px-3.5 py-3 flex flex-col justify-center gap-2 text-xs">',
      '      <div class="flex items-center justify-between gap-2"><span class="text-[var(--muted-foreground)]">基准单价</span><span id="baseVal" class="font-medium tabular-nums text-[var(--foreground)]">¥1200</span></div>',
      '      <div class="flex items-center justify-between gap-2"><span class="text-[var(--muted-foreground)]">规模倍率</span><span id="scaleVal" class="font-medium tabular-nums text-[var(--foreground)]">1x</span></div>',
      '      <div class="pt-1.5 border-t border-[var(--border)] flex items-center justify-between gap-2"><span class="text-[var(--muted-foreground)]">年化估算</span><span id="yearVal" class="font-semibold tabular-nums text-[var(--foreground)]">¥14400</span></div>',
      '    </div>',
      '  </div>',
      '  <div class="pt-3 border-t border-[var(--card-border)] space-y-2">',
      '    <div class="flex items-center justify-between text-xs">',
      '      <label for="rng" class="text-[var(--muted-foreground)] font-medium">团队规模档位</label>',
      '      <span id="tierLabel" class="font-medium tabular-nums text-[var(--foreground)]">1x · 标准</span>',
      '    </div>',
      '    <input id="rng" type="range" min="1" max="5" value="1" class="w-full" />',
      '    <div class="flex justify-between text-xs tabular-nums text-[var(--muted-foreground)]"><span>1x</span><span>2x</span><span>3x</span><span>4x</span><span>5x</span></div>',
      '  </div>',
      '  <div class="flex flex-wrap items-center justify-between gap-2 pt-0.5">',
      '    <div class="flex items-center gap-2">',
      '      <button id="inc" type="button" class="px-3 py-1.5 rounded-lg text-xs font-medium bg-[var(--primary)] text-[var(--primary-foreground)] hover:opacity-90">+100</button>',
      '      <button id="resetBtn" type="button" class="px-2.5 py-1.5 rounded-lg text-xs font-medium border border-[var(--card-border)] bg-[var(--card)] text-[var(--muted-foreground)] hover:text-[var(--foreground)] hover:bg-[var(--accent)]">重置</button>',
      '    </div>',
      '    <a href="https://example.com/docs" class="text-xs font-medium text-[var(--link)] hover:underline">参考文档</a>',
      '  </div>',
      '</div>',
      '<script>',
      'let base=1200;',
      'const tiers=["标准","成长","团队","企业","旗舰"];',
      'const rng=document.getElementById("rng"),amt=document.getElementById("amt"),inc=document.getElementById("inc"),resetBtn=document.getElementById("resetBtn"),badge=document.getElementById("themeBadge"),baseVal=document.getElementById("baseVal"),scaleVal=document.getElementById("scaleVal"),yearVal=document.getElementById("yearVal"),tierLabel=document.getElementById("tierLabel");',
      'function paint(){',
      '  const mult=Number(rng.value)||1;',
      '  const total=Math.round(base*mult);',
      '  amt.textContent="¥"+total;',
      '  baseVal.textContent="¥"+base;',
      '  scaleVal.textContent=mult+"x";',
      '  yearVal.textContent="¥"+(total*12);',
      '  tierLabel.textContent=mult+"x · "+(tiers[mult-1]||"自定义");',
      '  badge.textContent=document.documentElement.classList.contains("dark")?"dark":"light";',
      '}',
      'rng.addEventListener("input",paint);',
      'inc.addEventListener("click",()=>{base+=100;paint();});',
      'resetBtn.addEventListener("click",()=>{base=1200;rng.value="1";paint();});',
      'window.addEventListener("themechange",paint);',
      'paint();',
      '</script></body></html>',
    ].join('')
    const standaloneHtml = [
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>季度全景看板</title>',
      '<script src="https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js"></script></head>',
      '<body class="bg-transparent text-[var(--foreground)] antialiased p-0 m-0">',
      '<div class="space-y-4 min-w-0">',
      '  <div class="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[var(--card-border)]">',
      '    <div>',
      '      <h1 class="text-lg font-semibold tracking-tight">季度全景看板</h1>',
      '      <p class="text-xs text-[var(--muted-foreground)] mt-0.5">核心增长、响应延迟与交付健康度实时视图</p>',
      '    </div>',
      '    <div class="flex items-center gap-2.5">',
      '      <span id="out" class="text-xs font-mono tabular-nums px-2.5 py-1 rounded-full border border-[var(--card-border)] bg-[var(--secondary)] text-[var(--muted-foreground)]">ready</span>',
      '      <button id="ping" type="button" class="px-3.5 py-1.5 rounded-lg bg-[var(--primary)] text-[var(--primary-foreground)] text-xs font-medium hover:opacity-90">刷新指标</button>',
      '    </div>',
      '  </div>',
      '  <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">',
      '    <div class="rounded-xl border border-[var(--card-border)] bg-[var(--card)] px-4 py-3.5 space-y-1">',
      '      <div class="text-xs text-[var(--muted-foreground)]">季度活跃用户</div>',
      '      <div id="kpiUsers" class="text-2xl font-semibold tracking-tight tabular-nums">48,920</div>',
      '      <div class="text-xs font-medium tabular-nums" style="color:var(--success)">+14.2% 较上季</div>',
      '    </div>',
      '    <div class="rounded-xl border border-[var(--card-border)] bg-[var(--card)] px-4 py-3.5 space-y-1">',
      '      <div class="text-xs text-[var(--muted-foreground)]">P95 响应延迟</div>',
      '      <div id="kpiLatency" class="text-2xl font-semibold tracking-tight tabular-nums">142 ms</div>',
      '      <div class="text-xs font-medium tabular-nums" style="color:var(--chart-1)">-18 ms 持续优化</div>',
      '    </div>',
      '    <div class="rounded-xl border border-[var(--card-border)] bg-[var(--card)] px-4 py-3.5 space-y-1">',
      '      <div class="text-xs text-[var(--muted-foreground)]">交付达标率</div>',
      '      <div id="kpiSla" class="text-2xl font-semibold tracking-tight tabular-nums">99.4%</div>',
      '      <div class="text-xs font-medium tabular-nums" style="color:var(--chart-2)">SLA 稳定达标</div>',
      '    </div>',
      '  </div>',
      '  <div class="rounded-xl border border-[var(--card-border)] bg-[var(--card)] px-4 py-3.5 space-y-2.5">',
      '    <div class="flex flex-wrap items-center justify-between gap-2">',
      '      <span class="text-sm font-semibold">月度完成度分布</span>',
      '      <div class="flex items-center gap-3 text-xs text-[var(--muted-foreground)]">',
      '        <span class="inline-flex items-center gap-1.5"><i class="inline-block size-2 rounded-full" style="background:var(--chart-1)"></i>核心流量</span>',
      '        <span class="inline-flex items-center gap-1.5"><i class="inline-block size-2 rounded-full" style="background:var(--chart-2)"></i>转化达成</span>',
      '      </div>',
      '    </div>',
      '    <svg id="bars" viewBox="0 0 680 144" class="w-full h-auto block"></svg>',
      '  </div>',
      '  <div class="rounded-xl border border-[var(--card-border)] bg-[var(--card)] overflow-x-auto">',
      '    <table>',
      '      <thead><tr><th>模块</th><th>目标值</th><th>当前进度</th><th>状态</th></tr></thead>',
      '      <tbody>',
      '        <tr><td>前端交互体验</td><td>98.0%</td><td id="row1">99.2%</td><td style="color:var(--success)">正常</td></tr>',
      '        <tr><td>网关流式吞吐</td><td>1,200 req/s</td><td id="row2">1,340 req/s</td><td style="color:var(--chart-1)">领先</td></tr>',
      '        <tr><td>沙箱安全拦截</td><td>100%</td><td>100%</td><td style="color:var(--chart-2)">通过</td></tr>',
      '      </tbody>',
      '    </table>',
      '  </div>',
      '</div>',
      '<script>',
      'let n=0;',
      'const series=[[68,54],[82,70],[76,66],[94,84],[88,78],[96,90]];',
      'const months=["1月","2月","3月","4月","5月","6月"];',
      'function drawChart(){',
      '  const cs=getComputedStyle(document.documentElement);',
      '  const c1=cs.getPropertyValue("--chart-1").trim()||"#4f56d9";',
      '  const c2=cs.getPropertyValue("--chart-2").trim()||"#169870";',
      '  const grid=cs.getPropertyValue("--border").trim()||"rgba(17,17,19,0.08)";',
      '  const muted=cs.getPropertyValue("--muted-foreground").trim()||"#626268";',
      '  const svg=document.getElementById("bars");',
      '  const parts=[',
      '    `<line x1="16" y1="24" x2="664" y2="24" stroke="${grid}" stroke-dasharray="3 4"/>`,',
      '    `<line x1="16" y1="68" x2="664" y2="68" stroke="${grid}" stroke-dasharray="3 4"/>`,',
      '    `<line x1="16" y1="112" x2="664" y2="112" stroke="${grid}"/>`,',
      '  ];',
      '  series.forEach((pair,i)=>{',
      '    const x=42+i*104;',
      '    const h1=Math.min(96,Math.round((pair[0]+(n%3)*2)*0.94));',
      '    const h2=Math.min(96,Math.round((pair[1]+(n%3)*3)*0.94));',
      '    parts.push(`<rect x="${x}" y="${112-h1}" width="26" height="${h1}" rx="6" fill="${c1}" opacity="0.88"/>`);',
      '    parts.push(`<rect x="${x+32}" y="${112-h2}" width="26" height="${h2}" rx="6" fill="${c2}" opacity="0.88"/>`);',
      '    parts.push(`<text x="${x+29}" y="134" text-anchor="middle" font-size="12" fill="${muted}">${months[i]}</text>`);',
      '  });',
      '  svg.innerHTML=parts.join("");',
      '}',
      'document.getElementById("ping").addEventListener("click",()=>{',
      '  n++;',
      '  document.getElementById("out").textContent="refreshed #"+n;',
      '  document.getElementById("kpiUsers").textContent=(48920+n*135).toLocaleString("en-US");',
      '  document.getElementById("kpiLatency").textContent=Math.max(118,142-n*2)+" ms";',
      '  document.getElementById("row2").textContent=(1340+n*15).toLocaleString("en-US")+" req/s";',
      '  drawChart();',
      '});',
      'window.addEventListener("themechange",drawChart);',
      'drawChart();',
      '</script></body></html>',
    ].join('')
    routerSteps = [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好的，我为你生成图表、交互预算组件与确认卡片。' } } },
      {
        type: 'coord_call',
        name: 'dispatch_worker',
        callId: `fuzz-rich-${randomBytes(3).toString('hex')}`,
        input: { dispatchKey: '$unique', title: '生成富消息图表与交互组件', instruction: '产出图表、内嵌组件、独立看板和选择卡片', complexityScore: 0.7 },
      },
    ]
    workerSteps = [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在准备图表与交互组件…\n' } } },
      { type: 'report', name: 'trend.svg', label: '趋势图', content: svgChart, embed: 'image' },
      { type: 'report', name: 'budget.html', label: '预算模拟组件', content: widgetHtml, embed: 'agent-embed' },
      { type: 'report', name: 'dashboard.html', label: '打开季度全景看板', content: standaloneHtml, embed: 'none' },
      {
        type: 'show_card',
        server: 'hachimi_workbench',
        card: {
          title: '发布方案选择',
          body: '请根据上方图表与模拟结果选择执行策略：',
          fields: [{ label: '影响范围', value: '全量前端 + 网关' }, { label: '预计耗时', value: '15 分钟' }],
          choice: {
            mode: 'single',
            allowOther: true,
            options: [
              { id: 'rollout', label: '立即灰度发布', description: '先放 20% 流量', recommended: true },
              { id: 'hold', label: '延后到明早', description: '避开晚高峰' },
            ],
          },
          actions: [{ id: 'docs', kind: 'open_url', label: '查看说明', url: 'https://example.com/release', variant: 'ghost' }],
        },
      },
      {
        type: 'show_card',
        server: 'hachimi_workbench',
        card: {
          title: '附加核对项（多选）',
          choice: {
            mode: 'multi',
            submitLabel: '确认勾选',
            options: [
              { id: 'cache', label: '清理静态缓存' },
              { id: 'notify', label: '发送变更通知' },
              { id: 'backup', label: '保留回滚快照' },
            ],
          },
        },
      },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n\n以上是内嵌 SVG 趋势图、交互预算组件、[打开季度全景看板](reports/dashboard.html) 以及两张确认卡片。' } } },
    ]
  } else if (profile === 'rich-subtask') {
    routerSteps = [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好的，我帮你开启独立协作子会话，完成后会带选项卡片向你汇报。' } } },
      {
        type: 'coord_call',
        name: 'open_task_thread',
        callId: `fuzz-thread-${randomBytes(3).toString('hex')}`,
        input: { title: '富消息联调子会话', initialBrief: '分析当前模块并给出两个可选改造方案' },
      },
    ]
    workerSteps = [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在排查模块依赖，稍后给出方案……' } } },
      { type: 'gate', name: suffix },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n\n子会话已完成初步排查，存在两个方案需要你拍板：A) 渐进重构；B) 保持兼容层。' } } },
    ]
  } else if (profile === 'composio-write') {
    const write = composioWriteSteps()
    routerSteps = write.routerSteps
    workerSteps = write.workerSteps
  } else if (profile === 'subtask') {
    routerSteps = [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已在主会话收到，你可以切换至子会话继续分步流式探索。' } } },
    ]
    workerSteps = [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '【子会话流式块 1】已读取上下文，准备分析……\n' } } },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '【子会话流式块 2】分析完毕，可以进行 `/compact` 或继续追问。' } } },
    ]
  } else {
    routerSteps = [
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '你好！这是隔离沙盒 Router 的第一段流式预览，' } } },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '紧接着是第二段正式回复，方便你在界面验证 Markdown、换行与预览收口。' } } },
    ]
  }

  const eventSteps = profile === 'rich-subtask'
    ? [
      {
        type: 'show_card',
        server: 'hachimi_coord',
        card: {
          title: '子会话等待你拍板',
          body: '子会话「富消息联调子会话」已完成排查，请选择下一步方案：',
          choice: {
            mode: 'single',
            allowOther: true,
            options: [
              { id: 'opt_a', label: '方案 A：渐进重构', recommended: true },
              { id: 'opt_b', label: '方案 B：保留兼容层' },
            ],
          },
          actions: [{ id: 'jump', kind: 'open_thread', label: '进入子会话', threadSessionId: '$event_thread', variant: 'ghost' }],
        },
      },
      { type: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '子会话已整理好两个方案，可以直接在下方卡片一键拍板，或点右上角进入子会话细聊。' } } },
    ]
    : undefined

  return {
    gateName: profile === 'slow-gate' || profile === 'rich-subtask' ? suffix : null,
    scenario: {
      usage: true,
      steps: workerSteps,
      variants: [
        ...commonVariants,
        ...(eventSteps ? [{ channel: 'router', contains: '<subsession_finished>', steps: eventSteps }] : []),
        { channel: 'router', steps: routerSteps },
        { channel: 'worker', steps: workerSteps },
      ],
    },
  }
}

export async function writeScenarioAtomically(scenarioPath: string, scenario: object): Promise<void> {
  const tempPath = `${scenarioPath}.tmp.${randomBytes(6).toString('hex')}`
  await writeFile(tempPath, JSON.stringify(scenario, null, 2), { mode: 0o600 })
  await rename(tempPath, scenarioPath)
}

export async function issueOpsPairing(opsPort: number, opsToken: string, proxyOrigin: string, label: string, role: 'owner' | 'device') {
  const res = await fetch(`http://127.0.0.1:${opsPort}/api/pairing/create`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + opsToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ label, role, url: proxyOrigin }),
    signal: AbortSignal.timeout(5000),
  })
  if (res.status !== 201) {
    throw new Error(`Ops pairing creation failed (${res.status}): ${await res.text()}`)
  }
  return pairingCreateResponseSchema.parse(await res.json())
}

export async function issueLocalPairing(gatewayUrl: string, authToken: string, proxyOrigin: string, label: string, role: 'owner' | 'device') {
  const res = await fetch(`${gatewayUrl}/api/pairing/create`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + authToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ label, role, url: proxyOrigin }),
    signal: AbortSignal.timeout(5000),
  })
  if (res.status !== 201 && res.status !== 200) {
    throw new Error(`Local pairing creation failed (${res.status}): ${await res.text()}`)
  }
  return pairingCreateResponseSchema.parse(await res.json())
}

async function saveSandboxState(statePath: string, state: SandboxState): Promise<void> {
  const tmp = `${statePath}.tmp.${randomBytes(4).toString('hex')}`
  await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600 })
  await rename(tmp, statePath)
  await chmod(statePath, 0o600).catch(() => {})
}

async function loadSandboxState(runId?: string): Promise<{ statePath: string; state: SandboxState }> {
  let statePath: string
  if (runId) {
    statePath = join(sandboxBaseDir, runId, 'state.json')
  } else {
    const pointer = JSON.parse(await readFile(latestPointerPath, 'utf8')) as { statePath: string }
    statePath = pointer.statePath
  }
  const state = JSON.parse(await readFile(statePath, 'utf8')) as SandboxState
  return { statePath, state }
}

export async function collectXray(state: SandboxState, statePath?: string) {
  const headers = {
    Authorization: 'Bearer ' + state.authToken,
    'Accept-Language': '*',
  }
  const [bootRes, tasksRes] = await Promise.all([
    fetch(`${state.gatewayUrl}/api/primary/bootstrap?${bootstrapQuery}`, { headers, signal: AbortSignal.timeout(5000) }),
    fetch(`${state.gatewayUrl}/api/primary/tasks?view=panel&limit=20&offset=0`, { headers, signal: AbortSignal.timeout(5000) }),
  ])
  if (!bootRes.ok) throw new Error(`Bootstrap xray failed (${bootRes.status})`)
  if (!tasksRes.ok) throw new Error(`Task panel xray failed (${tasksRes.status})`)

  const bootstrap = primaryBootstrapSchema.parse(await bootRes.json())
  const taskPanel = taskPanelResponseSchema.parse(await tasksRes.json())

  let newGatewayLog = ''
  try {
    const fullLog = await readFile(state.gatewayLogPath, 'utf8')
    const offset = Math.min(state.lastLogOffset, fullLog.length)
    newGatewayLog = fullLog.slice(offset)
    if (statePath && fullLog.length !== state.lastLogOffset) {
      await saveSandboxState(statePath, { ...state, lastLogOffset: fullLog.length })
    }
  } catch {
    // Log file may not exist yet.
  }

  let recentWireEvents: string[] = []
  if (state.wireLogPath) {
    try {
      const rawWire = await readFile(state.wireLogPath, 'utf8')
      recentWireEvents = rawWire
        .trim()
        .split('\n')
        .filter(Boolean)
        .slice(-15)
        .map((line) => (line.length > 240 ? line.slice(0, 240) + '…' : line))
    } catch {
      // Wire log may not exist before first ACP turn.
    }
  }

  let modelUsage: unknown = null
  if (state.mode === 'real-agy') {
    try {
      const usageRes = await fetch(
        `${state.gatewayUrl}/api/v2/model-usage?fromMs=${state.startedAtMs}&toMs=${Date.now() + 1000}`,
        { headers, signal: AbortSignal.timeout(5000) },
      )
      if (usageRes.ok) modelUsage = await usageRes.json()
    } catch {
      // Ignore model-usage telemetry errors in xray.
    }
  }

  const composioXray = await collectComposioXray(state, headers, bootstrap)

  return {
    runId: state.runId,
    mode: state.mode,
    sessionId: bootstrap.session.id,
    tailMessageCount: bootstrap.tailMessages.length,
    lastSeq: bootstrap.tailMessages.at(-1)?.seq ?? 0,
    activeTasks: taskPanel.tasks.map((t) => ({
      id: t.id,
      generation: t.generation,
      source: t.source,
      executionStatus: t.executionStatus,
      hasPendingApproval: t.hasPendingApproval,
    })),
    pendingPermissions: bootstrap.pendingPermissions.map((p) => ({
      id: p.id,
      turnId: p.turnId,
      status: p.status,
      action: p.action ?? null,
    })),
    receipts: bootstrap.pendingReceipts.map((r) => ({
      id: r.id,
      turnId: r.turnId,
      status: r.status,
    })),
    taskThreads: (bootstrap.taskThreads ?? []).map((th) => ({
      sessionId: th.sessionId,
      status: th.status,
      title: th.title,
    })),
    lastGateName: state.lastGateName,
    gatewayLogDelta: newGatewayLog.slice(-4000),
    recentWireEvents,
    ...(modelUsage !== null ? { modelUsage } : {}),
    ...composioXray,
  }
}

async function runStart(rawArgs: string[]) {
  const { values } = parseArgs({
    args: rawArgs,
    options: {
      'skip-build-check': { type: 'boolean', default: false },
      'real-agy': { type: 'boolean', default: false },
      'with-composio-mock': { type: 'boolean', default: false },
      'run-id': { type: 'string' },
    },
  })

  if (values['real-agy'] && values['with-composio-mock']) {
    throw new Error('--with-composio-mock is only supported in fake-agy mode (omit --real-agy)')
  }

  if (!values['skip-build-check'] && !(await isDistFresh(webDistSource, webSrcSource))) {
    const built = await runIsolatedCommand('pnpm', ['build:web'], { cwd: repoRoot, env: process.env })
    if (built.exitCode !== 0) {
      throw new Error(`pnpm build:web failed (${String(built.exitCode)}): ${(built.errors || built.output).slice(-1000)}`)
    }
  }

  const runId = values['run-id'] || `hachimi-fuzz-${Date.now()}-${randomBytes(3).toString('hex')}`
  const stateDir = join(sandboxBaseDir, runId)
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  const statePath = join(stateDir, 'state.json')

  if (values['real-agy']) {
    const proxyPort = await allocateFreePort()
    const proxyOrigin = `http://127.0.0.1:${proxyPort}`
    const distDir = join(stateDir, 'dist')
    const gatewayLogPath = join(stateDir, 'gateway.log')
    await cp(webDistSource, distDir, { recursive: true })
    const gateway = await startRealLocalGateway(runId, { gatewayLogPath, publicOrigin: proxyOrigin })
    try {
      const pairing = await issueLocalPairing(gateway.url, gateway.authToken, proxyOrigin, 'UI Fuzz Real Owner', 'owner')
      const state: SandboxState = {
        runId,
        mode: 'real-agy',
        pid: process.pid,
        startedAtMs: Date.now(),
        gatewayUrl: gateway.url,
        authToken: gateway.authToken,
        opsPort: null,
        opsToken: null,
        proxyPort,
        proxyOrigin,
        distDir,
        repoDir: gateway.repoDir,
        scenarioPath: null,
        gateDir: null,
        gatewayLogPath,
        wireLogPath: null,
        lastGateName: null,
        lastLogOffset: 0,
      }
      await saveSandboxState(statePath, state)
      await writeFile(latestPointerPath, JSON.stringify({ runId, statePath }, null, 2), { mode: 0o600 })
      await chmod(latestPointerPath, 0o600).catch(() => {})

      const recommendedProxyArgs = [
        `--port ${proxyPort}`,
        `--static-dir ${distDir}`,
        `--target ${gateway.url}`,
        '--api-prefix /api,/health,/ws,/mcp-oauth/callback',
        '--ws-mitm-path /ws',
        `--pass-heartbeat '"type":"ping"','"type":"pong"'`,
      ].join(' ')

      process.stdout.write(JSON.stringify({
        ready: true,
        mode: 'real-agy',
        runId,
        proxyPort,
        proxyOrigin,
        gatewayUrl: gateway.url,
        distDir,
        repoDir: gateway.repoDir,
        pairingCode: pairing.pairing,
        recommendedProxyArgs,
        streamHints: {
          primary: '"type":"reply.preview"',
          subsession: '"type":"turn.stream"',
          permission: '"type":"permission.updated"',
          finalMessage: '"type":"message.created"',
          recommendedHoldTimeoutMs: 90000,
        },
      }) + '\n')

      let stopping = false
      const shutdown = async () => {
        if (stopping) return
        stopping = true
        await gateway.stop().catch(() => {})
        await rm(stateDir, { recursive: true, force: true }).catch(() => {})
        process.exit(0)
      }
      process.once('SIGINT', () => { void shutdown() })
      process.once('SIGTERM', () => { void shutdown() })
      return
    } catch (error) {
      await gateway.stop().catch(() => {})
      await rm(stateDir, { recursive: true, force: true }).catch(() => {})
      throw error
    }
  }

  const isolation = await createIsolation()
  const distDir = join(isolation.root, 'dist')
  const scenarioPath = join(isolation.root, 'scenario.json')
  const dumpPath = join(isolation.root, 'fake-agy-dump.json')
  const gatewayLogPath = join(isolation.root, 'gateway.log')
  const wireLogPath = join(isolation.root, 'wire.log')
  let composioMock: ComposioFuzzMock | null = null

  try {
    await cp(webDistSource, distDir, { recursive: true })
    const initial = buildFuzzScenario('normal')
    await writeScenarioAtomically(scenarioPath, initial.scenario)

    let vaultKeysPath: string | undefined
    if (values['with-composio-mock']) {
      vaultKeysPath = await provisionTempVaultKeys(isolation.root)
      composioMock = await startComposioFuzzMock()
    }

    const [proxyPort, opsPort] = await Promise.all([allocateFreePort(), allocateFreePort()])
    const proxyOrigin = `http://127.0.0.1:${proxyPort}`
    const opsToken = randomBytes(24).toString('base64url')

    const serverIsolation = composioMock ? withAmbientActiveHours(isolation) : isolation

    let logWriteChain = Promise.resolve()
    const server = await startIsolatedServer(serverIsolation, 'http://127.0.0.1:9000', {
      routerEnabled: true,
      workerSlots: 2,
      ...(composioMock ? { localMode: true, composioBrokerUrl: composioMock.brokerUrl, vaultKeysPath } : {}),
      ops: { port: opsPort, token: opsToken, publicOrigin: proxyOrigin },
      fakeAgy: { scenarioPath, dumpPath, gateDir: isolation.gateDir },
      fakeWireLog: wireLogPath,
      onOutput(chunk) {
        logWriteChain = logWriteChain.then(() => appendFile(gatewayLogPath, chunk, { mode: 0o600 })).catch(() => {})
      },
    })

    const pairing = await issueOpsPairing(opsPort, opsToken, proxyOrigin, 'UI Fuzz Owner', 'owner')

    const state: SandboxState = {
      runId,
      mode: 'fake-agy',
      pid: process.pid,
      startedAtMs: Date.now(),
      gatewayUrl: server.url,
      authToken: server.authToken,
      opsPort,
      opsToken,
      proxyPort,
      proxyOrigin,
      distDir,
      scenarioPath,
      gateDir: isolation.gateDir,
      gatewayLogPath,
      wireLogPath,
      lastGateName: initial.gateName,
      lastLogOffset: 0,
      ...(composioMock ? { composioBrokerUrl: composioMock.brokerUrl, composioControlUrl: composioMock.controlUrl, composioControlToken: composioMock.controlToken } : {}),
    }
    await saveSandboxState(statePath, state)
    await writeFile(latestPointerPath, JSON.stringify({ runId, statePath }, null, 2), { mode: 0o600 })
    await chmod(latestPointerPath, 0o600).catch(() => {})

    const recommendedProxyArgs = [
      `--port ${proxyPort}`,
      `--static-dir ${distDir}`,
      `--target ${server.url}`,
      '--api-prefix /api,/health,/ws,/mcp-oauth/callback',
      '--ws-mitm-path /ws',
      `--pass-heartbeat '"type":"ping"','"type":"pong"'`,
    ].join(' ')

    process.stdout.write(JSON.stringify({
      ready: true,
      runId,
      proxyPort,
      proxyOrigin,
      gatewayUrl: server.url,
      distDir,
      pairingCode: pairing.pairing,
      recommendedProxyArgs,
      ...(composioMock ? { composioBrokerUrl: composioMock.brokerUrl, composioControlUrl: composioMock.controlUrl } : {}),
      streamHints: {
        primary: '"type":"reply.preview"',
        subsession: '"type":"turn.stream"',
        permission: '"type":"permission.updated"',
        finalMessage: '"type":"message.created"',
        recommendedHoldTimeoutMs: 90000,
      },
    }) + '\n')

    let stopping = false
    const shutdown = async () => {
      if (stopping) return
      stopping = true
      await server.stop('SIGTERM', 3000).catch(() => {})
      await composioMock?.close().catch(() => {})
      await logWriteChain
      await isolation.cleanup().catch(() => {})
      await rm(stateDir, { recursive: true, force: true }).catch(() => {})
      process.exit(0)
    }
    process.once('SIGINT', () => { void shutdown() })
    process.once('SIGTERM', () => { void shutdown() })
  } catch (error) {
    await composioMock?.close().catch(() => {})
    await isolation.cleanup().catch(() => {})
    await rm(stateDir, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

async function main() {
  const [, , subcmd, ...rawArgs] = process.argv
  if (!subcmd || subcmd === '--help' || subcmd === '-h') {
    process.stdout.write([
      'Usage: ui-fuzz-sandbox.ts <command> [options]',
      'Commands:',
      '  start                    Start foreground isolated Hachimi gateway + frozen dist + preallocated proxyPort (--with-composio-mock, --real-agy)',
      '  xray                     Read isolated gateway REST state, gateway stderr delta, ACP wire log tail, and Composio/Ambient state',
      '  next-turn                Atomically switch fake-agy scenario profile (normal|approval|slow-gate|report|subtask|rich-reply|rich-subtask|composio-write)',
      '  release-gate             Release pending fake-agy gate (--name <gate> or latest)',
      '  pair                     Issue an additional one-time pairing code bound to proxyOrigin',
      '  composio-connect         Connect a mock Composio toolkit (--toolkit <gmail|github|googlecalendar|slack|notion|linear|googledrive> [--alias <label>] [--grant-writes])',
      '  composio-complete-oauth  Complete pending mock OAuth links initiated via Settings -> Apps UI',
      '  composio-emit-event      Emit a synthetic external event into mock Composio world and trigger ambient sync (--toolkit gmail [--subject] [--from] [--snippet])',
      '  composio-disconnect      Disconnect a mock Composio account (--account-id <id> | --toolkit <slug>)',
      '  stop                     Stop running sandbox process',
    ].join('\n') + '\n')
    return
  }

  if (subcmd === 'start') {
    await runStart(rawArgs)
    return
  }

  if (subcmd === 'xray') {
    const { values } = parseArgs({ args: rawArgs, options: { 'run-id': { type: 'string' } } })
    const { statePath, state } = await loadSandboxState(values['run-id'])
    process.stdout.write(JSON.stringify(await collectXray(state, statePath), null, 2) + '\n')
    return
  }

  if (subcmd === 'next-turn') {
    const profile = rawArgs[0] as FuzzScenarioProfile | undefined
    const rest = rawArgs.slice(1)
    if (!profile || !['normal', 'approval', 'slow-gate', 'report', 'subtask', 'rich-reply', 'rich-subtask', 'composio-write'].includes(profile)) {
      throw new Error('Usage: next-turn <normal|approval|slow-gate|report|subtask|rich-reply|rich-subtask|composio-write> [--run-id <id>]')
    }
    const { values } = parseArgs({ args: rest, options: { 'run-id': { type: 'string' } } })
    const { statePath, state } = await loadSandboxState(values['run-id'])
    if (!state.scenarioPath) throw new Error('next-turn is only supported in fake-agy mode')
    const built = buildFuzzScenario(profile)
    await writeScenarioAtomically(state.scenarioPath, built.scenario)
    await saveSandboxState(statePath, { ...state, lastGateName: built.gateName })
    process.stdout.write(JSON.stringify({ ok: true, profile, gateName: built.gateName }) + '\n')
    return
  }

  if (await runComposioSubcommand(subcmd, rawArgs, loadSandboxState)) {
    return
  }

  if (subcmd === 'release-gate') {
    const { values } = parseArgs({
      args: rawArgs,
      options: {
        'run-id': { type: 'string' },
        name: { type: 'string' },
      },
    })
    const { state } = await loadSandboxState(values['run-id'])
    if (!state.gateDir) throw new Error('release-gate is only supported in fake-agy mode')
    const gate = values.name || state.lastGateName
    if (!gate) throw new Error('No gate name provided and no active lastGateName recorded')
    await writeFile(join(state.gateDir, `${gate}.release`), 'release\n')
    process.stdout.write(JSON.stringify({ released: true, gate }) + '\n')
    return
  }

  if (subcmd === 'pair') {
    const { values } = parseArgs({
      args: rawArgs,
      options: {
        'run-id': { type: 'string' },
        label: { type: 'string', default: 'UI Fuzz Device' },
        role: { type: 'string', default: 'owner' },
      },
    })
    const role = values.role === 'device' ? 'device' : 'owner'
    const { state } = await loadSandboxState(values['run-id'])
    const pairing = state.mode === 'real-agy'
      ? await issueLocalPairing(state.gatewayUrl, state.authToken, state.proxyOrigin, values.label, role)
      : await issueOpsPairing(state.opsPort!, state.opsToken!, state.proxyOrigin, values.label, role)
    process.stdout.write(JSON.stringify({ pairingCode: pairing.pairing, url: state.proxyOrigin, role }) + '\n')
    return
  }

  if (subcmd === 'stop') {
    const { values } = parseArgs({ args: rawArgs, options: { 'run-id': { type: 'string' } } })
    const { state } = await loadSandboxState(values['run-id'])
    let stopped = false
    if (state.pid > 1) {
      try {
        process.kill(state.pid, 'SIGTERM')
        stopped = true
      } catch {
        // Already exited.
      }
    }
    process.stdout.write(JSON.stringify({ stopped, runId: state.runId }) + '\n')
    return
  }

  throw new Error(`Unknown command: ${subcmd}`)
}

if (import.meta.main) {
  await main()
}
