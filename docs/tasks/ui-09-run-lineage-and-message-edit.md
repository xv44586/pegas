# Task: UI-09 Run 谱系树、主对话版本切换与用户输入编辑重发

- **Feature ID**: `UI-09`
- **变更分级**: High-Risk（SQLite 增量 Migration `008_run_lineage.sql` + `@pegas/contracts` 核心 `RunSchema` + 编辑重发状态机）
- **基线 Commit**: `4b3f027`
- **目标用户结果**：
  1. 主对话页同一 Task 的多轮交付不再隐藏历史结果：卡片顶部提供 `‹ 第 k/n 轮 ›` 原地翻轮切换，重跑进行中底部保留「查看上轮结果」折叠入口。
  2. 事情详情页（`TaskArchiveModal`）展示轻量化缩进 Run 谱系树，区分兄弟重跑（`retry_sibling` / `edit_origin`）与父子接力（`rework_child` / `resume_child`），点选节点切换该轮输入指令、交付正文与评价。
  3. 用户消息气泡支持「编辑并重发」：纯闲聊局部版本切换（`< k/n >`）；未合并 Task 原地触发 `edit_origin` 新 Run（运行中先中止旧 Run 置 `superseded`）；已合并 Task 派生新 Task（继承 `upstreamTaskIds`）。

## 验收条件

1. `008_run_lineage.sql` 幂等迁移，老库历史 `runs` 默认 `parentRunId = null`, `triggerKind = 'initial'`, `triggerInstruction = null`。
2. `POST /v1/tasks/:id/reopen` 支持 `mode` 与 `baseRunId`，自动写入 `parentRunId`、`triggerKind`、`triggerInstruction`；`running` 重跑先中止旧 Run 并置 `superseded`；`waiting_approval` / `waiting_continue` 返回 409。
3. `POST /v1/messages/:eventId/edit` 完整支持纯 Chat 局部版本替换、未合并 Task 原地 `edit_origin` 重跑、已合并 Task 派生新 Task，并受状态守卫保护。
4. 主对话页交付卡可原地翻轮，用户气泡支持内联编辑重发与多版切换；`TaskArchiveModal` 展示 `RunLineageList`。
5. `pnpm typecheck`、`pnpm --filter @pegas/web build` 与回归测试全部通过。

## 非目标

- 不做全局任意节点消息多叉树；不做同一 Task 多分支并发 worktree。

## 数据、权限与架构边界

- 零新增表，仅在 `runs` 追加 3 个向后兼容列；Chat 编辑版本存于 `timeline_events.metadata_json`。

## 失败恢复与回滚方式

- 008 Migration 仅追加可空/默认值列，代码回滚到 007 版本无兼容性破坏。
- 编辑重发的状态写入在单个 `tx.run()` 事务内完成，不丢失用户新输入的文本。
