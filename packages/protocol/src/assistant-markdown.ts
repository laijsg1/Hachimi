export function withoutMarkdownImages(text: string) {
  return text
    .replace(/<\/?img(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/giu, '图片')
    .replace(/<(?=\/?img(?:[\s/>]|$))/giu, '&lt;')
    .replace(/!+\[/gu, '[')
}
