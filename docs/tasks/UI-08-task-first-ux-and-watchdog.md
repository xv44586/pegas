# 任务单：UI-08 Task-First 心流交互规范、双层级因果图谱与 Watchdog / Harness 复盘设计定稿

## 1. Feature ID 与目标用户结果
- **关联 Feature ID**：`UI-08`（Task-First 心流 UI/UX、双层级因果图谱与视觉证据体系）、`AO-07`（Task Watchdog 运行态巡检与 Router 汇报门控）、`AO-08`（Run 级 `👍 / 👎` 人工评测与 Harness 复盘闭环）
- **变更分级**：标准文档与设计基准定稿（零运行时代码变更，沉淀为后续全部前端与后端 Watchdog / Harness 开发的单一规格源与交互基准原型）
- **目标用户结果**：
  1. 彻底明确 `Task` 作为 Pegas 唯一一等公民、`Timeline` 作为零归类唯一入口流、`Project/Memory` 作为幕后基础设施的全局心智模型，消除「新话题 / 项目目录树」等认知摩擦。
  2. 定义「单事完整档案（4 视角）」「双层级因果图谱（宏观事项全景图 + 微观单事因果图）」「可折叠 Run & Plan Card」「结构化 Tool Call Accordion」「3 秒决策上下文」「5 类视觉化证据」与「Tactile Studio」视觉材质体系，并随仓落地可交互视觉参考原型 `docs/assets/ui-ux-v4-prototype.html`。
  3. 定义系统级 `TaskWatchdog` 定期巡检机制、Router 分级汇报门控、前端三处实时状态查看入口与 Run 级 `👍 / 👎` Harness 复盘日志闭环。

## 2. 验收条件（可验证）
1. `docs/UI-UX-DESIGN.md` 已完整更新为 Task-First 心流版设计规范，覆盖领域本体、空间架构、单事完整档案（4 视角）、3 秒决策上下文、5 类视觉化证据、Run 级 `👍 / 👎` 复盘闭环、Watchdog + Router 汇报门控、Tactile Studio 材质与 4 组核心原创交互组件规格、分阶段落地计划与开发交接约束。
2. 100% Pegas 原创可交互基准原型已入库 `docs/assets/ui-ux-v4-prototype.html`，并经实机浏览器（`1440×900` 与 `390×844`）验证零控制台错误、零横向溢出。
3. `docs/FEATUREMAP.md` 已同步登记 `UI-08`、`AO-07`、`AO-08`（如实标记为 `Scaffold`），并清理 `RT-05` 中过时的「手动开启新话题」表述，确保活文档单源一致。
4. 在当前独立 worktree 及合入 `main` 后分别执行 `pnpm check`（类型检查 + 全量 Vitest + `architecture-guard` + `lesson-guard`）全部通过。

## 3. 非目标（明确不做什么）
- 本次交付仅完成产品交互、Watchdog 与 Harness 评测规格文档、交互基准原型入库与 Feature Map 同步，**不修改** `packages/contracts`、`server/src` 或 `web/src` 运行时代码（由后续开发按 `docs/UI-UX-DESIGN.md` 第 7 节分 Phase 1–3 独立分支落地）。

## 4. 数据、权限与架构边界
- 严格遵循 `docs/ARCHITECTURE.md` 中的 `Task / Run / TimelineEvent / Project / ArtifactKind` 既定边界；不引入与后端脱离的「Topic / Multi-Chat」新表或伪概念。
- Watchdog 巡检遵循 `RunOutcome`（`silent` / `emit_outbox`）与 `Past Messages` 去重原则，基础探针零 LLM 开销。
- 所有第三方开源/竞品调研笔记外置于 `../pegas-workspace/research/`，仓库内仅保留 Pegas 自有设计文档与原创交互基准原型。

## 5. 回滚方式
- 纯文档与原型资产提交，直接 `git revert` 对应 commit 即可无副作用回滚。
