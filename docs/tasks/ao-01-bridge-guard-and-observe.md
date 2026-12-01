# Task: AO-01 Local Bridge 单实例 Fail-Closed 守卫与定时事件 Observe 审计补齐

- **Feature ID**: `AO-01`
- **基线 Commit**: `a32616f`
- **目标用户结果**：
  1. 当现有 Local Bridge socket 探测返回非 `ECONNREFUSED`/`ENOENT` 错误（如 `EPERM`/`EACCES`）时，新实例 fail-closed 拒绝启动，绝不误删活跃实例的 socket 文件。
  2. 当已入箱的 `timer_fired` 事件在消费时其对应 schedule 已切换为 `observe` 模式，按 `docs/architecture.md §7.1` 写入 `observe_audit_logs` 审计记录而非静默丢弃；定时 follow-up 优先继承来源任务的 `workerProfile`。

## 验收条件

1. `socketHasListener` 遇到 `EPERM`/`EACCES` 等非 stale 错误时拒绝删除 socket 并阻止第二实例启动；仅在 `ECONNREFUSED`/`ENOENT` 时清理 stale socket。
2. `ScheduledRunDispatcher.dispatch` 在 schedule 当前 `dispatchMode === 'observe'` 时写入 `observe_audit_logs` 且不创建 Task/Run；`off` 时仍静默跳过。
3. 关联了 `source` 任务的定时 follow-up 继承 `source.workerProfile`，无来源任务时默认 `'life_ops'`。
4. 补充自动化回归测试，且 `pnpm check` 通过。

## 非目标

- 不改动 SQLite schema 或 migration。
- 不改动普通 `auto` 模式的定时触发与恢复语义。

## 数据、权限与架构边界

- 仅修改 `server/src/bridge/local-bridge.ts` 与 `server/src/scheduler/scheduled-runs.ts` 及对应单测。
- 维持单进程单实例边界与 `ops.inTransaction` 事务原子性。

## 失败恢复与回滚方式

- 纯代码逻辑修复，无持久化格式变更，可直接 `git revert` 回滚。
