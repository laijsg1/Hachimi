declare module 'sax' {
  type Parser = {
    onopentag: (tag: { name: string }) => void
    onclosetag: (name: string) => void
    ontext: (text: string) => void
    write: (html: string) => Parser
    close: () => void
  }

  const sax: { parser: (strict: boolean, options: { lowercase: boolean }) => Parser }
  export default sax
}
