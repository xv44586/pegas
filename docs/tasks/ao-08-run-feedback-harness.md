# Task Brief: `AO-08` Run 级 `👍 / 👎` 人工评测反馈与 Harness 复盘日志

- **Feature ID**: `AO-08`（登记于 `docs/feature-map.md` 第 7 节）
- **实施分支**: `feat/ao-08-run-feedback-harness`
- **隔离 Worktree**: `../worktrees/ao-08-run-feedback-harness`
- **基线 Commit**: `101bba4`
- **变更分级**: `High-Risk`（涉及 SQLite Migration `007_run_feedback.sql` 新表与索引、控制面写接口与每日简报聚合链路）
- **创建日期**: `2026-11-30`

## 目标用户结果

围绕 `docs/ui-ux-design.md` §4.3 与 §7 Phase 1，建立 Run 级 `👍 / 👎` 人工评测反馈与 Harness 复盘闭环的后端基础设施：
1. 每次 `Run` 交付或助手回复结束后，用户可一键打标 `👍` 或 `👎`（附带可选 1–5 个标准失败归因标签与 1 行备注），且支持随时原地切换/更新，保持单一幂等记录；
2. 后端写入时自动从本地 SQLite（`runs` / `tasks` / `timeline_events`）补齐 `taskId`、`executorId`、`workerProfile`、`routerTrace` 与 `contextSnapshotPath`，使每条差评具备完整 Harness 复盘上下文；
3. 同时兼容无 `Run` 的纯对话回复反馈（合成标识 `runId = evt:<eventId>`、`taskId = null`）；
4. 通过 `GET /v1/ops/feedback`、`GET /v1/tasks/:id/feedback` 与每日简报 `BriefingService`（`Harness 评测复盘` 摘要）提供集中复盘出口。

## 验收条件

1. **SQLite 增量迁移（`server/src/storage/migrations/007_run_feedback.sql`）**：
   - 新增 `run_feedback` 表（含 `run_id UNIQUE`、`rating CHECK (rating IN ('up', 'down'))`、`reasons_json`、`note`、`executor_id`、`worker_profile`、`router_trace_json`、`context_snapshot_path`、`created_at`、`updated_at`）；
   - 新增 3 个索引：`idx_run_feedback_rating_created`、`idx_run_feedback_task_id`、`idx_run_feedback_event_id`；
   - `TransactionManager.currentSchemaVersion()` 升级至 `7`，重复启动幂等跳过迁移写锁。
2. **契约定义（`packages/contracts/src/feedback.ts` 并从 `index.ts` 重导出）**：
   - 定义并导出 `RunFeedbackRatingSchema`、`RunFeedbackReasonSchema`、`RunFeedbackSchema`、`SubmitRunFeedbackInputSchema`、`RunFeedbackSummarySchema` 及对应 TypeScript 类型；
   - 非法 `rating`、未知 `reason`、超过 5 个 `reasons` 或超过 1000 字符 `note` 均被 Zod 拒绝。
3. **存储仓储与自动补全（`server/src/storage/repositories/feedback-repo.ts`）**：
   - `FeedbackRepository(tx: TransactionManager)` 的所有写操作严格在 `tx.run()` 事务内执行；
   - `upsert` 按 `run_id` 幂等更新：保留首次 `id` 与 `createdAt`，刷新 `updatedAt`；从 `down` 切换回 `up` 时，若未显式传入 `reasons` 则清空失败归因标签；
   - `upsert` 自动关联查询 `runs`、`tasks`、`timeline_events` 补齐缺失的 `taskId`、`executorId`、`workerProfile`、`routerTrace`、`contextSnapshotPath`；
   - 提供 `getByRunId`、`listByTaskId`、`listByRunIds` 与 `list({ rating, taskId, limit, sinceIso }) -> { items, summary }`。
