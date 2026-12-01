# Task: UI-10 Codex 风格单事动态过程流与结束后整体折叠

- **Feature ID**: `UI-10`
- **变更分级**: Standard（复用现有 `run_audit_entries` 与 SSE 契约，零新增数据库表/Migration）
- **基线 Commit**: `99482a5`
- **目标用户结果**：
  1. 任务执行中（`LiveRunCard`），在同一张单事卡片内按时间顺序动态交替呈现：**折叠的工具调用批次**（如 `读取了 3 个文件 · 运行了 2 条命令`，点击可展开看每次命令和结果；当前进行中的工具高亮显示）与 **Worker 中间汇报自然段**，直到结束。
  2. 任务完成后（`DeliveryVersionCard`），整个过程流自动收拢为顶部一行极简折叠条 **`用时 X 分 Y 秒 · N 次工具调用 ∨`**（点开按需回看完整的「工具批次 ↔ 中间汇报」交替流），下方干净直出最终交付结果。

## 验收条件

1. `SseMessageSchema` 新增 `run_progress_note`；`RunManager` 将 `committed` 中间汇报段落与预算进展写入 `run_audit_entries`（`entry_type = 'progress_note'`）并广播 SSE。
2. `publishWorkerDelivery` 同事务在 `delivery_card.metadata` 写入 `durationMs` 与 `toolCount`，刷新页面无需 N+1 查询即可渲染折叠条。
3. 前端 `run-activity-grouping.ts` 正确将连续工具调用聚合为语义摘要批次并在中间汇报处切段；`RunActivityStream.tsx` 在运行中展开交替过程流、在完成后默认整体折叠。
4. 补齐单元测试与全量 `pnpm check` + `@pegas/web build` 通过。

## 非目标

- 不引入 Router 对最终结果的二次 LLM 改写（保持原文直出，零额外延迟与失真）。
- 不新增 SQLite 表或 Migration。

## 失败恢复与回滚方式

- 零 schema 变更，可直接 `git revert` 回滚。
