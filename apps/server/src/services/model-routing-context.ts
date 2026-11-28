import type { TaskBucket } from '@hachimi/protocol'
import type { RoutingInput } from '../db/model-routing-input.ts'

export function modelRoutingContext(routing: RoutingInput, input: {
  instruction: string; multimodal: boolean; desktop: boolean; browserEnabled: boolean
}) {
  const { instruction: text, multimodal, desktop, browserEnabled } = input
  const research = /搜索|调研|调查|找资料|来源|\b(?:search|research|sources|look up)\b/iu.test(text)
  const verify = /代码|测试|编译|回归|仓库|\b(?:code|tests?|compile|repro|verify)\b/iu.test(text)
  const synthesis = /综合|比较|权衡|深入|分析|报告|\b(?:synthesi[sz]e|compare|trade.?offs?|analy[sz]e|report)\b/iu.test(text)
  const browser = desktop || browserEnabled
  const inferred: TaskBucket = multimodal ? 'multimodal_task' : browser ? 'browser_interact'
    : verify ? 'code_verify' : synthesis ? 'deep_synthesis' : research ? 'web_research' : 'quick_lookup'
  const features = 0.18 * Number(research) + 0.25 * Number(verify) + 0.32 * Number(synthesis)
    + 0.2 * Number(multimodal) + 0.2 * Number(browser)
    + Math.min(0.28, text.trim().length / 1200) + Math.min(0.16, (text.match(/\n|[；;]/gu)?.length ?? 0) * 0.04)
  return {
    taskBucket: routing.taskBucket ?? inferred,
    complexityScore: routing.complexityScore ?? Math.min(1, 0.08 + features),
    multimodal, desktop: browser,
  }
}
