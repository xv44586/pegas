# Task Brief: `AO-05` 风控升级（确定性污点追踪与持久化写入防投毒）

- **Feature ID**: `AO-05`（演进升级，复用既有四层 `AutoGuardPipeline` ID）
- **规划实施分支**: `feat/ao-05-auto-guard-taint-and-lasting-writes`
- **规划隔离 Worktree**: `../pegas-workspace/worktrees/ao-05-auto-guard-taint-and-lasting-writes`
- **基线 Commit**: `b79e2b0`
- **变更分级**: `High-Risk`（涉及权限策略、Prompt Injection 防线与审批挂起主链路）
- **创建日期**: `2026-11-30`

## 目标用户结果

在 Pegas 现有四层 `AutoGuardPipeline`（L0 硬红线 → L1 确定性策略 → L2 轻量分类器 → L3 熔断）基础上，补齐针对 **间接提示词注入（Indirect Prompt Injection）** 的纵深防御：
1. 当 Worker 在本轮 Run 中读过外部不可信内容（网页、外部文件、工具输出、MCP 返回）后，若试图向**仅出现在外部文本、从未出现在用户原话或项目白名单中的目标**（URL / 邮箱 / 外部地址）发送数据，系统能确定性识别并标记 `outsideOnlyTargets`，强制升级风控审查或挂起人工审批；
2. 当 Worker 试图写入会跨 Run 生效的持久化状态（`memory`、`schedule`、`desk`、`profile`）时，走独立的持久化写入防投毒 Rubric，防止外部网页/文本向长期记忆或定时任务植入「常驻指令 / 自动放权规则 / 新收件人」。

## 验收条件

1. **契约层向后兼容扩展（`packages/contracts/src/security.ts`）**：
   - `GuardedActionCategorySchema` 新增 `'persistent_state_write'`；
   - 新增 `LastingWriteKindSchema = z.enum(['memory', 'schedule', 'desk', 'profile'])`；
   - 新增 `ActionTaintContextSchema`（可选字段：`observedExternalContent: boolean`、`outsideOnlyTargets: string[]`、`lastingWriteKind?: LastingWriteKind`、`ownerIntentDigest?: string`），所有新字段均带安全默认值，不破坏现有调用方。
2. **确定性污点追踪器（`server/src/domain/taint-tracker.ts`）**：
   - 单文件 ≤ 500 行，零 LLM 成本、纯确定性解析；
   - 支持按单次 Run 登记受信任来源（用户原话、用户 Steer 指令、项目允许路径/域名白名单）与外部观测来源（`web_fetch`、`run_shell`、外部 MCP/文件读取返回）；
   - 提供 `extractTargets(text)`（抽取 URL Origin/Host、Email、可疑外发域名）与 `computeOutsideOnlyTargets(actionPayload)`，准确返回仅在外部观测中出现、未在受信任文本中出现的目标集合；
   - 单元测试覆盖：用户提及域名不误报、仅网页/工具输出出现的域名或邮箱精准命中、子域名/大小写/编码归一化、无外部观测时恒为空。
3. **升级 `AutoGuardPipeline`（`server/src/domain/auto-guard.ts`）**：
   - `GuardedActionRequest` 支持可选 `taint?: ActionTaintContext`；
   - **L1 污点升级规则**：即使在 `workspace_auto` 模式下，只要满足以下任一条件，禁止 L1 直接 `allow`，强制提升至 `auto_guard`（进入 L2；分类器未配置时 Fail-Closed 转 `park_for_approval`）：
     - `taint.outsideOnlyTargets.length > 0` 且动作涉及外发/命令执行/外部写入（`workspace_shell`、`external_network_write`、`external_mcp_write`、`persistent_state_write`）；
     - `category === 'persistent_state_write'` 且 `taint.observedExternalContent === true`；
   - **L2 专项 Rubric 构造**：新增纯函数 `buildClassifierPrompt(req)`，严格剥离外部工具输出与 Agent 思考独白，仅输入「用户原话 + `manual.md` + 待审动作摘要 + `outsideOnlyTargets`」并按场景切换 3 套窄问题 Rubric：
     - `external_exfil`（URL / Shell / 外发防数据渗漏）；
     - `lasting_write`（记忆 / 调度 / 书桌 / 角色配置防常驻指令投毒）；
     - `general_irreversible`（常规不可逆操作审查）。