4. **控制面 API 与简报接线**：
   - 新增 `server/src/api/routes-feedback.ts` 并挂载至 `server/src/api/server.ts`（`feedbackRepo` 可选，未传入时基于 `tx` 自动构造，不破坏既有调用方）：
     - `POST /v1/runs/:id/feedback`：校验输入并执行幂等 `upsert`，返回 `200 { ok: true, feedback }`；
     - `GET /v1/ops/feedback`：支持 `rating`、`taskId`、`limit`、`since` 过滤，返回 `200 { items, summary }`；
     - `GET /v1/tasks/:id/feedback`：返回指定任务关联反馈 `200 { items }`；
   - `server/src/domain/briefing-service.ts` 可选注入 `FeedbackRepository`，生成近 24 小时 `Harness 评测复盘` 摘要与结构化 `feedbackSummary` / `harnessFeedback`；
   - `server/src/index.ts` 构造 `FeedbackRepository` 并注入 `BriefingService` 与 `createApiServer`。
5. **自动化验证与红线门禁**：
   - 更新 `test/storage-and-migrations.test.ts` 与 `test/api-server-and-sse.test.ts` 校验 Schema Version `7` 与新表索引；
   - 新增 `test/run-feedback.test.ts` 覆盖幂等切换、SQLite 自动补全、过滤聚合、纯对话 `evt:<eventId>`、简报复盘集成、非法输入拦截与路由处理器测试；
   - 全量通过 `typecheck`、目标 Vitest 测试、`architecture-guard`、`lesson-guard` 与 `ratchets`。

## 非目标

- 不在本任务内修改 `web/` 前端页面（内联 `👍 / 👎` 反馈条与简报复盘面板在 `UI-08` Phase 3 落地）。
- 不引入自动改写 Prompt / Role Profile 的自修改逻辑（本任务仅负责客观采集、结构化持久化与复盘查询出口）。
- 不为 `run_feedback` 增加外键强约束到 `runs(id)`，以原生兼容 `evt:<eventId>` 纯对话反馈及历史清理后的记录保留。

## 数据、权限与架构边界

- **数据边界**：
  - 仅新增独立表 `run_feedback` 与 3 个二级索引，不改动既有 18 张表结构；
  - `run_id` 建唯一约束确保每个 `Run`（或合成对话事件 `evt:<eventId>`）仅存在一条权威反馈记录，避免重复点击产生脏数据。
- **权限边界**：
  - `/v1/runs/:id/feedback`、`/v1/ops/feedback`、`/v1/tasks/:id/feedback` 均受 `createApiServer` 既有 Fail-Closed Bearer Token 鉴权保护；
  - 仅支持用户主控台显式提交与读取，不向外部 Worker / MCP 暴露写权限。
- **架构边界**：
  - 所有 SQLite 写入封装在 `TransactionManager.run()` 内，禁止裸 `BEGIN IMMEDIATE`；
  - `packages/contracts/src/` 与 `server/src/domain/` 严禁出现具体执行器名称；
  - 所有 `.ts` 与 `.sql` 源码文件严格控制在 `<= 500` 行内，遵守 `ENG-06` 零 `any` / 零 `@ts-ignore` / 零无注释空 `catch` 棘轮。

## 失败恢复与回滚方式

- **幂等与崩溃恢复**：
  - `007_run_feedback.sql` 全部采用 `CREATE TABLE IF NOT EXISTS` 与 `CREATE INDEX IF NOT EXISTS`，且在 `TransactionManager.#applyPendingMigrations()` 单事务内与 `schema_migrations` 版本号原子提交；
  - `FeedbackRepository.upsert` 使用 `ON CONFLICT(run_id) DO UPDATE`，客户端网络超时重试或连点不会产生重复行或覆盖原始 `created_at`；
  - 自动补全查询仅做只读 `SELECT`，即使 `runs` / `tasks` / `timeline_events` 缺失或 `metadata_json` 损坏也会安全降级为 `null`，不阻断反馈写入。
- **向后兼容与回滚**：
  - 新表完全增量且独立，旧版本代码不会读写 `run_feedback`，无需停机即可平滑共存；
  - 若需彻底回滚 Schema，可在发布前通过 `scripts/pegas-upgrade.mjs` 的 `VACUUM INTO` 备份恢复数据库并回退代码版本，或直接执行 `DROP TABLE IF EXISTS run_feedback; DELETE FROM schema_migrations WHERE version = 7;` 清理而不影响任何既有业务数据。
