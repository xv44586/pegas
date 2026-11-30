# Task: EX-06 — CLI 兜底后处理补全与非权限 BLOCKED 自动转人工介入

- **Feature ID**: `EX-06`
- **Branch / Worktree**: `feat/ex-06-blocked-handback-bridge` (`../worktrees/ex-06-blocked-handback-bridge`)

## 1. 目标用户结果
1. 补全 `CliSubprocessAdapter` 在无 JSON 终态事件、由 `exitCode === 0` 兜底生成 `completed` 时的 `postProcessEvent` 调用，确保所有 `dsh` 退出路径均触发沙箱审批桥接。
2. 任意执行器（`dsh` / `pi` / `builtin` 等）以 `exit 0` 返回非权限类的 `BLOCKED:` / `需要人工介入：` 汇报时，不再被误标为 `completed` 并落绿点交付卡，而是自动挂起为 `waiting_approval`（`actionKind: 'human_intervention'`），弹出带内联补充输入框的「需要人工介入」3 秒决策卡；用户填写补充说明点击「继续执行」后带入说明续跑，点击「中止任务」则结束任务。

## 2. 验收条件
- [x] `ApprovalActionKindSchema` 扩展 `'human_intervention'`（零 SQLite 迁移）。
- [x] `CliSubprocessAdapter` `exitCode === 0` 兜底路径调用 `postProcessEvent`。
- [x] `RunManager` 识别非权限顶格 `BLOCKED` / `需要人工介入`（不误伤 `DONE` 或普通正文），转为 `human_intervention` 挂起且不写 `delivery_card`。
- [x] `DecisionCard` 支持可选内联补充输入框，`ConversationPage` 与 `DynamicCapsule` 为 `human_intervention` 展示「需要人工介入 / 继续执行 / 中止任务」。
- [x] `routes-tasks.ts` 批准 `human_intervention` 时将人工补充说明注入续跑提示词。
- [ ] `pnpm check` 与 `pnpm build` 全绿通过。

## 3. 非目标
- 不新增独立数据库状态列或迁移（复用既有 `waiting_approval` + `approvals` 机制与 `progress.md` 断点）。

## 4. 回滚方式
- 单 commit 独立合入 `main`，必要时 `git revert <commit>` 即可无损回滚。
