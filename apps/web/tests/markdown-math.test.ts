// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mergeMathBlocks, normalizeMarkdownMath } from '../src/framework/vendor/prompt-kit/markdown-math.ts'
import { Markdown } from '../src/framework/vendor/prompt-kit/markdown.tsx'
import { AssistantMarkdown } from '../src/product/AssistantMarkdown.tsx'
import { WidgetFrame } from '../src/product/WidgetFrame.tsx'
import { marked } from 'marked'

function setupDom() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  return {
    container,
    render: (node: React.ReactElement) => act(async () => {
      root.render(node)
    }),
    cleanup: () => act(async () => {
      root.unmount()
    }),
  }
}

function visibleTextWithoutMathMl(root: HTMLElement): string {
  const clone = root.cloneNode(true) as HTMLElement
  for (const el of clone.querySelectorAll('.katex-mathml')) {
    el.remove()
  }
  return clone.textContent ?? ''
}

beforeEach(() => {
  document.body.innerHTML = ''
})

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('Markdown KaTeX math rendering', () => {
  it('renders inline $...$ and \\(...\\) formulas as KaTeX with zero raw LaTeX leakage', async () => {
    const dom = setupDom()
    const markdown = [
      'TD 误差定义为 $\\delta_t$，当前价值估计为 $V_\\phi(s_t)$，目标值为 $r_t + \\gamma V_\\phi(s_{t+1})$。',
      '当$\\delta_t > 0$时，策略梯度更新为 $\\nabla_\\theta \\log \\pi_\\theta(a_t|s_t) \\cdot \\delta_t$。',
      '也支持括号写法：\\(\\alpha_t = 0.01\\) 与 \\(2x + 1 = 5\\)。',
    ].join('\n')

    await dom.render(createElement(AssistantMarkdown, { text: markdown }))

    const katexNodes = [...dom.container.querySelectorAll('.katex')]
    expect(katexNodes.length).toBeGreaterThanOrEqual(7)
    expect(dom.container.querySelectorAll('.katex-display')).toHaveLength(0)

    const visible = visibleTextWithoutMathMl(dom.container)
    expect(visible).not.toContain('\\delta_t')
    expect(visible).not.toContain('\\gamma')
    expect(visible).not.toContain('\\nabla_\\theta')
    expect(visible).not.toContain('\\pi_\\theta')
    expect(visible).not.toContain('\\alpha_t')
    expect(visible).not.toContain('$')
    expect(visible).toContain('δ')
    expect(visible).toContain('∇')
    expect(visible).toContain('π')

    await dom.cleanup()
  })

  it('renders single-line $$...$$, multi-line $$...$$ (even with blank lines), and \\[...\\] as .katex-display blocks', async () => {
    const dom = setupDom()
    const markdown = [
      '单行独立公式：',
      '$$\\delta_t = r_t + \\gamma V_\\phi(s_{t+1}) - V_\\phi(s_t)$$',
      '',
      '多行块公式（含内部空行）：',
      '$$',
      'A^{\\pi}(s_t, a_t) = Q^{\\pi}(s_t, a_t)',
      '',
      '- V^{\\pi}(s_t)',
      '$$',
      '',
      '方括号展示公式：',
      '\\[',
      'J(\\theta) = \\mathbb{E}_{\\tau \\sim \\pi_\\theta} [R(\\tau)]',
      '\\]',
      '',
      '单行方括号：\\[L(\\phi) = \\frac{1}{2} \\delta_t^2\\]',
    ].join('\n')

    await dom.render(createElement(AssistantMarkdown, { text: markdown }))

    const displays = [...dom.container.querySelectorAll('.katex-display')]
    expect(displays).toHaveLength(4)

    const visible = visibleTextWithoutMathMl(dom.container)
    expect(visible).not.toContain('$$')
    expect(visible).not.toContain('\\[')
    expect(visible).not.toContain('\\]')
    expect(visible).not.toContain('\\delta_t')
    expect(visible).not.toContain('\\mathbb')

    // Verify mergeMathBlocks keeps multi-line math with blank lines intact
    const normalized = normalizeMarkdownMath(markdown)
    const blocks = mergeMathBlocks(marked.lexer(normalized))
    const mergedBlock = blocks.find((b) => b.includes('A^{\\pi}(s_t, a_t)'))
    expect(mergedBlock).toBeDefined()
    expect(mergedBlock).toContain('- V^{\\pi}(s_t)')
    expect(mergedBlock).toContain('$$')

    await dom.cleanup()
  })

  it('protects currency prose while still rendering genuine math on the same line', async () => {
    const dom = setupDom()
    const markdown = [
      '预算从 $100 到 $200 之间，单价 $50，运费 $10。',
      '无空格区间：预算$100到$200，海外售价 US$99.99 或 HK$780。',
      '混合行：预算从 $100 到 $200，增长率公式为 $r = 0.05$，方程 $2x + 1 = 5$。',
      '加粗混合：**$100** 和 **$a_t$** 以及无空格价格$100，公式$b_t$。',
      '单美元符号：只需 $50 即可开通。',
    ].join('\n')

    await dom.render(createElement(AssistantMarkdown, { text: markdown }))

    const katexNodes = [...dom.container.querySelectorAll('.katex')]
    // Only $r = 0.05$, $2x + 1 = 5$, $a_t$, and $b_t$ should render as KaTeX
    expect(katexNodes).toHaveLength(4)

    const text = dom.container.textContent ?? ''
    expect(text).toContain('预算从 $100 到 $200 之间，单价 $50，运费 $10。')
    expect(text).toContain('预算$100到$200')
    expect(text).toContain('US$99.99')
    expect(text).toContain('HK$780')
    expect(text).toContain('只需 $50 即可开通。')
    expect(text).not.toContain('\\$')

    await dom.cleanup()
  })

  it('preserves literal math syntax inside inline code, fenced code blocks, and Markdown URLs', async () => {
    const dom = setupDom()
    const markdown = [
      '行内代码 `$\\delta_t$`、`$$a^2 + b^2$$` 与 `\\(x + y\\)` 不应渲染。',
      '',
      '参考链接：[Wiki](https://en.wikipedia.org/wiki/Foo_\\(bar\\)) 与 [Query](https://example.com/?a=$1&b=$2)。',
      '',
      '```tex',
      '$$',
      '\\delta_t = r_t + \\gamma V_\\phi(s_{t+1}) - V_\\phi(s_t)',
      '$$',
      '```',
      '',
      '~~~bash',
      'echo "$100 + $\\delta_t$"',
      '~~~',
    ].join('\n')

    await dom.render(createElement(AssistantMarkdown, { text: markdown }))

    expect(dom.container.querySelectorAll('.katex')).toHaveLength(0)

    const inlineCodes = [...dom.container.querySelectorAll('p code')].map((el) => el.textContent)
    expect(inlineCodes).toEqual(['$\\delta_t$', '$$a^2 + b^2$$', '\\(x + y\\)'])

    const preCodes = [...dom.container.querySelectorAll('pre code')].map((el) => el.textContent ?? '')
    expect(preCodes).toHaveLength(2)
    expect(preCodes[0]).toContain('\\delta_t = r_t + \\gamma V_\\phi(s_{t+1}) - V_\\phi(s_t)')
    expect(preCodes[1]).toContain('echo "$100 + $\\delta_t$"')

    const links = [...dom.container.querySelectorAll('a')].map((a) => a.getAttribute('href'))
    expect(links).toEqual([
      'https://en.wikipedia.org/wiki/Foo_(bar)',
      'https://example.com/?a=$1&b=$2',
    ])

    await dom.cleanup()
  })

  it('renders KaTeX math alongside <br> inside GFM table cells without breaking table layout', async () => {
    const dom = setupDom()
    const markdown = [
      '| 符号 | 公式与说明 | 预算 |',
      '| :--- | :--- | ---: |',
      '| TD 误差 | $\\delta_t = r_t + \\gamma V_\\phi(s_{t+1}) - V_\\phi(s_t)$<br>用于更新 Critic | $100 |',
      '| 策略梯度 | \\(\\nabla_\\theta \\log \\pi_\\theta(a_t \\mid s_t) \\cdot \\delta_t\\)<br/>正误差放大动作概率 | $200 |',
    ].join('\n')

    await dom.render(createElement(AssistantMarkdown, { text: markdown }))

    const rows = [...dom.container.querySelectorAll('tbody tr')]
    expect(rows).toHaveLength(2)

    const row0Cells = [...rows[0]!.querySelectorAll('td')]
    expect(row0Cells).toHaveLength(3)
    expect(row0Cells[1]?.querySelectorAll('.katex')).toHaveLength(1)
    expect(row0Cells[1]?.querySelectorAll('br')).toHaveLength(1)
    expect(row0Cells[1]?.textContent).not.toContain('<br')
    expect(row0Cells[2]?.textContent).toBe('$100')
    expect(row0Cells[2]?.querySelectorAll('.katex')).toHaveLength(0)

    const row1Cells = [...rows[1]!.querySelectorAll('td')]
    expect(row1Cells).toHaveLength(3)
    expect(row1Cells[1]?.querySelectorAll('.katex')).toHaveLength(1)
    expect(row1Cells[1]?.querySelectorAll('br')).toHaveLength(1)
    expect(row1Cells[2]?.textContent).toBe('$200')
    expect(row1Cells[2]?.querySelectorAll('.katex')).toHaveLength(0)

    await dom.cleanup()
  })

  it('escapes unescaped pipes inside math on GFM table lines without breaking columns or currency cells', async () => {
    const dom = setupDom()
    const mathTable = [
      '| 维度 | 方法一 | 方法二 |',
      '| :--- | :--- | :--- |',
      '| 核心思路 | 直接学策略 $\\pi_\\theta(a|s)$ | 结合策略与价值 |',
      '| 条件概率 | $P(a | s)$ | $|x| \\ge 0$ |',
      '| 已转义 | $\\pi_\\theta(a\\|s)$ | 正常 |',
      '| 公式 | \\(\\pi_\\theta(a|s)\\) | $$\\pi_\\theta(a|s)$$ |',
      '| 方括号 | \\[\\pi_\\theta(a|s)\\] | 正常 |',
      '| 预算 | $100 | $200 |',
    ].join('\n')

    const normalized = normalizeMarkdownMath(mathTable)
    expect(normalized).toContain('| 核心思路 | 直接学策略 $\\pi_\\theta(a\\|s)$ | 结合策略与价值 |')
    expect(normalized).toContain('| 条件概率 | $P(a \\| s)$ | $\\|x\\| \\ge 0$ |')
    // Already-escaped \| must not be double-escaped into \\|
    expect(normalized).toContain('| 已转义 | $\\pi_\\theta(a\\|s)$ | 正常 |')
    expect(normalized).not.toContain('\\\\|')
    expect(normalized).toContain('| 公式 | $\\pi_\\theta(a\\|s)$ | $$\\pi_\\theta(a\\|s)$$ |')
    expect(normalized).toContain('| 方括号 | $$\\pi_\\theta(a\\|s)$$ | 正常 |')

    const tokens = marked.lexer(normalized)
    const tableToken = tokens.find((token) => token.type === 'table')
    expect(tableToken).toBeDefined()

    await dom.render(createElement(AssistantMarkdown, { text: mathTable }))

    const rows = [...dom.container.querySelectorAll('tbody tr')]
    expect(rows).toHaveLength(6)

    // Row 0: 核心思路 | 直接学策略 $\pi_\theta(a|s)$ | 结合策略与价值
    const row0 = [...rows[0]!.querySelectorAll('td')]
    expect(row0).toHaveLength(3)
    expect(row0[0]?.textContent).toBe('核心思路')
    expect(row0[1]?.querySelectorAll('.katex')).toHaveLength(1)
    const row0Cell1Visible = visibleTextWithoutMathMl(row0[1]!)
    expect(row0Cell1Visible).not.toContain('$\\pi_\\theta(a')
    expect(row0Cell1Visible).not.toContain('$')
    expect(row0Cell1Visible).toContain('直接学策略')
    expect(row0Cell1Visible).toContain('π')
    // KaTeX renders single pipe `|` as U+2223 `∣` (not double norm bar `∥` U+2225)
    expect(row0Cell1Visible).toContain('∣')
    expect(row0Cell1Visible).not.toContain('∥')
    expect(row0[2]?.textContent).toBe('结合策略与价值')

    // Row 1: 条件概率 | $P(a | s)$ | $|x| \ge 0$
    const row1 = [...rows[1]!.querySelectorAll('td')]
    expect(row1).toHaveLength(3)
    expect(row1[1]?.querySelectorAll('.katex')).toHaveLength(1)
    expect(visibleTextWithoutMathMl(row1[1]!)).toContain('∣')
    expect(visibleTextWithoutMathMl(row1[1]!)).not.toContain('∥')
    expect(visibleTextWithoutMathMl(row1[1]!)).not.toContain('$')
    expect(row1[2]?.querySelectorAll('.katex')).toHaveLength(1)
    expect(visibleTextWithoutMathMl(row1[2]!)).toContain('∣')
    expect(visibleTextWithoutMathMl(row1[2]!)).not.toContain('∥')
    expect(visibleTextWithoutMathMl(row1[2]!)).not.toContain('$')

    // Row 2: 已转义 | $\pi_\theta(a\|s)$ | 正常
    const row2 = [...rows[2]!.querySelectorAll('td')]
    expect(row2).toHaveLength(3)
    expect(row2[1]?.querySelectorAll('.katex')).toHaveLength(1)
    expect(visibleTextWithoutMathMl(row2[1]!)).not.toContain('$')
    expect(visibleTextWithoutMathMl(row2[1]!)).toContain('π')
    expect(visibleTextWithoutMathMl(row2[1]!)).toContain('∣')
    expect(visibleTextWithoutMathMl(row2[1]!)).not.toContain('∥')
    expect(row2[2]?.textContent).toBe('正常')

    // Row 3: 公式 | \(\pi_\theta(a|s)\) | $$\pi_\theta(a|s)$$
    const row3 = [...rows[3]!.querySelectorAll('td')]
    expect(row3).toHaveLength(3)
    expect(row3[1]?.querySelectorAll('.katex')).toHaveLength(1)
    expect(visibleTextWithoutMathMl(row3[1]!)).not.toContain('\\(')
    expect(visibleTextWithoutMathMl(row3[1]!)).toContain('π')
    expect(visibleTextWithoutMathMl(row3[1]!)).toContain('∣')
    expect(visibleTextWithoutMathMl(row3[1]!)).not.toContain('∥')
    expect(row3[2]?.querySelectorAll('.katex')).toHaveLength(1)
    expect(visibleTextWithoutMathMl(row3[2]!)).not.toContain('$$')
    expect(visibleTextWithoutMathMl(row3[2]!)).toContain('π')
    expect(visibleTextWithoutMathMl(row3[2]!)).toContain('∣')
    expect(visibleTextWithoutMathMl(row3[2]!)).not.toContain('∥')

    // Row 4: 方括号 | \[\pi_\theta(a|s)\] | 正常
    const row4 = [...rows[4]!.querySelectorAll('td')]
    expect(row4).toHaveLength(3)
    expect(row4[1]?.querySelectorAll('.katex')).toHaveLength(1)
    expect(visibleTextWithoutMathMl(row4[1]!)).not.toContain('\\[')
    expect(visibleTextWithoutMathMl(row4[1]!)).toContain('π')
    expect(visibleTextWithoutMathMl(row4[1]!)).toContain('∣')
    expect(visibleTextWithoutMathMl(row4[1]!)).not.toContain('∥')
    expect(row4[2]?.textContent).toBe('正常')

    // Row 5: 预算 | $100 | $200
    const row5 = [...rows[5]!.querySelectorAll('td')]
    expect(row5).toHaveLength(3)
    expect(row5[1]?.textContent).toBe('$100')
    expect(row5[1]?.querySelectorAll('.katex')).toHaveLength(0)
    expect(row5[2]?.textContent).toBe('$200')
    expect(row5[2]?.querySelectorAll('.katex')).toHaveLength(0)

    // 2-column currency tables must stay 2 columns of plain text (and adjacent math cell stays intact)
    const currencyTable = [
      '| 项目 A | 项目 B |',
      '| :--- | :--- |',
      '| 费用$100 | 补贴$200 |',
      '| Cost $100 | Tax $200 |',
      '| Cost $100 | Tax$x$ |',
    ].join('\n')

    await dom.render(createElement(AssistantMarkdown, { text: currencyTable }))

    const currencyRows = [...dom.container.querySelectorAll('tbody tr')]
    expect(currencyRows).toHaveLength(3)

    const cRow0 = [...currencyRows[0]!.querySelectorAll('td')]
    expect(cRow0).toHaveLength(2)
    expect(cRow0[0]?.textContent).toBe('费用$100')
    expect(cRow0[0]?.querySelectorAll('.katex')).toHaveLength(0)
    expect(cRow0[1]?.textContent).toBe('补贴$200')
    expect(cRow0[1]?.querySelectorAll('.katex')).toHaveLength(0)

    const cRow1 = [...currencyRows[1]!.querySelectorAll('td')]
    expect(cRow1).toHaveLength(2)
    expect(cRow1[0]?.textContent).toBe('Cost $100')
    expect(cRow1[0]?.querySelectorAll('.katex')).toHaveLength(0)
    expect(cRow1[1]?.textContent).toBe('Tax $200')
    expect(cRow1[1]?.querySelectorAll('.katex')).toHaveLength(0)

    const cRow2 = [...currencyRows[2]!.querySelectorAll('td')]
    expect(cRow2).toHaveLength(2)
    expect(cRow2[0]?.textContent).toBe('Cost $100')
    expect(cRow2[0]?.querySelectorAll('.katex')).toHaveLength(0)
    expect(cRow2[1]?.querySelectorAll('.katex')).toHaveLength(1)
    expect(visibleTextWithoutMathMl(cRow2[1]!)).toBe('Taxx')

    // Outside tables, LaTeX norm `\|x\|_2` must remain double-bar `∥`
    await dom.render(createElement(AssistantMarkdown, { text: '范数 $\\|x\\|_2$ 不受表格转义影响。' }))
    expect(dom.container.querySelectorAll('.katex')).toHaveLength(1)
    expect(visibleTextWithoutMathMl(dom.container)).toContain('∥')

    await dom.cleanup()
  })

  it('strictly escapes XSS payloads around and inside math (KaTeX trust: false) and handles malformed LaTeX safely', async () => {
    const dom = setupDom()
    const hostile = [
      'Before $\\href{javascript:alert(1)}{click}$ and $\\delta_t$ <script>alert(1)</script> <img src=x onerror=alert(1)>',
      '',
      '$$',
      '\\url{javascript:alert(2)} + \\htmlClass{evil}{x}',
      '$$',
      '',
      'Broken LaTeX: $\\frac{1$ stays safe.',
    ].join('\n')

    await dom.render(createElement(Markdown, null, hostile))

    expect(dom.container.querySelector('script')).toBeNull()
    expect(dom.container.querySelector('img')).toBeNull()
    expect(dom.container.querySelector('a')).toBeNull()
    expect(dom.container.querySelector('[href]')).toBeNull()
    expect(dom.container.querySelector('.evil')).toBeNull()
    expect(visibleTextWithoutMathMl(dom.container)).not.toContain('javascript:alert')
    expect(dom.container.textContent).toContain('<script>alert(1)</script>')
    expect(dom.container.textContent).toContain('<img src=x onerror=alert(1)>')

    await dom.cleanup()
  })
})

