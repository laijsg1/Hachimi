import type { PublicSnapshot } from './ambient-patrol.ts'
import { hash } from './broker-tools.ts'

const english = new Set(['about', 'after', 'could', 'does', 'from', 'have', 'into', 'more', 'paper', 'please', 'that', 'their', 'there',
  'these', 'this', 'using', 'what', 'when', 'where', 'which', 'while', 'will', 'with', 'would', 'your'])

function terms(text: string) {
  const latin = (text.toLowerCase().match(/[a-z][a-z\d-]{3,}/gu) ?? []).filter((word) => !english.has(word))
    .map((word) => word.replace(/(?<=[a-z]{4})s$/u, ''))
  const han = (text.match(/\p{Script=Han}{2,}/gu) ?? []).flatMap((run) => Array.from(run).slice(1)
    .map((character, index) => run[index] + character))
  return new Set([...latin, ...han])
}

function sentences(text: string) {
  return (text.match(/[^。！？!?\n]+(?:[。！？!?]|\n|$)/gu) ?? [])
    .flatMap((line) => line.split(/(?<=\.)\s+(?=[A-Z])/u)).map((line) => line.trim().replace(/\s+/gu, ' ')).filter(Boolean)
}

function timelineText(text: string) {
  return text.replace(/(?:https?:\/\/|www\.)\S+/giu, '[链接已隐藏]')
    .replace(/[\\`*_~<>[\]|]/gu, '')
}

export function compareAmbient(anchor: string[], previous: PublicSnapshot | undefined, snapshot: PublicSnapshot, entity: string) {
  const fingerprint = hash(snapshot.text.replace(/\s+/gu, ' ').trim())
  if (!previous || !anchor.length) return { snapshot, fingerprint }
  const before = new Set(sentences(previous.text))
  const evidence = sentences(snapshot.text).filter((sentence) => !before.has(sentence)
    && sentence.length > 12 && !/[?？]$/u.test(sentence) && !/\[已隐藏\]|https?:\/\//iu.test(sentence)).map((sentence) => ({ sentence, words: terms(sentence) }))
  const results = anchor.map((question) => {
    const keywords = terms(question)
    const matches = evidence.map((entry) => ({
      ...entry, score: [...keywords].filter((keyword) => entry.words.has(keyword)).length,
    })).filter(({ score }) => score >= 2 && score >= Math.ceil(keywords.size * 0.6))
      .sort((left, right) => right.score - left.score)
    return { question, evidence: matches[0]?.sentence }
  })
  if (!results.some((result) => result.evidence)) return { snapshot, fingerprint }
  const comparisons = results.map(({ question, evidence }, index) => (index + 1) + '. ' + timelineText(question) + '\n'
    + (evidence ? '   新资料提到：' + timelineText(evidence).slice(0, 700) : '   本次更新未找到该问题的新增答案。'))
  return { snapshot, fingerprint, text: ['关注雷达 · ' + entity, ...comparisons].join('\n\n') }
}
