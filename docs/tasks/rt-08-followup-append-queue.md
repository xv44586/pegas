# Task Spec: `RT-08` 运行中插话 `append` 自动接续队列与按轮次归位展示

## 1. Feature ID 与目标用户结果

- **Feature ID**：`RT-08`
- **基线 Commit**：`a7df60b`（`main`）
- **目标用户结果**：
  - 任务运行中用户发送跟进指令时，Router 区分**中途纠偏（`steer_running`）**、**本轮完自动接续（`append_running`）**与**中止重跑（`supersede_and_rerun`）**。
  - 若是 `append_running`，不打断当前正在收尾的 Run；当前 Run 正常完成交付后，`RunManager` 自动消耗排队指令拉起下一轮 Run（且未在当轮消费的 `steer_running` 也会在 Run 结束后自动兜底接续，彻底杜绝外部 headless CLI 丢单）。
  - 用户可在主频道插话回执条上一键选择 **`立刻中止并改跑`** 或 **`取消排队`**，并在右侧单事焦点面板输入框按需切换 `排队接续 / 实时插话 / 中止重跑`。
  - 主频道不再把多轮交付强行叠进同一张卡，而是**按轮次归位**：第 1 轮在原位自动收紧为 1～2 行 `✓ 已完成` 摘要卡，第 2 轮紧贴触发它的插话气泡下方原地演进。

## 2. 验收条件（可验证）

1. **契约与路由**：`RouterDecisionSchema` 支持 `continue_task.subAction = 'append_running'`，`router-service.ts` 规范化并引导区分 `steer_running` / `append_running` / `supersede_and_rerun`。
2. **持久化队列与自动接续（零 Migration）**：复用 `timeline_events.steer_consumed_by_run_id` 与 `metadata.followUpStatus`，在 SQLite 真实集成测试中验证：
   - 运行中发送 `append_running` 写入 `queued` 状态且不中断当前 Run；
   - 当前 Run 正常完成后自动消耗排队事件并拉起新 Run（`parentRunId = 上一轮 Run`、`triggerKind = 'rework'`、`steerConsumedByRunId = 新 Run ID`）；
   - 运行中发送 `steer_running` 若未被当轮消费，当前 Run 结束后自动兜底接续下一轮；
   - `POST /v1/tasks/:id/followups/:eventId` 支持 `cancel`（取消后本轮结束不再自动拉起）与 `supersede_now`（立即中止旧 Run 并用该指令启动新 Run）。
3. **前端按轮次归位与交互回执**：
   - `buildConversationFeed` 保留历史轮次 `delivery_card` 在原位，并标记为历史紧凑态（`compactHistorical`），不再用 `PriorDeliveryCollapse` 遮挡；
   - `UserMessageBubble` 展示 `⏳ 已排队，等本轮完成后自动执行` / `↳ 已发送插话` 状态，并提供 `立刻中止并改跑` 与 `取消` 按钮；
   - `TaskDetailWorkspace` 运行中输入框支持切换 `排队接续 / 实时插话 / 中止重跑`。
4. **门禁全绿**：通过 `pnpm typecheck`、`pnpm test`、`pnpm ratchets:check` 与 `pnpm --filter @pegas/web build`。

## 3. 非目标（Non-Goals）

- 不新增 SQLite Migration（直接复用 `timeline_events.steer_consumed_by_run_id` 与 `metadata_json`）。
- 不改造外部 CLI 协议本身（通过未消费队列兜底保证外部 headless CLI 指令不丢失）。

## 4. 数据、权限与架构边界

- `RunManager.#drainQueuedFollowUps` 仅在当前 Run 正常完成（非取消、非失败、非审批挂起）且释放槽位与句柄后触发，防止槽位死锁或竞态重复拉起。
- 取消排队或人工中止当前任务时，不触发自动接续，确保用户意图优先。
