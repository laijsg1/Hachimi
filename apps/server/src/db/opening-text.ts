import { mentionedHost } from '../security/display-host.ts'

export function openingText({ instruction, attachmentIds, desktop }: {
  instruction: string; attachmentIds: readonly string[]; desktop: boolean
}) {
  const text = instruction.trim()
  if (attachmentIds.length && text.length <= 12) return '好的，我先看看你发过来的内容。'
  if (/^\/(?:stop|steer)\s/u.test(text)) return '好的，我先确认要调整的事项。'
  const host = mentionedHost(text)
  if (host) return '好的，我先去看看 ' + host + ' 页面。'
  if (desktop) return '好的，我先在云电脑里帮你打开看看。'
  if (/\bmcp(?:Servers)?\b/iu.test(text)) return '好的，我先核对一下连接配置。'
  if (/提醒|例程|巡检|heartbeat/iu.test(text)) return '好的，我先看一下你想安排的事项。'
  if (/整理|总结|汇总|梳理|概括|summari[sz]e/iu.test(text)) return '好的，我先帮你整理一下。'
  if (/查|搜索|资料|research|search|look up/iu.test(text)) return '好的，我先帮你查一下。'
  if (/翻译|translate/iu.test(text)) return '好的，我先看一下要翻译的内容。'
  if (/写|起草|draft/iu.test(text)) return '好的，我先帮你起个草稿。'
  if (/^(?:你好[！!。？?]?|hi[!.]?|hello[!.]?)$/iu.test(text)) return '你好，我在。'
  return '好的，我先帮你处理一下。'
}
