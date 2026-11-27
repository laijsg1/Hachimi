const hostname = /^(?:[a-z0-9](?:[a-z0-9-]{0,22}[a-z0-9])?\.)+[a-z]{2,12}$/u
const urlCandidate = /https?:\/\/[^\s<>"'`，。！？、；：）】]+/giu
const domainCandidate = /(?<![\w./@:-])(?:[a-z0-9-]+\.)+[a-z]{2,12}(?![\w.@:-])/giu

export function displayHost(value: unknown) {
  if (typeof value !== 'string' || !/^https?:\/\//iu.test(value) || value.length > 2048
    || /[\s\\\p{Cc}\p{Cf}]/u.test(value)) return
  try {
    const url = new URL(value)
    const authority = value.slice(value.indexOf('//') + 2).split(/[/?#]/u, 1)[0] ?? ''
    if (/[@%]/u.test(authority) || url.hostname.length > 40 || !hostname.test(url.hostname)) return
    return url.hostname
  } catch {}
}

export function mentionedHost(text: string) {
  for (const match of text.matchAll(urlCandidate)) {
    const host = displayHost(match[0].replace(/[)\],.;!?]+$/u, ''))
    if (host) return host
  }
  const remaining = text.replace(urlCandidate, ' ')
  for (const match of remaining.matchAll(domainCandidate)) {
    const host = displayHost('https://' + match[0])
    if (host) return host
  }
}
