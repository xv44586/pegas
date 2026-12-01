# AO-01 单实例启动保护

Feature ID `AO-01`。防止同一 `PEGAS_HOME` 下的第二个服务实例清理首个实例正在执行的 Run。

## 用户结果与验收

- 同一数据目录已有服务时，第二个实例启动失败且明确报告实例冲突。
- 第二个实例在任何僵尸 Run 恢复/清理前完成冲突检查，不得中断已有 Worker。
- 服务崩溃后遗留的 Unix socket 可以在确认无监听者时清理并启动。
- 自动化测试复现同 socket 的第二次启动，确认既有实例仍保有 socket。

## 非目标

- 不改 Router 的任务判定、不改 Worker 槽位策略、不引入数据库迁移。
- 不改变定时任务入箱、Run 重放或人工重跑语义。

## 数据、权限与架构边界

沿用 `~/.pegas/run-bridge.sock` 作为本机服务实例占用标记。启动冲突检查须先于 `listZombieRuns()` 和 `markRunFailed()`。冲突时不修改任务、Run 或 Inbox 状态。

## 失败恢复与回滚

活动 socket 冲突时直接退出，不删除 socket。进程异常退出遗留无监听者的 socket 时允许清理后重试。回滚为恢复此前 bridge 启动顺序与行为；不涉及数据格式变化。

## 验收证据

- Local Bridge 同路径重复启动回归测试。
- `pnpm check` 全绿，并核对启动阶段顺序与冲突时数据库状态不变。
- 2026-12-01：故障 Run `run-8d79077a` 的 RouterTrace 为 `continue_task`，数据库含 `run_started` 后 130 秒出现启动恢复专用错误 `Interrupted by server restart or sleep`；当时监听进程启动时间早于该 Run 约 69 分钟。新增重复 socket owner 用例会在旧实现中失败，修复后通过。
- 验证：contracts/server/web 类型检查通过；31 个测试文件、123 个测试通过；Architecture Guard 检查了 socket 占用先于僵尸 Run 扫描。