describe('WidgetFrame iframe accessibility without native hover tooltip', () => {
  it('uses aria-label instead of title attribute on the widget iframe', async () => {
    class ImmediateIntersectionObserver {
      private readonly callback: IntersectionObserverCallback
      constructor(callback: IntersectionObserverCallback) {
        this.callback = callback
      }
      observe(target: Element) {
        this.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver)
      }
      unobserve() {}
      disconnect() {}
      takeRecords() { return [] }
    }
    vi.stubGlobal('IntersectionObserver', ImmediateIntersectionObserver)

    const dom = setupDom()
    await dom.render(createElement(WidgetFrame, {
      attachment: { id: 'att-widget-tooltip', name: 'rl.html', url: '/api/attachments/att-widget-tooltip' },
      version: 1,
      title: 'RL Actor-Critic 交互动画',
      fetchHtml: async () => '<!doctype html><html><body><p>π<sub>θ</sub>(a|s)</p></body></html>',
    }))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    const iframe = dom.container.querySelector('iframe.widget-frame-iframe')
    expect(iframe).not.toBeNull()
    expect(iframe?.getAttribute('aria-label')).toBe('RL Actor-Critic 交互动画')
    expect(iframe?.hasAttribute('title')).toBe(false)

    await dom.cleanup()
  })
})
