# GW-07：受管 CUA 通用应用无障碍动作（`perform_action`）端到端闭环

## 1. Feature ID 与目标用户结果

- **Feature ID**：`GW-07`（高风险变更：涉及桌面外部 UI 副作用与恢复链路）
- **目标用户结果**：在 `registry.yaml` 的 `cua.allowActions: true` 显式开启且当前 Run 具备桌面操作权限（`mayPress()` 为真）时，Worker 可对已授权的非计算器 macOS 应用窗口执行「先观察（`observe_window`）→ 获取安全元素令牌 → 执行无障碍按压（`perform_action`）→ 再次观察核验」的完整闭环，同时保持全部既有的应用白名单、黑名单、敏感子角色屏蔽与单步待核对（`cua_review`）防线。

## 2. 验收条件

1. `cuaRegistrySchema` 与 `normalizeCuaConfig` 支持 `allowActions`（默认 `false`）；`parseExternalMcpRegistry` 仅在 `allowActions: true` 时在 `pegas-cua` 注册 `perform_action` 写工具。
2. `ExternalMcpRun` 仅在 `mayControlCua()` 为真时暴露并放行 `pegas-cua__perform_action`，并在执行回执中统一记录本地 UI 操作摘要。
3. `CuaService` 端到端接线：
   - 租约启动时依据 `mayPress() && (config.allowActions || (config.calculatorButtons && calculator))` 向 `CuaDaemon` capability manifest 授权 `click`。
   - `safeCuaRows` 在 `actions` 模式下仅对可按压安全角色（`AXButton`/`AXCheckBox`/`AXLink`/`AXMenuItem`/`AXPopUpButton`/`AXRadioButton`/`AXTab` 且含 `AXPress`）输出 `button` 令牌，继续剥离 `secure`/`password`/`passcode` 子角色与不可见字段；`press_calculator_button` 仍严格限定于计算器数字/运算按键。
   - 非计算器应用在 `perform_action` 被驱动确认（`state: 'acknowledged'`）后，再次对同一 `(runId, pid, windowId)` 执行 `observe_window` 返回有效快照时清除 `cuaActionKey(taskId)`，避免任务永久卡死在 `cua_review`。
4. `test/gw-07-cua-general-actions.test.ts` 与 `test/gw-07-v3-cua-driver.test.ts` 端到端验证通过，`pnpm check` 与 `pnpm ratchets:check` 全绿。

## 3. 非目标

- 不开放任意坐标点击、键盘输入或未在 `cua.apps` 白名单登记的应用。
- 不放宽系统敏感应用黑名单（密码管理器、系统设置、TCC/授权窗口、`com.pegas`、`com.trycua.driver`）。
- 不跳过 `mayPress()`（L0 权限边界）或单步动作后的二次观察校验。

## 4. 数据、权限与架构边界

- 沿用 SQLite `ops` 表 `cua.desktop.lease` 独占租约与 `cua.action.pending.<taskId>` 待核对记录，无新增表或 Migration。
- `press_calculator_button` 与 `perform_action` 均绑定最新一次 `observe_window` 返回的 `element_token`、`pid`、`windowId` 与 `ui_tree_revision`，并在派发前复核 `mayPress()` 与运行态授权。

## 5. 失败恢复与回滚方式

- **前置拒绝（`stale_element_token` / `stale_revision`）**：驱动证明动作未执行，立即清除 `cuaActionKey(taskId)` 并返回 `cua_stale`，允许重新观察后重试。
- **未确认/未知结果（`unknown`）**：`cuaActionKey(taskId)` 保留无 `state: 'acknowledged'` 的待核对记录并回收当前租约；后续 `observe_window` 不会自动清除该记录，任务保持 `cua_review` 交由人工核验。
- **回滚方式**：在 `registry.yaml` 中移除或将 `cua.allowActions` 设为 `false` 即可即时关闭通用动作，退回只读观察或仅计算器按键模式；代码层回退本 PR 即可无副作用恢复。

## 6. 验证证据

- `test/gw-07-cua-general-actions.test.ts`：覆盖策略白名单/黑名单/L0 边界、非计算器应用（`com.apple.Notes`）`observe -> perform_action -> cua_review 拦截 -> re-observe 清除 -> 第二次 perform_action` 闭环、计算器与通用动作隔离、`stale` 恢复与 `unknown` 未确认锁死。
- `test/gw-07-v3-cua-driver.test.ts`：既有计算器与 CuaDriver 租约/急停/权限恢复回归。
- 完整门禁（`pnpm check` + `pnpm ratchets:check`）：
  - `pnpm typecheck`（`contracts` / `desktop` / `server` / `web`）：4/4 通过。
  - `vitest run`：95 个测试文件通过、11 个环境条件跳过、0 失败（共 687 条通过、35 条跳过、0 失败；含 `test/gw-07-cua-general-actions.test.ts` 6/6 与 `test/gw-07-v3-cua-driver.test.ts` 14/14）。
  - `pnpm ratchets:check`：通过（4 rules, 788 file checks）。
