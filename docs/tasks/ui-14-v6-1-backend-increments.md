# UI-14 V6.1 五项后端增量能力与前端接入

- **Feature ID**：`UI-14`
- **基线规格**：`docs/ui-ux-v6-design-spec.md` §0（V6.1 增量）
- **目标用户结果**：补齐全局实时日志 SSE、`AGENTS.md` 独立上下文分段、`manual.md` UI 安全编辑与冲突检测、定时任务 `cron + until` 创建与 3 次连续失败熔断，以及浏览器 CDP 热接管工程评估。

## 验收条件

1. **全局实时日志 SSE**：`SseHub` 维护 40 条环形缓冲与进程级 `bootId`，暴露 `GET /v1/ops/logs` 与 `ops_log` 事件并在生产写路径发布；前端 `LiveLogStore` 按 `(epoch, serverSeq)` 合并去重，重启后序号重置不丢新日志。
2. **`AGENTS.md` 独立分段**：`ContextBreakdownSchema` 与 `ContextAssembler` 独立输出 `projectInstructions`，与 `taskAndHistory` 互斥且 6 段之和严格等于 `total`，同时保留发给 Pi 的原始提示词内容与顺序。
3. **`manual.md` UI 读写与并发保护**：`GET/PUT /v1/memory/manual` 先校验后发响应（无 `ERR_HTTP_HEADERS_SENT`），64 KiB 上限原子写入并返回 SHA-256 `version`，旧版本保存返回 `409 manual_conflict`，`ManualMemoryEditor` 挂载于「能力与记忆」面板并支持冲突重载。
4. **定时任务 `cron + until` 与 3 次失败熔断**：`POST /v1/schedules` 支持 `cron`/`runAt` + `until`；`SingleProcessScheduler` 到期自动停用；`RunManager` 通过 `schedule.task_origin.<taskId>` 回写 Worker 终态（含审批续跑、排除主动取消），`OpsRepository` 按有界 `recordedOccurrences` 集合去重，旧周期重跑成功或失败均不干扰当前熔断计数，连续 3 个新周期失败自动熔断暂停。
5. **浏览器 CDP 热接管评估**：落地 `docs/browser-cdp-handoff-eval.md` 并登记至 `docs/index.md`。

## 非目标与回滚

- 不引入 SQLite Schema Migration（`until`、`consecutiveFailures` 与 `recordedOccurrences` 持久化于既有 `schedules.payload_json`）。
- 回退本 PR 并重建即可回滚，不影响既有 SQLite 数据可读性。

## 验证证据

- `pnpm ratchets:check`、`pnpm typecheck`、`pnpm build`、`test/v6-1-backend-increments.test.ts`、`test/rt-10-v3-worker-clarification.test.ts`、`test/durable-scheduler.test.ts` 及 GitHub Actions CI 全绿。
