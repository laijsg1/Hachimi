// @vitest-environment happy-dom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ScrollableTable } from '../src/framework/components/ScrollableTable.tsx'
import { Markdown } from '../src/framework/vendor/prompt-kit/markdown.tsx'
import { AssistantMarkdown } from '../src/product/AssistantMarkdown.tsx'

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

beforeEach(() => {
  document.body.innerHTML = ''
})

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('remarkSafeBr & Markdown tables', () => {
  it('renders <br>, <br/>, <br />, and <BR /> inside GFM table cells as real <br> elements', async () => {
    const dom = setupDom()
    const markdown = [
      '| 年限 | 累计投入 | 年化 5% | 年化 7% | 年化 9% |',
      '| :--- | ---: | ---: | ---: | :---: |',
      '| 10 年 | 36.00 万 | 46.58 万<br>*(+10.58万 / 1.29x)* | 51.92 万<br/>(+15.92万 / 1.44x) | 58.05 万<br />**1.61x** |',
      '| 15 年 | 54.00 万 | 80.19 万<BR />(+26.19万) | 95.09 万<br>(+41.09万) | 113.53 万 |',
    ].join('\n')

    await dom.render(createElement(AssistantMarkdown, { text: markdown }))

    const shell = dom.container.querySelector('.dot-markdown-table-shell')
    const wrap = dom.container.querySelector('.dot-markdown-table-wrap')
    expect(shell).not.toBeNull()
    expect(wrap).not.toBeNull()

    const bodyCells = [...dom.container.querySelectorAll('tbody td')]
    expect(bodyCells).toHaveLength(10)

    // Row 1 cells with <br>, <br/>, <br />
    expect(bodyCells[2]?.querySelectorAll('br')).toHaveLength(1)
    expect(bodyCells[2]?.querySelector('em')?.textContent).toBe('(+10.58万 / 1.29x)')
    expect(bodyCells[2]?.textContent).not.toContain('<br')

    expect(bodyCells[3]?.querySelectorAll('br')).toHaveLength(1)
    expect(bodyCells[3]?.textContent).toContain('51.92 万')
    expect(bodyCells[3]?.textContent).toContain('(+15.92万 / 1.44x)')
    expect(bodyCells[3]?.textContent).not.toContain('<br')

    expect(bodyCells[4]?.querySelectorAll('br')).toHaveLength(1)
    expect(bodyCells[4]?.querySelector('strong')?.textContent).toBe('1.61x')
    expect(bodyCells[4]?.textContent).not.toContain('<br')

    // Row 2 cells with <BR /> and <br>
    expect(bodyCells[7]?.querySelectorAll('br')).toHaveLength(1)
    expect(bodyCells[7]?.textContent).not.toContain('<BR')
    expect(bodyCells[8]?.querySelectorAll('br')).toHaveLength(1)

    // GFM alignment styles/attributes preserved
    const headers = [...dom.container.querySelectorAll('thead th')] as HTMLTableCellElement[]
    expect(headers[0]?.style.textAlign || headers[0]?.getAttribute('align')).toBe('left')
    expect(headers[1]?.style.textAlign || headers[1]?.getAttribute('align')).toBe('right')
    expect(headers[4]?.style.textAlign || headers[4]?.getAttribute('align')).toBe('center')

    await dom.cleanup()
  })

  it('strictly escapes dangerous HTML tags and attributed <br> inside table cells (zero XSS)', async () => {
    const dom = setupDom()
    const hostileMarkdown = [
      '| Case | Payload |',
      '| --- | --- |',
      '| script | <script>alert(1)</script> |',
      '| img | <img src=x onerror=alert(1)> |',
      '| link | <a href="javascript:alert(1)">click</a> |',
      '| br-attr | before<br onclick="alert(1)">after |',
      '| svg | <svg onload="alert(1)"></svg> |',
    ].join('\n')

    // Test directly through Markdown (without AssistantMarkdown's image stripper)
    await dom.render(createElement(Markdown, null, hostileMarkdown))

    expect(dom.container.querySelector('script')).toBeNull()
    expect(dom.container.querySelector('img')).toBeNull()
    expect(dom.container.querySelector('svg')).toBeNull()
    expect(dom.container.querySelector('a')).toBeNull()
    expect(dom.container.querySelector('br')).toBeNull()
    expect(dom.container.textContent).toContain('<script>alert(1)</script>')
    expect(dom.container.textContent).toContain('<img src=x onerror=alert(1)>')
    expect(dom.container.textContent).toContain('<br onclick="alert(1)">')

    // Also verify through AssistantMarkdown
    await dom.render(createElement(AssistantMarkdown, { text: hostileMarkdown }))

    expect(dom.container.querySelector('script')).toBeNull()
    expect(dom.container.querySelector('img')).toBeNull()
    expect(dom.container.querySelector('svg')).toBeNull()
    expect(dom.container.querySelector('a')).toBeNull()
    expect(dom.container.querySelector('br')).toBeNull()

    await dom.cleanup()
  })

  it('preserves literal <br> inside inline code and fenced code blocks', async () => {
    const dom = setupDom()
    const markdown = [
      '| Token | Example |',
      '| --- | --- |',
      '| inline | `<br>` and `<br />` |',
      '',
      '```html',
      '<div>line1<br>line2</div>',
      '```',
    ].join('\n')

    await dom.render(createElement(AssistantMarkdown, { text: markdown }))

    const inlineCodes = [...dom.container.querySelectorAll('td code')]
    expect(inlineCodes).toHaveLength(2)
    expect(inlineCodes[0]?.textContent).toBe('<br>')
    expect(inlineCodes[1]?.textContent).toBe('<br />')
    expect(dom.container.querySelector('td br')).toBeNull()

    const preCode = dom.container.querySelector('pre code')
    expect(preCode?.textContent).toContain('<div>line1<br>line2</div>')
    expect(dom.container.querySelector('pre br')).toBeNull()

    await dom.cleanup()
  })
})

