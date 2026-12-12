import "katex/dist/katex.min.css"
import { marked } from "marked"
import { memo, useId, useMemo } from "react"
import ReactMarkdown, { defaultUrlTransform, type Components, type Options, type UrlTransform } from "react-markdown"
import rehypeKatex from "rehype-katex"
import remarkBreaks from "remark-breaks"
import remarkGfm from "remark-gfm"
import remarkMath from "remark-math"
import { mergeMathBlocks, normalizeMarkdownMath } from "./markdown-math.ts"

export { defaultUrlTransform }
export type { UrlTransform }

const SAFE_BR_HTML_RE = /^<br\s*\/?>$/iu

interface MdastNode {
  type?: string
  value?: string
  children?: MdastNode[]
  data?: {
    hChildren?: Array<{ type?: string; value?: string }>
  }
}

function unescapeTablePipe(value: string): string {
  return value.replace(/\\([\\|])/gu, (match, escaped: string) => (escaped === "|" ? "|" : match))
}

function unescapeTableMathPipes(node: unknown, inTableCell: boolean): void {
  if (!node || typeof node !== "object") return
  const candidate = node as MdastNode
  const nextInTableCell = inTableCell || candidate.type === "tableCell"

  if (nextInTableCell && candidate.type === "inlineMath" && typeof candidate.value === "string") {
    const unescaped = unescapeTablePipe(candidate.value)
    candidate.value = unescaped
    if (Array.isArray(candidate.data?.hChildren)) {
      for (const hChild of candidate.data.hChildren) {
        if (hChild && hChild.type === "text" && typeof hChild.value === "string") {
          hChild.value = unescapeTablePipe(hChild.value)
        }
      }
    }
    return
  }

  if (candidate.type === "code" || candidate.type === "inlineCode" || !Array.isArray(candidate.children)) {
    return
  }
  for (const child of candidate.children) {
    unescapeTableMathPipes(child, nextInTableCell)
  }
}

export function remarkUnescapeTableMathPipes() {
  return (tree: unknown) => {
    unescapeTableMathPipes(tree, false)
  }
}

function transformSafeBrNodes(node: unknown): void {
  if (!node || typeof node !== "object") return
  const candidate = node as MdastNode
  if (candidate.type === "code" || candidate.type === "inlineCode" || !Array.isArray(candidate.children)) {
    return
  }
  for (let i = 0; i < candidate.children.length; i += 1) {
    const child = candidate.children[i]
    if (!child || typeof child !== "object") continue
    if (child.type === "html" && typeof child.value === "string" && SAFE_BR_HTML_RE.test(child.value.trim())) {
      candidate.children[i] = { type: "break" }
    } else if (Array.isArray(child.children)) {
      transformSafeBrNodes(child)
    }
  }
}

export function remarkSafeBr() {
  return (tree: unknown) => {
    transformSafeBrNodes(tree)
  }
}

const REMARK_PLUGINS: NonNullable<Options["remarkPlugins"]> = [
  remarkGfm,
  remarkMath,
  remarkUnescapeTableMathPipes,
  remarkBreaks,
  remarkSafeBr,
]

const REHYPE_PLUGINS: NonNullable<Options["rehypePlugins"]> = [
  [rehypeKatex, { throwOnError: false, strict: "ignore", trust: false }],
]

export type MarkdownProps = {
  children: string
  id?: string
  className?: string
  components?: Partial<Components>
  urlTransform?: UrlTransform
}

function parseMarkdownIntoBlocks(tokens: ReturnType<typeof marked.lexer>): string[] {
  return mergeMathBlocks(tokens)
}

const MemoizedMarkdownBlock = memo(
  function MarkdownBlock({
    content,
    components,
    urlTransform,
  }: {
    content: string
    components?: Partial<Components>
    urlTransform?: UrlTransform
  }) {
    return (
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS}
        components={components}
        urlTransform={urlTransform}
      >
        {content}
      </ReactMarkdown>
    )
  },
  function propsAreEqual(prevProps, nextProps) {
    return prevProps.content === nextProps.content
      && prevProps.components === nextProps.components
      && prevProps.urlTransform === nextProps.urlTransform
  }
)

MemoizedMarkdownBlock.displayName = "MemoizedMarkdownBlock"

function MarkdownComponent({
  children,
  id,
  className,
  components,
  urlTransform,
}: MarkdownProps) {
  const generatedId = useId()
  const blockId = id ?? generatedId
  const blocks = useMemo(() => {
    const normalized = normalizeMarkdownMath(children)
    const tokens = marked.lexer(normalized)
    return Object.keys(tokens.links).length ? [normalized] : parseMarkdownIntoBlocks(tokens)
  }, [children])

  return (
    <div className={className}>
      {blocks.map((block, index) => (
        <MemoizedMarkdownBlock
          key={`${blockId}-block-${index}`}
          content={block}
          components={components}
          urlTransform={urlTransform}
        />
      ))}
    </div>
  )
}

const Markdown = memo(MarkdownComponent)
Markdown.displayName = "Markdown"

export { Markdown }
