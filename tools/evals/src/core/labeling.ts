import { z } from 'zod'

type LabelItem = {
  itemId: string
  prompt: string
  reactions: { number: number; description: string; choice: string | null }[]
  choice: string | null
  notes?: string
}

export function parseLabelingMarkdown(markdown: string) {
  const items: LabelItem[] = []
  const incomplete = new Set<string>()
  const invalid = new Set<string>()
  const seen = new Set<string>()
  // A higher-level heading ends the preceding item, including its quoted prompt.
  for (const section of markdown.replaceAll('\r\n', '\n').split(/^(?=#{1,3} )/mu)) {
    const [heading = '', ...lines] = section.split('\n')
    const id = /^###\s+(\S+)\s*$/u.exec(heading)?.[1]
    if (!id) continue
    if (seen.has(id)) invalid.add(id)
    seen.add(id)
    const item: LabelItem = { itemId: id, prompt: lines.filter((line) => line.startsWith('>')).map((line) => line.replace(/^> ?/u, '')).join('\n'), reactions: [], choice: null }
    let choices = 0
    for (const line of lines) {
      const note = /^-\s*备注[:：]\s*(.*)$/u.exec(line)
      if (note) { item.notes = note[1]?.trim(); continue }
      const reaction = /^-\s*反应\s*(\d+)\s*[（(](.+)[）)]\s*[:：]\s*(.*)$/u.exec(line)
      const choice = /^-\s*选择\s*[:：]\s*(.*)$/u.exec(line)
      if (!reaction && !choice) {
        if (/^-\s*(?:反应|选择)/u.test(line)) invalid.add(id)
        continue
      }
      const options = reaction?.[3] ?? choice?.[1] ?? ''
      const boxes = [...options.matchAll(/\[\s*([xX]?)\s*\]\s*([^\[]+)/gu)]
      const checked = boxes.filter((box) => box[1]?.toLowerCase() === 'x')
      if (boxes.length < 2 || boxes.map((box) => box[0]).join('').trim() !== options.trim() ||
          boxes.some((box) => !box[2]?.trim()) || checked.length > 1) invalid.add(id)
      else if (!checked.length) incomplete.add(id)
      const value = checked.length === 1 ? checked[0]![2]!.trim() : null
      if (reaction) {
        const number = Number(reaction[1])
        if (item.reactions.some((entry) => entry.number === number)) invalid.add(id)
        item.reactions.push({ number, description: reaction[2]!, choice: value })
      } else {
        choices++
        item.choice = value
      }
    }
    if (!item.prompt.trim() || (!choices && !item.reactions.length)) incomplete.add(id)
    if (choices > 1 || (choices && item.reactions.length)) invalid.add(id)
    items.push(item)
  }
  return { items, incomplete: [...incomplete].filter((id) => !invalid.has(id)), invalid: [...invalid] }
}

export function attachLabelManifest(parsed: ReturnType<typeof parseLabelingMarkdown>, manifest: unknown) {
  const entries = z.object({ items: z.array(z.object({
    itemId: z.string(), suite: z.string(), caseId: z.string(), role: z.string(),
  })) }).parse(manifest).items
  const byId = new Map(entries.map((entry) => [entry.itemId, entry]))
  if (byId.size !== entries.length) throw new Error('Duplicate item ID in labeling manifest')
  return { ...parsed, items: parsed.items.map((item) => {
    const entry = byId.get(item.itemId)
    if (!entry) throw new Error('Missing labeling manifest entry for ' + item.itemId)
    return { ...entry, ...item }
  }) }
}
