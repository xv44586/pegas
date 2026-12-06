# AO-05 受控工作区文件工具扩展（`create_file` / `delete_file` / `search_text`）

## 用户结果

为 V3 Pi Worker 在 Local Bridge 受控工作区能力下补齐新建文件、删除文件与全文检索三项基础文件工具，使只读与可写任务无需退回不受控 Shell 即可完成常见代码读写与检索，同时保持与 `edit_file` 一致的路径、符号链接、隐私脱敏与 L1 保护边界。

## 验收条件

- [x] 新增 `server/src/bridge/workspace-fs-extras.ts`，实现 `createWorkspaceFile`、`deleteWorkspaceFile`、`searchWorkspaceText`：
  - `create_file` 使用 `O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW` 禁止覆盖已有文件与符号链接，限制 256 KiB，拒绝 NUL 字节（`workspace_file_type`）、`PrivacyMasker` 命中敏感凭据的内容以及 `manual.md`（大小写不敏感）。
  - `delete_file` 逐段校验非符号链接、规范路径与单硬链接普通文件（`nlink === 1`），拒绝受保护路径及 `manual.md`。
  - `search_text` 跳过 `.git` / `node_modules` / `dist` 等目录与二进制文件，使用 `O_NOFOLLOW` + 有界前缀读取，对匹配行预览执行 `PrivacyMasker` 脱敏，并受 500 文件 / 50 条匹配上限约束。
- [x] `server/src/bridge/workspace-tools.ts` 与 `server/src/executor/adapters/pi-workspace-extension.ts` 接入三项工具：只读 Run 仅暴露 `list_dir` / `read_file` / `search_text`，可写 Run 暴露全部 6 项；`create_file` 与 `delete_file` 在只读 Run、污点 Run（`requiresReview()`）、外部工作区（`root !== undefined`）或 `SKILL.md` 上拒绝直写。
- [x] 新增 `test/ao-05-workspace-fs-tools.test.ts`（使用 `realpathSync(mkdtempSync(...))` 兼容 macOS `/var` -> `/private/var`），覆盖正常读写删、覆盖/保护路径/符号链接拒绝、NUL 字节/敏感凭据/`manual.md` 拒绝及 `WorkspaceToolSession` 权限门禁；更新 `test/pi-rpc-probe.test.ts` 与 `test/project-artifacts.test.ts` 预期工具列表。
- [x] `pnpm typecheck`、`pnpm check` 与 `pnpm ratchets:check` 全绿。

## 非目标

- 本任务不包含 `AGENTS.md` / `CLAUDE.md` 项目指令文件的 L1 保护与上下文注入（由 `MEM-04` 独立交付）。
- 本任务不开放外部目录或污点 Run 下的 `create_file` / `delete_file` 审批直写。

## 数据、权限与架构边界

- 所有工具均经 `LocalBridge` -> `WorkspaceToolSession` 统一鉴权、记录步数预算（`reserve()`）与 `callId` 幂等缓存，不绕过现有权限模型。
- 复用 `protectedWorkspacePath` 与 `PrivacyMasker`，与 `edit_file` 保持同一安全不变量；不涉及 SQLite Migration。

## 失败恢复与回滚方式

- 幂等与失败恢复：`create_file` 在内容校验与目录逐段校验全部通过后才以 `O_CREAT | O_EXCL | O_NOFOLLOW` 原子创建并 `fsync`，失败不会覆盖已有文件；同一 `callId` 重放返回缓存结果，并在权限降级为只读时阻止写回放。
- 回滚方式：回退本任务提交即可将 Pi 工作区工具集恢复为原有的 `list_dir` / `read_file` / `edit_file`，不影响既有 SQLite 数据或审批状态。

## 验证证据（2026-12-06）

- `pnpm typecheck`（contracts / server / web / desktop）全绿。
- `pnpm ratchets:check`：4 条规则 / 791 文件检查全绿（1444ms）。
- 专项回归：`test/ao-05-workspace-fs-tools.test.ts`（3/3）、`test/pi-rpc-probe.test.ts`（7/7）、`test/project-artifacts.test.ts`（5/5）、`test/ao-09-v3-worker-approval.test.ts`（13/13）、`test/lesson-guard.test.ts`（7/7）、`test/architecture-guard.test.ts`（17/17）全绿。
- 全仓测试：`vitest run --maxWorkers=2 --testTimeout=15000` 95/95 活跃测试文件（684 passed，11 个环境门控文件 / 35 skipped）一次全绿。
