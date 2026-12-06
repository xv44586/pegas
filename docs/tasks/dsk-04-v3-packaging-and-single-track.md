# DSK-04 桌面打包补齐 Pi 运行时与版本兼容放宽

## 用户结果

执行 `pnpm --filter @pegas/desktop build:resources`、`pack` 与 `dist:mac` 时自动完成内置 Pi 运行时构建；桌面端 `packaged-pi-runtime.ts`、`setup-doctor.ts` 与服务端 `cua-daemon.ts` 将精确版本相等放宽为同主版本下的最小兼容版本校验（Pi `>= 1.7.0` 1.x、CuaDriver `>= 0.67.0` 0.x），避免补丁升级后误判不兼容或 Setup Doctor 与运行期校验不一致。

## 验收条件

- [x] `desktop/package.json` 的 `build:resources` 脚本包含 `node scripts/stage-pi-runtime.mjs`，并经单测断言守护。
- [x] `desktop/src/packaged-pi-runtime.ts` 将 Pi 运行时版本校验改为 `>= 1.7.0` 的 `1.x` 兼容范围，拒绝 `1.6.9` 与 `2.0.0`。
- [x] `desktop/src/setup-doctor.ts` 与 `server/src/mcp/cua-daemon.ts` 同步将 CuaDriver 版本校验改为 `>= 0.67.0` 的 `0.x` 兼容范围，拒绝 `0.66.9` 与 `1.0.0`，并补齐对齐单测。
- [x] 全仓 `pnpm check` 与 `pnpm ratchets:check` 全绿。

## 非目标

- 不在此 PR 变更各包 `package.json` 版本号（版本号统一在最终发布 PR 升级至 `3.0.0-rc.2`）。
- 不在此任务单执行实际 DMG 签名与公证（遵循 `AGENTS.md` §2.5，不触发重型桌面二进制打包）。
- 不修改 `SetupDoctorCard.tsx` 与 `test/dsk-04-cua-first-use-ui.test.ts`（已由 PR #24 交付）。

## 数据、权限与架构边界

- 保持 `packaged-pi-runtime.ts` 的路径逃逸校验与 `setup-doctor.ts` / `cua-daemon.ts` 的 `codesign --verify --strict --deep` 签名校验不变，仅放宽同主版本下的小版本升级兼容。
- 单文件严格 `<= 500` 行。

## 失败恢复与回滚方式

回退本任务提交即可恢复精确版本校验与旧打包脚本，无数据库 Schema 变更。

## 验证证据（2026-12-06，macOS 本机）

- `pnpm typecheck`（`@pegas/contracts` / `desktop` / `server` / `web`）全绿。
- `pnpm ratchets:check`：4 条规则 / 788 文件检查全部通过（`OK`）。
- 全仓 Vitest 回归（94 非跳过测试文件 / 105 总文件）：682 passed / 35 skipped / 0 failed（含 `test/dsk-04-desktop-hardening.test.ts`、`test/dsk-04-setup-doctor.test.ts`、`test/dsk-04-cua-first-use-ui.test.ts`、`test/architecture-guard.test.ts`、`test/lesson-guard.test.ts`、`test/ops-03-upgrade-recovery.test.ts`、`test/ao-09-approval-lock.test.ts`、`test/ratchets.test.ts`）。

