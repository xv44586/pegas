# MEM-04 项目 AGENTS.md / CLAUDE.md 分层级联自动加载与 L1 写保护

## 用户结果

在绑定了本地项目的工作区执行任务时，Pegas 自动按“主工作区根目录 → 当前子目录”顺序级联读取 `AGENTS.override.md` / `AGENTS.md` / `CLAUDE.md`（每目录最多 1 份，总计上限 32 KiB）并注入项目上下文；同时将这三类持久行为指令文件纳入 L1 写保护，防止 Agent 静默篡改项目规范。

## 验收条件

- [x] `server/src/domain/project-instructions.ts` 实现 `loadProjectInstructions()` 与 `isInstructionFile()`：同目录优先级 `AGENTS.override.md > AGENTS.md > CLAUDE.md`，基于目录精确文件名匹配兼容 macOS 大小写不敏感文件系统，使用 `O_NOFOLLOW` + `readFilePrefix` 有界读取并拒绝软链接/硬链接/目录逃逸与二进制文件，截断时按 UTF-8 码点边界安全裁剪（不产生 U+FFFD）。
- [x] `server/src/domain/context-assembler.ts` 接入 `currentDir`（优先显式 `params.currentDir`，否则在 `task.workspaceMode.kind === 'directory'` 时传入 `targetPath`）调用 `loadProjectInstructions(primaryWs.path, targetDir)`，经 `PrivacyMasker` 脱敏后注入 `taskAndHistory`（位于用户 `manual.md` 与系统安全边界之下）。
- [x] `server/src/bridge/workspace-tools.ts` 对 `AGENTS.md`、`AGENTS.override.md`、`CLAUDE.md` 实施与 `SKILL.md` 同级的 L1 写保护：`edit_file` 触发审批挂起，`create_file`/`delete_file` 拒绝静默执行并返回明确的 L1 保护提示信息。
- [x] 新增 `test/project-instructions.test.ts`（覆盖目录级联、大小写精确匹配、软链接拒绝、多字节 UTF-8 无 U+FFFD 截断、`ContextAssembler` 子目录级联与脱敏、L1 写保护提示语），并跑绿 `pnpm typecheck`、`pnpm check` 与 `pnpm ratchets:check`。

## 非目标

- 不允许仓库内 `AGENTS.md` 覆盖 Pegas L0/L1/L2 确定性安全门控。
- 不跨主工作区之外的独立目录加载未授权指令文件（超出主工作区根目录的 `currentDir` 仅加载主工作区根目录）。

## 数据、权限与架构边界

- 指令文件正文仅在 `ContextAssembler.assembleAndFreeze()` 中以只读方式有界加载（默认 32 KiB），写入上下文与 `context-snapshot.json` 前均经 `PrivacyMasker` 脱敏。
- `WorkspaceToolSession` 将 `isInstructionFile()` 与 `SKILL.md` 一并纳入 L1 写保护；不涉及 SQLite Schema 变更或新增外部网络访问。

## 失败恢复与回滚方式

- 读取单文件时若遇不可读、软链接、硬链接或权限异常，安全跳过该文件不影响任务启动；回退本任务提交即可恢复旧路径提示行为，无数据库 Schema 变更。

## 验证证据（2026-12-06）

- `pnpm typecheck`（contracts / server / web / desktop）全绿。
- `pnpm ratchets:check`：4 条规则 / 794 文件检查全绿（452ms）。
- 专项回归：`test/project-instructions.test.ts`（3/3）、`test/context-assembler.test.ts`（1/1）、`test/ao-05-workspace-fs-tools.test.ts`（3/3）、`test/architecture-guard.test.ts`（17/17）、`test/lesson-guard.test.ts`（7/7）全绿。
- 全仓测试：96/96 活跃测试文件（698 passed，11 个环境门控文件 / 35 skipped）全绿（含并发负载下超时后单独复跑全绿的 `git-diff-artifacts` 13/13 与 `ops-03-upgrade-recovery` 10 passed / 4 skipped）。
