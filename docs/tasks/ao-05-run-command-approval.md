# AO-05：受控 `run_command` 工具与分级弹窗审批（Park-and-Resume）

- **Feature ID**：`AO-05`
- **风险分级**：High-Risk（涉及本机工作区子进程命令执行、分级权限矩阵与 Park-and-Resume 审批续跑）
- **目标用户结果**：
  1. 在已授权工作区（Git worktree 或非 Git 授权目录）中，Pi Worker 获得受控 `run_command` 工具，不再出现“没有 Git / 测试命令工具且不弹窗申请权限”的死锁。
  2. 按命令风险与当前权限档位分级处理：
     - **`read_only` 档**：仅放行纯只读白名单命令（如 `git status / diff / log / show / branch / rev-parse`、`ls`、`pwd` 等），拒绝写命令；
     - **`ask` 档（默认）**：只读命令自动放行；工作区构建/测试（`pnpm check/test/typecheck/build`、本地 `git add/commit`）及外部副作用命令（`git push`、`gh pr` 等）均触发 Park-and-Resume 人工审批卡；
     - **`workspace_auto` 档**：在 Git worktree 且无外部污点（`!tainted`）时自动放行只读与本地构建/测试/提交；外部副作用（`git push`、`gh pr` 等）、非 Git 目录写命令、或受污点任务仍强制触发审批卡。
  3. 用户在审批卡点「批准执行」后，Pegas 通过一次性票据在原授权目录内执行该确切命令，将脱敏后的退出码与输出写入审计日志并作为回执注入续跑 Worker，让任务闭环推进。

## 验收条件

1. **命令分类与 L0 硬禁（`command-policy.ts`）**：
   - 拦截空命令、控制字符、超长命令、L0 敏感路径（`~/.pegas`、`/etc/`、`/System/`、`~/.ssh`、`~/.aws`、`~/.gnupg`、`.env` 等）及包含敏感凭据的命令。
   - 准确区分 `read_only`（无重定向/管道写/连接符/命令替换的只读命令）、`workspace_local`（工作区测试/构建/本地 git 操作）与 `approval_required`（`git push`、`gh`、复合命令或未知命令）。
2. **受控命令执行器（`command-runner.ts`）**：
   - 异步 `spawn`（不阻塞事件循环），固定 `cwd` 为授权工作目录，剥离 Pegas 内部凭据环境变量（`PEGAS_API_TOKEN`、`PEGAS_RUN_CAP_FILE` 等）。
   - 支持超时控制（默认 60s，上限 180s）与进程组清理，stdout/stderr 截断（32 KiB）并经 `PrivacyMasker` 脱敏。
3. **Park-and-Resume 审批与一次性票据（`command-approval.ts`）**：
   - `parkRunCommand` 写入 `run-command:<uuid>` 审批卡，展示完整命令、工作目录、风险等级与影响说明，绑定 `verifyApprovalLock`。
   - `routes-approvals.ts` 批准时调用 `bindRunCommandTicket`；续跑启动时 `applyRunCommandTicket` 校验票据与目录身份后执行该确切命令，写入 `run_command_applied` 审计日志并将结果回传给 Worker。
   - 崩溃恢复纳入 `recoverWorkspaceEditRuns`：`claimed / unknown` 暂停人工核对不自动重跑，`ready / applied` 安全重入队。
4. **Pi Worker 接线与门禁**：
   - `pi-workspace-extension.ts` 在 `workspaceToolReceipt` 可用时注册 `run_command`，走异步路由 `/bridge/command`。
   - 新增自动化回归与集成测试 `test/ao-05-run-command-approval.test.ts`，完整 `pnpm check` 全绿。

## 非目标

- 不在无授权工作区的纯独立聊天任务中开放 `run_command`。
- 不在本次引入“记住同类命令永久放行”的持久化规则表（保持单次审批与 `workspace_auto` 档位清晰可控）。

## 失败恢复与回滚方式

- **失败恢复**：命令执行前票据置 `claimed`，异常/进程中断置 `unknown` 并暂停自动执行，由人工核对结果，避免重复执行有副作用的命令（如 `git push`）。
- **回滚方式**：无 SQLite Schema 变更，纯代码 `git revert` 即可完整回滚到无 `run_command` 状态。
