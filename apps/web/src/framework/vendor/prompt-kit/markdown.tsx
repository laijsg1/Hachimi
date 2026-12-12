import { marked } from "marked"
import { memo, useId, useMemo } from "react"
import ReactMarkdown, { defaultUrlTransform, type Components, type UrlTransform } from "react-markdown"
import remarkBreaks from "remark-breaks"
import remarkGfm from "remark-gfm"

export { defaultUrlTransform }
export type { UrlTransform }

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
        remarkPlugins={[remarkGfm, remarkBreaks]}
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
