export function withoutMarkdownImages(text: string, imagePlaceholder = '图片') {
  return text
    .replace(/<\/?img(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/giu, () => imagePlaceholder)
    .replace(/<(?=\/?img(?:[\s/>]|$))/giu, '&lt;')
    .replace(/!+\[/gu, '[')
}
