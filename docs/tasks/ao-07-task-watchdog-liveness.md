# Task Brief: `AO-07` Task Watchdog 运行态定期巡检、Router 汇报门控与实时生命体征

- **Feature ID**: `AO-07`（同步补齐 `docs/ui-ux-design.md` §4.1/§4.2/§7 Phase 1 决策上下文与扩展视觉产物契约）
- **实施分支**: `feat/ao-07-task-watchdog-liveness`
- **隔离 Worktree**: `../worktrees/ao-07-task-watchdog-liveness`
- **基线 Commit**: `101bba4`
- **变更分级**: `Standard`
- **创建日期**: `2026-11-30`

## 目标用户结果

针对「后台任务长时间静默，用户无法确认进程是否存活或进展到哪一步、担心盲等」的痛点，交付系统级 **Task Watchdog + Router 防噪汇报门控 + 实时生命体征 API/SSE** 后端闭环，并补齐 Phase 1 的 3 秒决策上下文与扩展视觉产物契约：
1. 系统在零 LLM 成本下每 `60s` 自动巡检所有 `running` / `queued` 状态的 `Task` 与 `Run`，实时采集进程存活（`pgid`）、租约状态（`leaseExpiresAt`）、累计耗时、最近活跃时间、当前阶段与脱敏尾部输出（`TaskLivenessSnapshot`）；
2. 通过 SSE `run_liveness` 持续向前端推送实时生命体征，并由确定性 Router 汇报门控严格防噪：健康态 `silent` 零打扰；长耗时静默态 `ambient_update` 仅在超阈值且 `Past Messages` 未重复时发 1 条温和进度；疑似卡死/失联态 `escalate_stalled` 升级为带 3 秒决策上下文与 4 项恢复选项的 L2 恢复决策卡（按 Run/卡死周期严格去重）；
3. 暴露 `POST /v1/tasks/:id/probe`（立即手动巡检）与 `GET /v1/ops/liveness`（查询当前全部活跃任务快照），供 `UI-08` 前端三处实时状态入口直接消费。

## 验收条件

1. **契约层补齐（`packages/contracts/src/`）**：
   - 新增 `packages/contracts/src/watchdog.ts` 并从 `index.ts` 全量导出：`TaskLivenessHealthSchema`（`healthy | quiet | stalled`）、`WatchdogReportModeSchema`（`silent | ambient_update | escalate_stalled`）、`DecisionRiskLevelSchema`（`low | medium | high`）、`DecisionContextSchema`、`TaskLivenessSnapshotSchema`；
   - `packages/contracts/src/domain.ts`：`ArtifactKindSchema` 增补 `'diagram' | 'video' | 'doc_diff'`；新增 `ApprovalRequestSchema`（含可选 `decisionContext?: DecisionContext`），保持 100% 向后兼容；
   - `packages/contracts/src/sse.ts`：`SseMessageSchema` 增补 `type: 'run_liveness'` 事件，携带 `TaskLivenessSnapshotSchema`。
2. **零 LLM 成本 `TaskWatchdog`（`server/src/domain/task-watchdog.ts`）**：
   - 维护活跃 Run 内存态（`recordRunStarted` / `recordRunActivity` / `recordRunEnded`），保存最近 5 行经 `PrivacyMasker` 脱敏的 `tailPreview` 与防噪去重时间戳；
   - 支持可配置阈值（`probeIntervalMs = 60_000`、`quietThresholdSec = 90`、`stalledThresholdSec = 300`、`ambientNoticeThresholdSec = 600`）与可注入 `nowFn` / `isProcessAliveFn`；
   - `evaluateSnapshot(taskId, nowMs?)` 综合 DB 状态、`pgid` 存活检测（`process.kill(pgid, 0)`，`EPERM` 视作存活、`ESRCH` 视作失联）、`leaseExpiresAt` 与静默时长输出 `TaskLivenessSnapshot`；
   - Router 防噪门控 `decideWatchdogReport`：`healthy -> silent`（仅推 SSE，0 timeline/outbox 写入）；`quiet -> ambient_update`（超阈值且 `Past Messages` 无近期同类记录时发 1 条温和提示）；`stalled -> escalate_stalled`（发 1 条结构化 L2 3 秒恢复决策卡至 `timeline_events` 与 `outbox_messages`，含 4 项恢复选项并按卡死周期去重）；
   - 提供 `probeTask(taskId, { force? })`、`probeAll()`、`listSnapshots()`、`getSnapshot(taskId)`、`start()` / `stop()`（定时器调用 `.unref()`）。
