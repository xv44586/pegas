# 任务单：UI-08 Task-First 心流交互规范与 Watchdog 巡检设计定稿

## 1. Feature ID 与目标用户结果
- **关联 Feature ID**：`UI-08`（Task-First 心流 UI/UX 与视觉证据体系）、`AO-07`（Task Watchdog 运行态巡检与 Router 汇报门控）
- **变更分级**：标准文档架构定稿（零运行时代码变更，但沉淀为后续全部前端与后端 Watchdog 开发的单一规格源）
- **目标用户结果**：
  1. 彻底明确 `Task` 作为 Pegas 唯一一等公民、`Timeline` 作为零归类唯一入口流、`Project/Memory` 作为幕后基础设施的全局心智模型，消除「新话题 / 项目目录树」等认知摩擦。
  2. 定义「单事完整档案」「3 秒决策上下文」「5 类视觉化证据」与「可折叠极简左侧栏 + 顶部灵动后台胶囊」完整交互规范。
  3. 定义系统级 `TaskWatchdog` 定期巡检机制、Router 分级汇报门控与前端三处实时状态查看入口，消除长任务“疑似挂起”的焦虑。

## 2. 验收条件（可验证）
1. `docs/UI-UX-DESIGN.md` 已完整更新为 Task-First 心流版设计规范，覆盖领域本体、空间架构、单事完整档案、3 秒决策上下文、5 类视觉化证据、Watchdog + Router 汇报门控、色彩排版与三阶段落地计划。
2. `docs/FEATUREMAP.md` 已同步登记 `UI-08` 与 `AO-07`（如实标记为 `Scaffold`），并清理 `RT-05` 中过时的「手动开启新话题」表述，确保活文档单源一致。
3. 在当前独立 worktree 执行 `pnpm check`（类型检查 + 全量 Vitest + `architecture-guard` + `lesson-guard`）全部通过。

## 3. 非目标（明确不做什么）
- 本分支仅完成产品交互与 Watchdog 架构规格文档入库与 Feature Map 同步，**不修改** `packages/contracts`、`server/src` 或 `web/src` 运行时代码（将在后续按 Phase 1–3 分独立分支落地）。

## 4. 数据、权限与架构边界
- 严格遵循 `docs/ARCHITECTURE.md` 中的 `Task / Run / TimelineEvent / Project / ArtifactKind` 既定边界；不引入与后端脱离的「Topic / Multi-Chat」新表或伪概念。
- Watchdog 巡检遵循 `RunOutcome`（`silent` / `emit_outbox`）与 `Past Messages` 去重原则，基础探针零 LLM 开销。

## 5. 回滚方式
- 纯文档提交，直接 `git revert` 对应 commit 即可无副作用回滚。
