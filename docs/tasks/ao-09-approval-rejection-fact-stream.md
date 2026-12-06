# AO-09 / UI-12：修复审批拒绝后的事实流（保留前一轮输出与拒绝附带理由）

- **Feature ID**：`AO-09`（联动 `UI-12`）
- **分支 / Worktree**：`fix/ao-09-approval-rejection-fact-stream` / `../worktrees/ao-09-approval-rejection-fact-stream`
- **基线 Commit**：`6738424`

## 1. 目标用户结果

当 Worker 在执行中输出阶段正文并触发权限审批，而用户选择「附理由拒绝」（或「中止事项」）后：
1. **前一轮的输出不丢失**：审批挂起前模型已输出的助手正文（`message_end` 且 `stopReason !== 'stop'`）被持久化为 `run_audit_entries`（`progress_note`），不会因审批挂起、续跑或拒绝而被 `liveDelta` 切换冲掉。
2. **拒绝附带的消息不丢失**：用户「附理由拒绝」提交的理由在事务中同步写入 `timeline_events`（`user_message`）并广播 `timeline_updated`，同时 `ResolvedApproval` / `GET /v1/tasks/:id` 补齐 `resolutionNote` 字段（兼容历史数据）。
3. **事实流按时间顺序清晰呈现**：在单事聚焦线程（`FocusTurnCard`）中，包含审批拒绝的轮次按拒绝边界分段呈现：先展示拒绝前运行的过程与助手输出、已拒绝审批记录及用户拒绝理由气泡，再展示续跑后的新回复；不破坏 `resume_child` 共享 `turnId` 的后端不变量。

## 2. 验收条件（可验证）

1. **后端中间输出持久化**：Pi RPC 在 `message_end`（`stopReason !== 'stop'`，如 `toolUse`）产生非空文本时，经 `ExecutorEvent`（`progress_note`）写入 `run_audit_entries`（`entryType: 'progress_note'`）并广播 `run_progress_note`，且不重复广播 `run_delta`；`stopReason === 'stop'` 的终态交付不重复写 `progress_note`。
2. **后端拒绝理由持久化与查询**：
   - `POST /v1/approvals/:id/resolve` 收到 `decision: 'rejected'` 且非空 `note` 时，在同一 SQLite 事务中写入 `user_message` 类型 `TimelineEvent`（带 `approvalRejectionId` / `approvalRejectionForRunId` / `approvalRejectionRunId` 元数据），提交后广播 `timeline_updated`。
   - `OpsRepository.listResolvedApprovalsForTask` 返回 `resolutionNote` 字段，`ResolvedApproval` 契约同步更新。
3. **前端事实流渲染**：
   - `turn-aggregator.ts` 保持 `resume_child` 与父 Run 归属同一 `ThreadTurn`（不破坏 P1-4 矩阵与 `turnId` 作用域），将审批拒绝 `user_message` 识别为 follow-up（不误抢占轮次首条指令）并标注 `approval_rejected`。
   - `FocusTurnCard.tsx` 在存在已拒绝审批时按时间顺序分段渲染：拒绝前段的助手输出（`progress_note`）直接可见、不藏在折叠过程里；紧接展示审批决定与用户拒绝理由气泡（兼容仅存在 `approvalHistory.resolutionNote` 的历史记录）；再展示续跑段的过程与最终交付正文。
   - `ResolvedApprovalItem` 在独立展示（如通知卡或无续跑段落）时也会呈现 `resolutionNote`。
4. **门禁验证**：新增后端与前端回归测试并在当前 worktree 通过 `pnpm check`、`pnpm ratchets:check` 与 `pnpm --filter @pegas/web build`。

## 3. 非目标（明确不做什么）

- 不修改 SQLite schema（复用现有 `approvals.resolution_note`、`run_audit_entries` 与 `timeline_events` 表结构，无 Migration）。
- 不改变 `resume_child` 继承 `parentRun.turnId` 的谱系与 `skipAdditionalProjectChecks` / `skipExternalWrite` 作用域机制。
- 不改变纯「批准」续跑的单段紧凑展示样式。

## 4. 数据、权限与架构边界

- 所有新写入遵循既有事务边界：`routes-approvals.ts` 中 `resolveApproval`、`queueParkedResume` 与 `insertTimelineEvent` 在同一 SQLite 事务内原子提交。
- 隐私脱敏：`pi-rpc-adapter.ts` 的 `summary` 已过 `PrivacyMasker`，`TaskRepository.insertTimelineEvent` 自动对 `content` 脱敏。
- 契约单一真相：仅在 `packages/contracts/src/domain.ts` 扩展 `ResolvedApproval`，前后端共享类型。
