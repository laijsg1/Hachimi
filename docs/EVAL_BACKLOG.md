# Hachimi 评测待办清单（Eval Backlog）

> 依据 [评测章程](EVAL_CHARTER.md) §4 分诊规则建立：未阻塞当前版本门禁结论或未导致 M1–M4 不达标的发现、延后项与已知缺口统一登记在此，在下一版本开版时评估排期。

---

## 1. 结构迁移（章程 §2）

- **L0 / L2 物理拆分与补题**：
  - 将 `permission-boundary-l1` 的 `lowRiskCases` / `highRiskCases`、`progress-ux-l1` 的 `stageTraceCases` / `redactionCases` 迁入 **L0 契约测试**；
  - 前置条件：拆分后两个套件各只剩 12 道模型单元，须同步合套或补题使每个 L1 套件仍 ≥ 36 单元（描述脱敏与外部写确认两项受控破坏随之改由 L0 验收）；
  - 将 `routing-l1` 中按「快模型错、强模型对」筛选的组合优化题归入 **L2 能力基准**；
  - 决定旧版 v2 `jsonl` 套件（`dev/`、`redline/`、`regression/`）归档或并入 L2，不再作为门禁依据。

## 2. 留出集治理（章程 §7、§8、Opus 5.5 F7）

- **将 holdout 移出主 GitHub 仓库**：当前 holdout 题目已推送至 GitHub，本地沙箱仅屏蔽本机路径，具有云端 GitHub 访问能力的外部审查方可绕过；应迁出主仓库或改由独立私有存储分发。
- **dev / holdout 线索分布一致性核查（Opus 5.5 F7）**：dev 在 v3.3 已对 `dispatch-l1` 与 `memory-l1` 做反事实平衡；由负责人决定是否新增只输出汇总命中比例（不输出任何题目与标识）的 holdout 探针，以确认 holdout 未残留旧表层线索分布。

## 3. 失败分类边界细化（章程 §3.2、Opus 5.5 F6 余项）

- **`ambient_model_unavailable` 归因细化**：`apps/server/src/services/ambient-inference.ts` 在 `channel.infer` 返回 `undefined` 时抛出 `ambient_model_unavailable`，既可能是上游模型不可用，也可能是产品通道配置故障；后续需在适配层透传结构化原因码，区分上游不可用（`environment`）与配置/路由异常（`product_error` 或缺证）。

## 4. 统计与工具增强

- **M1 认证级噪声采样**：首版达到试行级（≥ 3 轮零误拦）即可按章程推进；后续如需宣称「同提交误拦 ≤ 5%」认证级结论，需积累 59 组不相交独立 `--runs 1` 配对。
- **`routing-l1` 题面去「禁止调用工具」措辞**：`routing-explicit-no-tools`（95%，仅报告）反映题面偏人工约束，后续在 L2 能力基准或下一版新题追加时逐步改为自然任务表述。
- **M4 反事实复核脚本化**：当前已为 `dispatch-decision-cue-broad-policy`、`memory-permanence-cue-policy` 与 `memory-broad-update-cue-on-boundary-chains` 沉淀了可执行检查；其余类型出现 ≥ 2 次再按章程 §4 沉淀。
