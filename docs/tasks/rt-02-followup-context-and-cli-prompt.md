# Task: RT-02 — 修复指代性追问断链、Router JSON 模式 400 重试与外部 CLI 丢失上游交付上下文

- **Feature ID**: `RT-02`
- **Branch / Worktree**: `fix/rt-02-followup-context-and-cli-prompt` (`../worktrees/rt-02-followup-context-and-cli-prompt`)

## 1. 目标用户结果
1. 当 Router 所用模型/网关不兼容 `response_format: { type: 'json_object' }` 或 `temperature: 0` 返回 HTTP 400/422 时，自动降级为纯 Prompt JSON 重试一次，不再直接报错落入 `解析异常 + heuristic`。
2. 用户在前序任务交付（尤其是 `DONE_WITH_CONCERNS` 提及遗留缺口）后直接说「那你帮我把这个需求加一下」等指代性追问时，无论 Router 命中 LLM 还是走启发式兜底，都会自动关联 `upstreamTaskIds`、继承项目归属，并在 `clarifiedGoal` 中保留近期对话/交付上下文。
3. 外部 CLI 执行器（`dsh` / `pi`）下发 Prompt 时通过 `buildCliTaskPrompt` 完整拼接 `upstreamDeliveries` 与附件，不再只传裸 `taskBrief` 导致执行器「看不到上面讨论的需求」。

## 2. 验收条件
- [x] `UniversalLlmClient.completeJson` 遇 HTTP 400/422 自动无 `response_format` / `temperature` 重试一次。
- [x] `routes-messages.ts` + `routes-messages-helpers.ts` 识别指代性追问并挂载 `upstreamTaskIds` 与对话上下文；保留 Router 返回的 `upstreamTaskIds`。
- [x] `router-service.ts` 与 `routes-messages.ts` 放宽交付摘要截断上限（`180/220 -> 500/600`），避免截断 `DONE_WITH_CONCERNS` 缺口段落。
- [x] `dsh-adapter.ts` 与 `pi-adapter.ts` 使用 `buildCliTaskPrompt(req.context)` 透传 `upstreamDeliveries`。
- [ ] `pnpm check` 与 `pnpm build` 全绿通过。

## 3. 回滚方式
- 单 commit 独立合入 `main`，无数据库迁移，`git revert <commit>` 即可无损回滚。
