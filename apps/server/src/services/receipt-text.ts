export function stripOpening(text: string, opening: string | undefined) {
  const trimmed = text.trimStart()
  return opening && trimmed.startsWith(opening) ? trimmed.slice(opening.length).trimStart() : text
}