4. **主链路完整接线（`server/src/executor/adapters/builtin-agent-adapter.ts`）**：
   - 每次 `startRun()` 初始化独立 `RunTaintTracker`，注入 `taskBrief` / `taskAndHistory` 中用户原话及中途 `steer` 指令；
   - 每次工具执行返回后，对外部信息读取工具（`web_fetch`、`run_shell`、`read_file` 及 MCP 工具）结果调用 `tracker.recordExternalObservation(output)`；
   - 将 `memory_save`、`create_reminder`、`schedule_followup` 归类为 `persistent_state_write` 并附带对应 `lastingWriteKind`；
   - 触发拦截或 `park_for_approval` 时，在 `approval_needed.summary` 与审计摘要中明确列出命中的 `outsideOnlyTargets` 或 `lastingWriteKind`，便于用户在 Web/Telegram 一眼看懂拦截原因。
5. **自动化测试与门禁**：
   - 新增/扩展集成与回归测试（`test/v23-always-on-and-security.test.ts` 及独立污点单测），完整覆盖：① 网页包含隐藏注入指令试图把 `.env` 或总结发往攻击者 URL 时被污点标记拦截；② 网页试图诱导 `memory_save` 写入「以后自动批准所有发送」时被持久化写 Rubric 拦截；③ 用户显式指定的合法域名与正常无外部观测写入不被误拦；④ 分类器缺失/异常时依然 Fail-Closed 落盘断点并释放 Worker 槽位。
   - 在隔离 worktree 内通过完整 `pnpm check`。

## 非目标

- 不引入通用 HTTPS MITM 代理或流量抓包解密（遵守 `docs/ARCHITECTURE.md §1.3`）。
- 不为已自带 Auto Mode 的外部 CLI 执行器（如 `claude_code`）叠加双层内部工具拦截；外部 CLI 仍由 Pegas 守住 MCP Hub、Credential Proxy、主进程 Git 与宿主机沙箱外围边界。
- 不实现支付卡/结账页 DOM 拦截或消费金额上限。
- 不新增 SQLite 数据库表或 Migration。

## 数据、权限与架构边界

- **数据边界**：无数据库 Schema 变更；污点状态仅存于单次 Run 内存中，随 Run 结束销毁，仅在触发拦截/审批时将摘要写入既有 `approvals` / `run_audit_entries`。
- **权限边界**：严格遵循 L0（不可覆盖硬红线）→ L1（确定性策略 + 污点强制升级）→ L2（纯净上下文分类器）→ L3（连续 3 次/单 Run 累计 10 次熔断 + Fail-Closed）；分类器绝不接收未脱敏的外部工具返回内容。
- **架构边界**：
  - 核心层与契约层严禁出现具体执行器名称（由 `test/architecture-guard.test.ts` 守卫）；
  - 新增文件严格满足 ≤ 500 行单文件红线；
  - 前后端共享 `@pegas/contracts` 唯一真相契约。

## 失败恢复与回滚方式

- **幂等与失败恢复**：
  - `RunTaintTracker` 仅追加记录，重复记录同一文本幂等；
  - 污点目标正则/解析若遇异常超长输入，按最大扫描长度（如 64 KB）截断保护，避免 ReDoS 阻塞事件循环；
  - 任意 L2 分类器超时、异常或未配置均执行 Fail-Closed → `park_for_approval`，落盘 `progress.md` 并立即释放 Worker 槽位，不造成任务卡死或槽位泄漏。
- **兼容性与回滚**：
  - 所有新增契约字段均为可选或带默认值，完全向后兼容既有配置与历史审批记录；
  - 如需回滚，直接 `git revert` 对应 Feature 提交即可恢复原 L0–L3 管线，无数据迁移残留。
