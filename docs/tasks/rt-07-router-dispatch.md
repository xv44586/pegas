# RT-07 Router 决策到 Worker 接线闭环

Feature ID `RT-07`。用户通过 Web 或 Telegram 发来的控制命令、普通消息与任务回复，必须按 Pure Router 决策实际落到正确的 Chat、Task 或 Worker 状态转换。

## 用户结果与验收条件

- Web `/tasks` 返回可读的活跃任务列表；`/stop` 取消当前可取消的任务并停止对应 Worker；`/team <目标>` 创建无命令前缀标题的 Team Task。
- Stage 1 的 `needs_confirmation` 会显示并保存确认提示，不采用候选决策；`direct_reply` 会显示和记录 Router 回复。
- Router JSON 解析失败不会被 `ACTIONABLE_RE` 静默升级成 Task；显式 `@项目` 只提供项目候选上下文，不会单独强制建 Task。
- `waiting_approval` 不能由普通消息重开；`waiting_continue` 不会返回虚假的 `continued: true`，而是明确要求走预算决策入口。
- Web 与 Telegram 显式任务/回复目标进入同一决策逻辑；Telegram 用户消息不再绕过 Router 直接创建 Task。
- 超过 12 个活跃 Task 时，Router 上下文仍包含最近更新的可续接 Task。
- 自动化测试覆盖 API/SSE 与 Telegram Inbox 的主链路，验证无重复建 Task/Run 和错误状态转换。

## 非目标

- 不新增数据库表/迁移，不重写 Task/Run 状态机，不改变审批与预算决定的数据契约。
- 不改 Telegram Bot 的账号配置 UI，也不引入新的 Router 模型或第三方服务。

## 数据、权限与架构边界

- SQLite 仍是 Task/Run/Timeline 的权威状态。所有消息目标与 Router Trace 必须落在同一条可审计时间线。
- `waiting_approval` 与 `waiting_continue` 只能经现有审批/预算 API 转换；普通聊天不能绕过其决策卡。
- `manage_meta` 只能执行定义的 Task 操作；`/stop` 不终止服务进程。
- Router 只作分类，Worker 工具与审批策略仍由既有 RunManager 和 ExecutorAdapter 执行。

## 失败恢复与回滚

- Router JSON/schema 最多重试一次；仍无法解析或低置信时以可见确认提示收口，不创建 Task、不启动 Run；用户后续确认消息重新路由。
- Telegram 入站继续由 Event Inbox 去重与租约保护；路由失败不得 ACK 为已处理，确保可重试。
- 回滚为回退该分支；不涉及持久化格式变化。

## 验收证据

- `pnpm check` 全绿；API 集成测试验证命令、确认、审批/预算状态拒绝及 Web/Telegram 续接。
