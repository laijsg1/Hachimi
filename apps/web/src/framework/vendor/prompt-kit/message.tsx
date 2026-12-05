import { cn } from "../ui/utils.ts"
import { lazy, Suspense } from "react"
import type { MarkdownProps } from "./markdown.tsx"

const Markdown = lazy(() => import("./markdown.tsx").then(({ Markdown }) => ({ default: Markdown })))

export type MessageProps = {
  children: React.ReactNode
  className?: string
} & React.HTMLProps<HTMLDivElement>

const Message = ({ children, className, ...props }: MessageProps) => (
  <div className={cn("flex gap-3", className)} {...props}>
    {children}
  </div>
)

export type MessageContentProps = {
  children: React.ReactNode
  markdown?: boolean
  className?: string
} & Omit<MarkdownProps, "children">

const MessageContent = ({
  children,
  markdown = false,
  className,
  id,
  components,
}: MessageContentProps) => {
  const classNames = cn(
    "rounded-lg p-2 text-foreground bg-secondary prose break-words whitespace-normal",
    className
  )

  return markdown && typeof children === "string" ? (
    <Suspense fallback={<div className={cn(classNames, "whitespace-pre-wrap")} id={id}>{children}</div>}>
      <Markdown className={classNames} id={id} components={components}>
        {children}
      </Markdown>
    </Suspense>
  ) : (
    <div className={classNames} id={id}>
      {children}
    </div>
  )
}

export { Message, MessageContent }
