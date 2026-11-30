# Task Brief: `ENG-06` 工程棘轮门禁（Ratchets）基线系统

- **Feature ID**: `ENG-06`（新增工程门禁能力，登记于 `docs/FEATUREMAP.md` 第 6 节与 `docs/engineering-todo.md`）
- **规划实施分支**: `feat/eng-06-ratchets-governance`
- **规划隔离 Worktree**: `../pegas-workspace/worktrees/eng-06-ratchets-governance`
- **基线 Commit**: `b79e2b0`
- **变更分级**: `Standard`
- **创建日期**: `2026-11-30`

## 目标用户结果

建立轻量、零外部依赖的 **Ratchets（棘轮基线）** 静态治理引擎，使 Pegas 能够在不一次性大重构历史债的前提下立即落地新的工程约束：
- **新文件零容忍**：不在基线中的文件只要出现违规即直接拦截 `pnpm check`；
- **旧文件只降不升**：历史文件按文件维度冻结当前违规计数，允许逐步清理并通过 `--tighten` 锁定战果，禁止任何回退或新增违规。

## 验收条件

1. **纯 Node 棘轮引擎（`scripts/checks/ratchets.mjs`）**：
   - 仅使用 Node 内置模块（无需构建步骤，执行耗时 < 1 秒）；
   - 自动扫描 `scripts/checks/ratchets/*.mjs` 规则定义（每条规则导出 `{ name, message, include, exclude?, pattern? | count?(text, relPath) }`）与同目录 `<rule>.baseline.json`；
   - 支持三种确定性模式：
     - `--check`（默认）：校验当前工作区所有匹配文件；文件不在基线中视为上限 `0`，超出基线时输出文件名、当前数/基线数、具体命中行号与 `message` 修复指引，非零退出；
     - `--freeze <rule>`：仅针对指定规则扫描并生成/重置基线文件（只保留违规数 > 0 的文件，按路径排序输出稳定 JSON）；
     - `--tighten [rule]`：只降不升地收紧基线（若某文件违规数下降则更新为更低值，归零或已删除则从基线移除；若某文件超出基线则直接报错拒绝抬升）；
   - 导出 `runRatchetsCheck(rootDir)` 供 Vitest 直接调用，避免子进程启动开销。
2. **首批 Pegas 棘轮规则与初始基线（`scripts/checks/ratchets/`）**：
   - `no-explicit-any.mjs`：覆盖 `packages/contracts/src`、`server/src`、`web/src`，拦截新增 `: any` / `as any` / `<any>`（`message` 引导改用 Zod 契约或 `unknown` + 窄化）；
   - `no-ts-suppress.mjs`：覆盖 `packages/contracts/src`、`server/src`、`web/src`，拦截新增 `@ts-ignore` / `@ts-nocheck` / `@ts-expect-error`；
   - `no-silent-catch.mjs`：覆盖 `server/src`，拦截新增空吞错 `.catch(() => {})` / `catch {}`（未显式说明忽略原因）；
   - `web-file-lines.mjs`：覆盖 `web/src/**/*.{ts,tsx}`，按 `docs/ARCHITECTURE.md §8` 将 400 行前端单文件软上限纳入棘轮（历史超长页面冻结只降不升，新页面/组件强制 ≤ 400 行）；
   - 为上述有历史存量的规则通过 `--freeze` 生成真实、经核验的 `.baseline.json`（零存量规则不生成空基线文件）。
3. **主门禁与脚本接线**：
   - 在 `test/architecture-guard.test.ts` 新增测试用例调用 `runRatchetsCheck()`，确保每次 `pnpm check` 自动执行全量棘轮校验；
   - 在根目录 `package.json` 新增 `ratchets:check` 与 `ratchets:tighten` 脚本；
   - 在 `scripts/checks/README.md` 简明记录新增规则、`--freeze`、`--tighten` 与人工评审抬升基线的纪律。
4. **单元测试与自证**：
   - 新增 `test/ratchets.test.ts`（使用临时目录隔离，不污染真实基线），验证：① 新文件出现违规必失败；② 基线内文件违规数 ≤ 基线通过、> 基线失败；③ `--tighten` 降低计数并移除归零文件，且绝不自动抬高违规基线；④ 真实仓库运行 `runRatchetsCheck()` 一次全绿；
   - 在隔离 worktree 内通过完整 `pnpm check`。

## 非目标

- 不替代 `test/architecture-guard.test.ts` 中已有的零容忍硬红线（`packages/contracts/src` 与 `server/src` ≤ 500 行、零具体执行器泄漏、禁止裸 `BEGIN IMMEDIATE`）。
- 不引入 ESLint / Biome / Knip 等重型第三方静态分析工具链（保留在 `docs/engineering-todo.md` 的 `ENG-03` 中独立评估）。
- 不在本 Feature 中修改业务源码去顺手清理历史违规（仅冻结真实基线，后续按任务逐步 `--tighten`）。

## 数据、权限与架构边界

- **数据边界**：不涉及任何 SQLite 数据库、运行时 `~/.pegas/` 状态或网络 I/O。
- **权限边界**：仅读取仓库源码文件与写入 `scripts/checks/ratchets/*.baseline.json`（仅 `--freeze` / `--tighten` 显式调用时写盘；`--check` 严格只读）。
- **架构边界**：
  - 遵循 `AGENTS.md §4.4`：禁止通过随意手改抬高基线来绕过质量问题，评审时必须核查 `.baseline.json` 变更仅允许因文件重命名/拆分转移而不增加总数；
  - 遵循 `AGENTS.md §8.2`：将常见代码退化沉淀为毫秒级自动化门禁，而非继续膨胀文字规则。

## 失败恢复与回滚方式

- 本次变更为纯工程工具脚本、基线文件与测试守卫，无运行时与数据副作用；
- 若单条规则误报率过高，可独立移除该规则文件及对应 `.baseline.json` 或修正规则匹配逻辑；完整回滚直接 `git revert` 对应提交即可。