describe('ScrollableTable', () => {
  it('toggles overflow and left/right scroll cues based on scroll metrics', async () => {
    const dom = setupDom()
    let scrollWidth = 900
    let clientWidth = 400
    let scrollLeft = 0

    await dom.render(
      createElement(
        ScrollableTable,
        { ariaLabel: '可横向滚动表格' },
        createElement('tbody', null, createElement('tr', null, createElement('td', null, 'Cell'))),
      ),
    )

    const shell = dom.container.querySelector('.dot-markdown-table-shell') as HTMLElement
    const wrap = dom.container.querySelector('.dot-markdown-table-wrap') as HTMLDivElement
    expect(shell).not.toBeNull()
    expect(wrap).not.toBeNull()

    Object.defineProperty(wrap, 'scrollWidth', { configurable: true, get: () => scrollWidth })
    Object.defineProperty(wrap, 'clientWidth', { configurable: true, get: () => clientWidth })
    Object.defineProperty(wrap, 'scrollLeft', {
      configurable: true,
      get: () => scrollLeft,
      set: (value: number) => { scrollLeft = value },
    })

    // Initial overflowing state at scrollLeft = 0
    await act(async () => {
      wrap.dispatchEvent(new Event('scroll'))
    })
    expect(shell.getAttribute('data-overflow-x')).toBe('true')
    expect(shell.getAttribute('data-can-scroll-left')).toBeNull()
    expect(shell.getAttribute('data-can-scroll-right')).toBe('true')
    expect(wrap.getAttribute('data-overflow-x')).toBe('true')

    // Scrolled to middle
    scrollLeft = 200
    await act(async () => {
      wrap.dispatchEvent(new Event('scroll'))
    })
    expect(shell.getAttribute('data-can-scroll-left')).toBe('true')
    expect(shell.getAttribute('data-can-scroll-right')).toBe('true')

    // Scrolled all the way right
    scrollLeft = 500
    await act(async () => {
      wrap.dispatchEvent(new Event('scroll'))
    })
    expect(shell.getAttribute('data-can-scroll-left')).toBe('true')
    expect(shell.getAttribute('data-can-scroll-right')).toBeNull()

    // Non-overflowing table clears all overflow cues
    scrollWidth = 400
    scrollLeft = 0
    await act(async () => {
      wrap.dispatchEvent(new Event('scroll'))
    })
    expect(shell.getAttribute('data-overflow-x')).toBeNull()
    expect(shell.getAttribute('data-can-scroll-left')).toBeNull()
    expect(shell.getAttribute('data-can-scroll-right')).toBeNull()

    await dom.cleanup()
  })
})