3. **主链路完整接线**：
   - `RunManager` 将 `startRun`、`text_delta`、`tool_start`、`tool_end`、`approval_needed`、`completed`、`failed`、`cancel` 生命周期钩入可选 `watchdog?: TaskWatchdog`（同时拆分纯辅助逻辑保持 `run-manager.ts <= 500` 行）；
   - `server/src/index.ts` 创建、启停并注入 `TaskWatchdog` 至 `RunManager` 与 `createApiServer`；`SingleProcessScheduler` 支持可选 `watchdog` 钩子；
   - 新增 `server/src/api/routes-watchdog.ts` 并接入 API 路由：`POST /v1/tasks/:id/probe` 与 `GET /v1/ops/liveness`。
4. **自动化验证与工程红线**：
   - 新增 `test/task-watchdog.test.ts`，覆盖 `healthy / quiet / stalled` 三态与去重、`Past Messages` 防重复、密钥脱敏、`RunManager` 接线、`/v1/tasks/:id/probe` 与 `/v1/ops/liveness` 路由及新契约校验；
   - 所有 `packages/contracts/src/` 与 `server/src/` 源码文件严格 `<= 500` 行，零显式 `any` / `@ts-ignore` / 未注释静默 `catch`；
   - 通过 `pnpm typecheck` 与 `vitest run test/task-watchdog.test.ts test/architecture-guard.test.ts test/lesson-guard.test.ts test/ratchets.test.ts`。

## 非目标

- 不在本次分支改动前端 React 页面与 Tactile Studio UI 组件（前端三处实时状态入口归属 `UI-08`）；
- 不新增 SQLite Migration 或数据库表（复用既有 `runs`、`timeline_events`、`outbox_messages`、`run_audit_entries`）；
- 不在基础探针中引入 LLM 调用（保持基础巡检 0 Token 成本）；
- 不自动强杀疑似卡死的任务进程（升级为 L2 决策卡由人类选择恢复动作）。

## 数据、权限与架构边界

- **数据边界**：生命体征活动缓存驻留进程内存并随 Run 结束清理；仅在触发 `ambient_update`（超阈值）或 `escalate_stalled` 时写入 `timeline_events` / `outbox_messages` / `run_audit_entries`，并先校验 Run 外键存在性。
- **隐私与权限边界**：`tailPreview` 与 `currentPhase` 全部经 `PrivacyMasker` 脱敏后再进入内存缓存、SSE 广播、Timeline 与 Outbox；Watchdog 仅做只读探针与汇报，不直接修改用户工作区或执行副作用命令。
- **架构边界**：`packages/contracts/src/` 与 `server/src/domain/` 严禁出现具体外部执行器标识；所有后端与契约文件严格满足 `<= 500` 行红线与 `ENG-06` 棘轮约束。

## 失败恢复与回滚方式

- **失败恢复**：`TaskWatchdog` 定时器采用 `.unref()`，单任务探针异常隔离不影响其余活跃任务或主服务运行；服务重启后可从 DB 活跃 `tasks` / `runs` 自动重建巡检对象。
- **向后兼容与回滚**：新增契约字段均为可选或扩展枚举，`RunManager` / `createApiServer` / `SingleProcessScheduler` 的 `watchdog` 参数全部可选；如需回滚直接 `git revert` 本分支提交即可，无数据库结构残留。
