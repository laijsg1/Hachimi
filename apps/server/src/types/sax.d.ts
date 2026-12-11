declare module 'sax' {
  type Parser = {
    onopentag: (tag: { name: string; attributes?: Record<string, string> }) => void
    onclosetag: (name: string) => void
    ontext: (text: string) => void
    ondoctype?: (doctype: string) => void
    write: (html: string) => Parser
    close: () => void
  }

  const sax: { parser: (strict: boolean, options?: { lowercase?: boolean; trim?: boolean; normalize?: boolean }) => Parser }
  export default sax
}
