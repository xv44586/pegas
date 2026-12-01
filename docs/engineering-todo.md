# Pegas Engineering TODO（候选规则与待建工程门禁）

> 本文件用于暂存**尚未在当前仓库落地或尚未经 Pegas 自身证据验证**的候选工程规则、工具链门禁与改进想法。
> 只有在实现落地或满足 `AGENTS.md` 第 8 节晋升条件后，才正式写入 `AGENTS.md` 或固化为自动化门禁。

## 待建工程门禁

| 候选 ID | 主题 | 当前状态 | 目标与晋升条件 |
| :--- | :--- | :--- | :--- |
| `ENG-01` | `pnpm smoke` 端到端冒烟脚本 | 已落地（`Usable`） | `scripts/smoke.mjs` + `package.json` `smoke` 已落地，覆盖隔离 `PEGAS_HOME` 服务启动、SQLite 初始化、`/healthz`、鉴权（401/200）、SSE 与 `SIGTERM` 优雅退出 |
| `ENG-02` | GitHub Actions CI 工作流 | 已落地（`Usable`） | `.github/workflows/ci.yml` 已落地，自动运行 `pnpm check`、`pnpm ratchets:check` 与 `pnpm smoke` |
| `ENG-03` | 静态 Lint / 未使用代码检测（ESLint/Biome + Knip） | 未建设 | 引入并纳入 `pnpm check` 后，同步约束禁止通过宽泛例外或关闭规则绕过检查 |
| `ENG-04` | 不可变 Candidate + 独立 Supervisor 自修改切换器 | 仅有 `scripts/pegas-upgrade.mjs` | 将自修改流程升级为不可变 Candidate 构建、独立 Supervisor 健康观察与自动回滚 |
| `ENG-05` | `LESSONS.md` `Seen` 日期追踪模板 | 待补全 | 后续新增或复发 Lesson 时统一记录 `Seen: YYYY-MM-DD`，支持 3 次独立日期晋升判定 |
| `ENG-06` | 工程棘轮门禁（Ratchets）基线系统 | 已落地（`Usable`） | 已完成 `scripts/checks/ratchets.mjs` 引擎、4 条首批规则与真实基线并接入 `test/architecture-guard.test.ts`（`pnpm check` 自动执行）；后续随清理任务持续 `pnpm ratchets:tighten` 收紧存量 |
| `ENG-07` | 外部 MCP Client 传输层 + OAuth 刷新锁与静默降级（`GW-04` 远期演进） | 规划中（Phase 3 TODO） | 挂载真实外部 MCP Server（stdio / Streamable HTTP），并内置 per-server OAuth Token 刷新锁防并发竞态、连接失败静默降级不阻断主启动、仅对用户配置/白名单 Server 放行且走 L1/L2 风控 |
