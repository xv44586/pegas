# Task: EX-01 / EX-06 / UI-07 — 外部 CLI 沙箱审批桥接、按项目隔离执行器私有态与重跑卡片收口

- **Feature IDs**: `EX-01`, `EX-06`, `UI-07`
- **Branch / Worktree**: `feat/ex-01-dsh-approval-and-rerun-ux` (`../worktrees/ex-01-dsh-approval-and-rerun-ux`)

## 1. 目标用户结果
1. 当 `dsh`（headless profile 禁用交互式审批）因目录沙箱受限返回 `BLOCKED` 时，Pegas 自动识别并弹出 3 秒 `DecisionCard` 审批卡与顶栏审批提醒；用户点击批准后，自动带着 `--permission-mode workspace-write --add-dir <dir>` 与 `--session-id <ref>` 续跑。
2. 执行器私有状态不仅与宿主全局目录隔离，还进一步按项目隔离到 `~/.pegas/executors/<execId>/project-<projectId>`（无归属任务落入 `standalone`），避免不同项目共用会话/缓存/配置。
3. 任务重跑时，主对话流不再堆叠同一任务的多张旧交付卡片：仅保留最新一轮卡片并显示「第 N 轮」入口直达 `TaskArchiveModal` 查看完整历史；任务运行/等待审批期间隐藏旧交付卡；`BLOCKED` / 失败结果使用琥珀态而非误导性绿点。

## 2. 验收条件
- [x] `detectDshSandboxBlock` 识别沙箱阻塞并归一化目标写目录（如 `../worktrees/<slug>` -> `<parent>/worktrees`）。
- [x] `postProcessDshEvent` 将 headless 沙箱拒绝转为 `approval_needed` 并附带 `decisionContext` 与 `grantedDirs`。
- [x] `POST /v1/approvals/:id/resolve` 批准后解析 `grantedDirs` 与最新 `executorSessionRef` 传给 `RunManager.startRun`。
- [x] `resolveExecutorStateDir` 将每个执行器私有目录按 `projectId` 隔离。
- [x] `ConversationPage.tsx` 折叠同任务历史交付卡、运行中隐藏旧卡、标注 `第 N 轮` 并区分阻塞/失败色点（文件保持 `<= 400` 行）。
- [ ] `pnpm check` 与 `pnpm build` 全绿通过。

## 3. 非目标
- 不新增 SQLite Migration（审批决策上下文复用 `payload_preview` JSON 载荷回填，保持 schema v7 零破坏）。
- 不在本任务新增输入框权限策略切换胶囊（留待 `EX-06` 后续 UI 任务）。

## 4. 架构与回滚边界
- 具体执行器名称（`dsh`）严格限定在 `server/src/executor/adapters/dsh-adapter.ts`，不泄露至 `adapter.ts` / `contracts` / `domain`。
- 回滚方式：单 commit 独立合入 `main`，必要时 `git revert <commit>` 即可无损回退；已生成的 `project-<id>` 子目录为纯隔离状态目录，无数据库迁移依赖。
