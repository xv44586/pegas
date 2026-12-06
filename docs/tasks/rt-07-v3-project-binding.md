# RT-07：修复 V3 Router 命中唯一项目时丢失 `projectId` 的问题

- **Feature ID**: `RT-07`
- **基线 commit**: `cdd69e7`
- **目标用户结果**: 当用户消息明确提及唯一已注册项目（自然语言命中 `projectHint` 或显式 `@project`）并触发 `create_task`（或澄清后点「新建事项」）时，新建任务自动绑定对应 `projectId`，从而正确获得受控工作区文件工具。

## 验收条件
1. `selectV3MessageRoute` 在 `decision.action === 'create_task'` 且 `decision.projectId === null` 时，若 Stage 0 唯一命中 `explicitProject` 或 `projectHint`，自动补齐 `projectId`；若 `decision.projectId` 与 `explicitProject` 存在冲突（两者非空且不等），仍触发澄清。
2. `handleRoutingAnswer` 在用户确认「新建事项」且未显式覆盖 `projectId` 时，依次回退 `origin.metadata.explicitProjectId` 与 Stage 0 唯一命中的 `matchedProjectId`。
3. 新增回归测试覆盖上述两种场景，`pnpm check` 全绿。

## 非目标
- 不放宽多项目歧义（`project_target_ambiguous`）或无项目任务的工作区边界。
