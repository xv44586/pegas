# AO-05 受控命令 Shell PATH 保留与受控 Worktree 离线依赖就绪

- **Feature ID**: `AO-05`
- **基线 Commit**: `64b836a`
- **目标用户结果**：Worker 在受控 worktree 中执行 `run_command`（如 `node -v`、`pnpm check`）时，保持用户终端所选的 Node/工具链优先级（不被 macOS `/bin/sh -lc` 的 `path_helper` 降级回 Homebrew 旧版 Node），且新建的受控 pnpm worktree 自动完成离线只读脚本（`--ignore-scripts`）依赖硬链，进场即可直接跑完整门禁。

## 验收条件
1. `runControlledCommand` 在 POSIX 下使用 `/bin/sh -c` 并通过共享 `resolveToolPath` 保持调用方/用户登录 shell 的 `PATH` 优先级，macOS 下不再因 `/etc/profile` + `path_helper` 将 `/opt/homebrew/bin` 提到 `~/.nvm/.../bin` 之前；在裸系统 `PATH`（如 LaunchAgent/Finder 启动）下自动懒解析用户登录 shell `PATH` 并缓存。
2. `WorktreeManager.create` 在 `controlledCheckout: true` 且检出目录同时存在 `package.json`、`pnpm-lock.yaml`、不存在 `node_modules` 时，以固定参数执行 `pnpm install --frozen-lockfile --offline --ignore-scripts`（15 秒超时、使用 `resolveToolPath`、失败静默降级不阻断 worktree 创建）。
3. 补齐自动化回归测试覆盖：`PATH` 优先级保留、裸 `PATH` 登录 shell 解析缓存、`/bin/sh -c` 不被重排、受控 worktree 离线 pnpm 依赖自动就绪与失败降级。
4. 独立 worktree 内完整 `pnpm check` 通过。

## 非目标
- 不在 Worker 执行中联网下载或现场安装 Node / Electron 二进制。
- 不在 `controlledCheckout: true` 路径恢复任意用户自定义 `bootstrapCmd` 执行。
- 不修改数据库 Schema、审批票据模型或桌面打包流程。

## 数据、权限与架构边界
- 复用 `server/src/bridge/command-runner.ts` 与 `server/src/executor/worktree-manager.ts`，新增轻量工具 `server/src/bridge/shell-path.ts`。
- 离线依赖准备强制 `--frozen-lockfile --offline --ignore-scripts`，禁止执行任何生命周期脚本、禁止网络访问、禁止修改锁文件。
- 仍严格过滤 `STRIPPED_ENV_KEYS` 与 `PEGAS_INTERNAL_*` 敏感环境变量。

## 失败恢复与回滚
- 离线依赖就绪为 best-effort：无 `pnpm`、本地 store 缺包或超时均不阻断 worktree 创建，也不触发空 worktree 回滚误删。
- 无数据库迁移；回滚直接 `git revert` 对应提交即可。
