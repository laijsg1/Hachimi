import { marked } from "marked"
import { memo, useId, useMemo } from "react"
import ReactMarkdown, { defaultUrlTransform, type Components, type UrlTransform } from "react-markdown"
import remarkBreaks from "remark-breaks"
import remarkGfm from "remark-gfm"

export { defaultUrlTransform }
export type { UrlTransform }

const SAFE_BR_HTML_RE = /^<br\s*\/?>$/iu

interface MdastNode {
  type?: string
  value?: string
  children?: MdastNode[]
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

const REMARK_PLUGINS = [remarkGfm, remarkBreaks, remarkSafeBr]

export type MarkdownProps = {
  children: string
  id?: string
  className?: string
  components?: Partial<Components>
  urlTransform?: UrlTransform
}

function parseMarkdownIntoBlocks(tokens: ReturnType<typeof marked.lexer>): string[] {
  return tokens.map((token) => token.raw)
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
    const tokens = marked.lexer(children)
    return Object.keys(tokens.links).length ? [children] : parseMarkdownIntoBlocks(tokens)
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
