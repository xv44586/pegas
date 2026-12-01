# UI-08: 自动采集 Run Git Diff 产物与前端真实变更渲染

- **Feature ID**: `UI-08`
- **分支**: `fix/ui-08-run-diff-artifacts`
- **基线 Commit**: `4b3f027`

## 1. 目标用户结果

当 Pegas Worker（包括 `dsh`、`claude-code`、`codex`、`builtin` 等任意执行器）完成代码修改任务时：
1. 无论改动发生在当前工作目录（未提交改动或新 commit），还是 Agent 按仓库规范在外部目录新建的独立 Git worktree（如 `../worktrees/<slug>`）上，Run 完成后都能自动采集真实 Git 变更并落盘为 `diff` 产物写入 `artifacts` 表。
2. 打开单事档案（`TaskArchiveModal`）的「产物与变更」标签页时，不再显示 `(0)` 或占位路径，而是直接展示变更文件清单（`+add / -del`）、分支/worktree 信息与可展开的真实代码 Diff 视图。

## 2. 验收条件

- **自动采集覆盖 3 种场景**：
  1. 当前 Git 仓库内的未提交修改（staged / unstaged / untracked）。
  2. 当前 Git 仓库内在 Run 期间新增的 commit（对比 Run 启动前基线 `HEAD`）。
  3. Agent 在 Run 期间于外部路径新建（或更新）的 Git worktree 及其分支 commit / 未提交修改（对比 Run 启动前 `git worktree list` 快照）。
- **幂等与安全边界**：
  - 非 Git 目录、无变更或 `git` 命令失败时静默降级（记录 warn/跳过），绝不阻断任务交付。
  - Diff 文件严格落盘在 `config.artifactsDir/<taskId>/<runId>/` 下，单产物大小设上限（超出截断并注明），不写入敏感凭据或超长二进制内容。
  - `GET /v1/tasks/:id` 返回的 `artifacts` 附带安全解析后的 Diff 摘要（`branch`、`worktreePath`、`files: [{ path, add, del }]`、`diffLines`），仅读取位于 `config.artifactsDir` 且通过 `realpath` 包含校验的产物文件。
- **前端真实渲染**：
  - `TaskArchiveModal` 的「产物与变更」正确渲染真实文件增删统计与 Diff 行（含 `+` / `-` 高亮），不再硬编码 `+ 产物路径: ...`。
- **完整门禁通过**：
  - 新增自动化测试覆盖：Git 基线与外部 worktree/commit/dirty 采集、`RunManager` 完成时自动落盘 `artifacts`、`/v1/tasks/:id` 返回真实 diff 摘要、非 Git 目录安全跳过。
  - `pnpm check` 全绿（含类型检查、单元测试、`architecture-guard`、`lesson-guard`、`ratchets:check`）。

## 3. 非目标

- 本次不修改 `POST /v1/tasks/:id/merge` 的实际 Git 合并逻辑（`merge` 仍保持状态标记，避免扩大高风险变更范围）。
- 本次不改造外部执行器二进制本身的输出协议，也不新增数据库 Migration。
- 本次不实现截图/录屏等非 Git Diff 类型的二进制媒体预览流接口。

## 4. 数据、权限与架构边界

- 复用现有 SQLite `artifacts` 表（`kind = 'diff'`、`mime_type = 'text/x-diff'`），不改 schema。
- 产物文件统一落盘到 `~/.pegas/artifacts/<taskId>/<runId>/`，读取时强制校验路径位于 `config.artifactsDir` 内（`realpath` 包含检查）防路径穿越。
- 遵循 `web-file-lines <= 400` 棘轮约束，避免 `TaskArchiveModal.tsx` 超行。
