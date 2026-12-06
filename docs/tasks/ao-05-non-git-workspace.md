# AO-05：非 Git 目录与临时目录工作区文件工具及写前快照审批

- **Feature ID**：`AO-05`
- **风险分级**：High-Risk（涉及本地文件系统权限边界、Park-and-Resume 审批链路与非 Git 目录写前快照）
- **目标用户结果**：
  1. 当任务绑定了**非 Git 本地项目目录**或**单次任务临时授权目录**（`workspaceMode.kind === 'directory'`）时，Worker 自动获得受控工作区文件工具（`list_dir / read_file / search_text / edit_file / create_file / delete_file`），不再退化为“Workspace file operations are unavailable”。
  2. 非 Git 目录中，**读取与搜索直接放行**，**修改 / 新建 / 删除强制走 Park-and-Resume 人工审批卡**，且在修改或删除落盘前自动备份原文件快照到 `~/.pegas/snapshots/<taskId>/<runId>/`，审计日志保留快照路径，确保零毁原件风险。
  3. 用户可在主对话输入框直接为单次任务指定一个临时本地目录（无需先登记为长期项目），并在右侧 `Context 与详情` 清楚看到当前绑定的临时目录。

## 验收条件

1. **非 Git 项目主目录 & 临时目录（`workspaceMode: { kind: 'directory', targetPath }`）**：
   - `prepareRunWorkspace` 在目录有效且不触碰 L0 受保护路径时签发 `authorizeToolWorkspace`，同时标记 `requiresWriteApproval: true`。
   - 只读工具（`list_dir / read_file / search_text`）直接可用；L0 受保护路径、符号链接、目录穿越继续拦截。
   - `edit_file`、`create_file`、`delete_file` 均触发 Park-and-Resume 审批卡（`workspace-edit:*`），不直接写入原目录。
   - 审批通过续跑时，通过一次性票据执行精确操作：`edit_file` 与 `delete_file` 在写入/删除前自动生成原文件快照（快照失败则中止写入，不破坏原文件），并在审计事件 `workspace_edit_applied` 中记录 `snapshotPath`。
2. **向后兼容与安全不降级**：
   - Git worktree 任务（`branchName !== null`）保持原有隔离执行、常规可写与项目检查行为不变。
   - 纯独立无目录任务（`projectId === null && workspaceMode.kind === 'none'`）保持不签发 `authorizeToolWorkspace`（不赋予宿主机文件访问权）。
   - `read_only` 策略下仍禁止所有写入/新建/删除。
3. **端到端临时目录授权接线**：
   - `POST /v1/messages` 支持可选 `workspaceDir`，经 L0 与目录存在性校验后持久化到新建 Task 的 `workspaceMode`（含澄清确认后建单路径）。
   - Web 主对话输入栏支持设置/清除单次临时目录，`RightDrawerContextTab` 清晰展示已绑定的临时目录。
4. **门禁验证**：
   - 新增真实 SQLite + 文件系统 + HTTP 集成回归测试，覆盖非 Git 目录读写、审批卡挂起、批准续跑、写前快照落盘与 L0 拦截。
   - 完整 `pnpm check` 全绿（含类型检查、单元测试、`architecture-guard`、`lesson-guard`、`ratchets`）。

## 非目标

- 不在本次引入 Office（`.docx/.xlsx/.pptx`）二进制解析或 `OfficeCLI` MCP 集成（留作下一步独立 Feature）。
- 不开放自由 `bash` / shell 命令执行。
- 不自动回改历史已创建的无目录旧任务。

## 数据、权限与架构边界

- 不新增 SQLite Migration：复用既有 `tasks.workspace_mode_json`（`{ kind: 'directory', targetPath }`）和 `kv` 审批票据表。
- 快照目录位于受管的 `~/.pegas/snapshots/<taskId>/<runId>/`（`0o700` 目录、`0o600` 文件），处于 L0 受保护数据根内，Worker 不可直接访问或篡改。
- `WorkspaceWriteOperation` 审批预览保持脱敏、双向控制字符校验与 `operationDigest` 锁定，与现有 `verifyApprovalLock` 完全一致。

## 失败恢复与回滚方式

- **失败恢复**：写前快照写入并 `fsync` 成功后才执行原文件修改或删除；若快照阶段失败抛出 `HttpError`，票据标记为 `not_executed`，原文件保持未改动；若写入阶段中断，沿用既有 `claimed -> unknown` 人工核对状态机，绝不自动重试写入。
- **回滚方式**：
  - 数据层无 Schema 变更，纯代码回滚（`git revert`）即可恢复到仅 Git worktree 授权行为；
  - 运行中被修改或删除的非 Git 文件可直接从审计记录中的 `~/.pegas/snapshots/<taskId>/<runId>/...` 拷回还原。
