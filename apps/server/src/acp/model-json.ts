export function modelJsonText(text: string) {
  const trimmed = text.trim()
  return /^```(?:json)?[^\S\r\n]*\r?\n([\s\S]*?)\r?\n```$/iu.exec(trimmed)?.[1] ?? text
}

export function parseModelJson(text: string): unknown {
  return JSON.parse(modelJsonText(text))
}
