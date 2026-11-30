# Pegas v2 Engineering Lessons & Automated Guardrails (`LESSONS.md`)

> 记录 Pegas v2 开发与实测中真实踩过的每一类坑，并将每条教训固化为 `test/lesson-guard.test.ts`、`test/cli-adapters.test.ts` 与 `test/architecture-guard.test.ts` 中的自动化门禁，确保永不重蹈覆辙。

## LESSON-01: pnpm v10 `onlyBuiltDependencies` 双处配置冲突
- **现象**：同时在根 `package.json` 和 `pnpm-workspace.yaml` 声明构建脚本策略，或混用 `neverBuiltDependencies`，触发 `ERR_PNPM_CONFIG_CONFLICT_BUILT_DEPENDENCIES`。
- **规范**：仅在 `pnpm-workspace.yaml` 维护 `onlyBuiltDependencies: [esbuild]`，禁止在根 `package.json` 重复写 `pnpm.onlyBuiltDependencies`。
- **自动化门禁**：`test/lesson-guard.test.ts` 校验根 `package.json` 无 `pnpm.onlyBuiltDependencies` 且 `pnpm-workspace.yaml` 包含 `esbuild`。

## LESSON-02: `child_process.spawn()` 漏绑 `error` 监听与漏读 `stderr`
- **现象**：本机缺少 `pi` 等 CLI 时抛出 `Unhandled 'error' event (ENOENT)` 直接杀掉整个主进程；`dsh` 退出码 1 时因未采集 `stderr`，UI 只看到 `exited with code 1` 且审计为空。
- **规范**：所有 `spawn()` 调用必须在同文件绑定 `.on('error', ...)`，采集 `stderr` 写入审计日志与失败详情；`RunManager` 在启动外部 CLI 前先 `healthCheck()`，缺失自动回退 `builtin`。
- **自动化门禁**：`test/lesson-guard.test.ts` 静态扫描 `server/src/` 所有含 `spawn(` 的文件，强制要求存在 `.on('error'`。

## LESSON-03: `RouterDecisionSchema` 必填字段缺默认值导致 Stage 1 静默回退
- **现象**：`RouterDecisionSchema` 要求 `create_task` 必填 `workspaceHint`，但路由 Prompt 未给完整示例，真实 LLM 返回 JSON 校验失败后静默回退到 `route_to_chat`，导致所有代码/文件任务都不建 Task。
- **规范**：所有由 LLM 产出的非关键结构体字段（`workspaceHint`、`workerProfile`、`executionMode`、`suggestedSkills` 等）必须提供 `.default(...)`，并在 `STATIC_ROUTER_PROMPT` 给出明确 JSON 模板。
- **自动化门禁**：`test/lesson-guard.test.ts` 用最小 `create_task` JSON（省略可选字段）验证 `RouterDecisionSchema.safeParse()` 必过。

## LESSON-04: 前后端响应字段名漂移导致页面运行时白屏
- **现象**：后端 `SearchAndUsageService` 返回 `estimatedCostUsd`，前端 `UsagePage` 误读 `r.costUsd.toFixed(4)` 导致白屏；`BriefingPage` 与 `index.ts` 误读 `headline`/`markdown` 而非 `DailyBriefing` 真实字段。
- **规范**：所有 API 响应类型以 `@pegas/contracts` 或后端导出接口为唯一真相，禁止手写猜测字段名，数值格式化前做 `Number(val ?? 0)` 防御。
- **自动化门禁**：`test/lesson-guard.test.ts` 校验 `web/src/` 禁止出现已废弃的 `.costUsd` 引用。

## LESSON-05: `noUncheckedIndexedAccess` 严格下标访问与 JSX Fragment
- **现象**：正则分组 `match[1]` 或数组 `arr[0].no` 未收窄触发 TS2532/TS2322；三元表达式内相邻两个 JSX 元素未用 `<>...</>` 包裹触发 TS1005/TS1381。
- **规范**：所有正则分组与数组索引必须显式判空收窄（`match?.[1]` / `first && last`）；每次修改后必须执行全仓 `pnpm check`（含 `contracts`/`server`/`web` 三包 `tsc --noEmit`）。
- **自动化门禁**：`pnpm typecheck` 强制开启 `strict: true` 与 `noUncheckedIndexedAccess: true`，且先构建 `@pegas/contracts` 再并行检查 `server` 与 `web`。

## LESSON-06: `web/tsconfig.json` 必须使用 `Bundler` 与 `vite/client`
- **现象**：前端继承根 `tsconfig.base.json` 的 `NodeNext` 且缺 `vite/client` 类型，导致 `import.meta.env` 和 `import './index.css'` 报 TS2339/TS2307。
- **规范**：`web/tsconfig.json` 显式配置 `"moduleResolution": "Bundler"` 与 `"types": ["vite/client"]`，并保留 `web/src/vite-env.d.ts`。
- **自动化门禁**：`test/lesson-guard.test.ts` 校验 `web/tsconfig.json` 关键配置项。

## LESSON-07: SQLite `trigram` FTS5 短词降级与外键防御
- **现象**：2 字中文（如「心跳」）无法命中 SQLite `trigram`（要求 ≥ 3 字符）；LLM 幻觉出的不存在 `projectId` 或尚未落库的 `runId` 直接写入外键列触发 `FOREIGN KEY constraint failed`。
- **规范**：`< 3` 字符查询必须降级 `LIKE` 覆盖 FTS 表与主表；写入外键字段前必须校验目标 ID 已落库存在，否则置 `null` 或延迟到父记录落库后再写。
- **自动化门禁**：`test/m3-briefing-usage-search.test.ts` 与 `test/settings-and-messages.test.ts` 覆盖 2 字中文检索与非法外键拦截。

## LESSON-08: 架构红线（单文件 ≤ 500 行、零执行器泄漏、零裸事务）
- **规范**：业务单文件 ≤ 500 行；`packages/contracts`、`server/src/domain`、`web/src` 与 `adapter.ts` 禁止泄漏具体执行器名；禁止在 `storage/db.ts` 外裸写 `BEGIN IMMEDIATE`。
- **自动化门禁**：`test/architecture-guard.test.ts` 每次 `pnpm check` 自动执行全仓扫描。

## LESSON-09: 最终交付卡片严禁泄露原始工具调用 JSON 与 `<system>` 日志
- **现象**：模型在最终回复中夹带 `{"thought":...,"tool":"run_shell","args":{...}}` 或 `<system>Tool run_shell result:` 时，直接原样展示在对话页交付卡片里，严重干扰阅读。
- **规范**：`BuiltinAgentAdapter` 必须经 `sanitizeDeliverySummary()` 清洗所有中间工具 JSON 与 `<system>` 原始回显，对话页只展示精简结论，完整工具明细收口在「Run 工具调用轨迹」与「Context 快照」。
- **自动化门禁**：`test/lesson-guard.test.ts` 验证 `sanitizeDeliverySummary()` 彻底剥离泄露的工具 JSON 与 `<system>` 块。

## LESSON-10: 外部 CLI 必须采用「共享二进制 + `~/.pegas/executors/` 私有态 + 标准协议路由」
- **现象**：直接调用本机 `dsh`/`pi` 时吃宿主全局配置与环境变量导致配置割裂；而为本地网关（如 Magpie）新造自定义 provider/插件名（如 `pegas-gateway`）又会在 `dsh` 中触发 `NO_ADAPTER`。
- **规范**：
  1. 共享全局二进制（自动将 `dirname(process.execPath)` 与 `~/.local/bin` 补入子进程 `PATH`），但运行时状态全部隔离到 `~/.pegas/executors/<id>/`（`DSH_HOME`、`PI_CODING_AGENT_DIR`、`PI_CODING_AGENT_SESSION_DIR`），并禁用 `pi` 全局扩展/技能/模板。
  2. 本地网关与直连大模型必须完全同构：统一映射为标准协议 provider（`openai` / `anthropic` / `google`）和标准环境变量（`OPENAI_API_KEY` / `ANTHROPIC_API_KEY` / `GEMINI_API_KEY`），`dsh` 直接 patch 内置 `- id: llm-pi-ai` + `agent-default-model`，`pi` 写入私有 `models.json`。
- **自动化门禁**：`test/cli-adapters.test.ts` 验证 `dsh` `llm.patch.yml`、`pi` `models.json`、标准环境变量隔离与 `PATH` 补全。

## LESSON-11: `dsh 0.2.2-rc.5` 真实 CLI 参数、`final` 事件与 SOCKS 代理告警
- **现象**：猜测 `--format jsonl` 导致 `unknown option '--format'`；未处理 `dsh --json` 的 `{"type":"final","text":"..."}` 导致终态漏收；宿主 `all_proxy=socks5://...` 触发 `dsh` 告警干扰 stderr。
- **规范**：`dsh` 必须使用 `--profile headless --patch <path> --json --approval-policy <policy> [--session-id <id>] <task>`；解析 `type === 'final'` 的成功文本与错误对象；子进程启动前剥离 `socks*` 的 `all_proxy` / `ALL_PROXY`。
- **自动化门禁**：`test/cli-adapters.test.ts` 断言 `dsh` 参数列表、SOCKS 代理剥离及 `final` 成功/失败事件解析。

## LESSON-12: 时间线取最近 N 条必须 `DESC LIMIT N` 再 `.reverse()`，且闲聊历史须与任务隔离
- **现象**：`listTimelineEvents(12)` 写成 `ORDER BY created_at ASC LIMIT 12`，导致 Router 和 Chat Worker 每次取到的都是库里**最早**的 12 条陈年日志而非最新对话，且后台任务的报错/交付消息混入闲聊导致上下文串台。
- **规范**：分页取最新 N 条记录一律使用 `ORDER BY created_at DESC LIMIT ?` 并在返回前 `.reverse()` 恢复正序；Chat Worker 组装多轮历史时仅纳入无 `taskId` 绑定的纯对话消息（`user_message` / `assistant_reply`）。
- **自动化门禁**：后续在 `test/settings-and-messages.test.ts` 补充超过 `limit` 条记录时的最新窗口顺序断言。

## LESSON-13: 聊天输入框必须「回车立刻清空 + 乐观上屏」，绝不阻塞等待后端返回
- **现象**：前端 `handleSend` 等待 `await pegasApi.sendMessage()` 返回后才 `setDraft('')`，用户按下回车后文字停留在输入框 1–3 秒，体感卡顿甚至容易重复回车发送。
- **规范**：按下回车瞬间立即清空输入框并在消息流底部乐观插入当前用户气泡与「思考 / 路由中…」状态；请求失败时保留「一键重试 / 填回输入框」恢复路径。

## LESSON-14: 拒绝“只过单测不接主链路”的孤岛模块与隐式请求体/SQL 契约漂移
- **现象**：独立审计暴露出 `insertArtifact()` 错写列名 `size_bytes`（实表为 `byte_size`）与 `sha256=null`（实表 `NOT NULL`）、`POST /v1/uploads` 被默认 1MB `readJson()` 截断、每次请求 `new PureRouterService()` 破坏 FIFO 队列、`useSse` 断连不重连，以及 `privacy-redact`/`usage-ledger`/`mcp-hub` 游离于主链路之外。
- **规范**：所有数据库写操作必须对照 `migrations/*.sql` 实表跑真实 SQLite 回归测试；上传接口必须显式传入与业务上限匹配的 `maxBytes`；有状态队列服务必须单例化；SSE 必须内置指数退避重连与刷新防抖；核心能力模块必须真正接入 `index.ts` / `SettingsService` / `RunManager`。

### LESSON-15（2026-11-29）：模块实现 ≠ 主链路接线，且 INSERT 列清单必须与 Schema 同步
- **问题**：v2.3 第一轮实现完 `AlwaysOnRepository`、`AutoGuardPipeline`、`RoleProfileLoader`、`progress.md` 与 `Streamable HTTP MCP` 并跑通单测后，独立评审发现 7 处生产主链路未接线（无后台 `AlwaysOnRuntime` 消费循环、`ContextAssembler` 未注入 `Past Messages`/`progress.md`、Park-and-Resume 未释放 Worker 槽位、`Scheduler` 未消费 `follow_up`）；后续闭环集成测试还抓出 `TaskRepository.insertTask()` 漏写 `worker_profile`/`execution_mode` 导致重新读取时静默回退为 `general`。
- **根因**：仅写单元测试验证孤立类，未把 `Scheduler -> AlwaysOnRuntime -> ContextAssembler -> RunManager -> Park-and-Resume -> HTTP API` 串成端到端闭环测试。
- **防护**：任何新原语/策略模块完成后，必须在 `index.ts` / `run-manager.ts` / `server.ts` 完成生产接线，并在 `test/` 补齐覆盖完整状态流转与 SQLite 往返读取的端到端集成测试，经独立评审 Subagent 逐项核验通过后方可交付。

### LESSON-16（2026-11-30）：Router 必须识别隐式项目名与改需求/附件信号；Run 中止必须关闭在途工具状态
- **问题 1（Router 误判进 Chat）**：用户发送「pegas-v2的用量统计里，项目维度里我想增加项目名称…」并附带截图时，因未输入 `@` 前缀且 `actionableRe` 缺少「增加/合并/优化/展示」等需求动词，被误判进入只读 `chat`。
- **问题 2（失败任务最后工具卡 `执行中` 且无法展开日志）**：第 30 个工具触发单 Run 步数上限后，`RunManager` 直接 `cancel + finishRun('failed') + return`，未给在途工具补发 `phase='end'` 失败 SSE 事件，前端 `RunToolTrace` 因此长期显示 `执行中` 且点击无输出。
- **防护**：`runStage0Router()` 新增 `matchMentionedProject()` 隐式项目匹配，强化 `STATIC_ROUTER_PROMPT` 与 `actionableRe`；`RunManager` 维护 `openCalls` 并在预算熔断/失败/异常时统一补发 `exitCode=1` 的 `run_tool(end)` 事件，同时 `RunToolTrace` 根据 `runStatus` 兜底渲染中止态并展示失败日志；默认 `maxRunToolSteps` 提升至 60。

## LESSON-14: Router Prompt 枚举与 Zod Schema 漂移 + 仅注入 `activeTasks` 导致任务追问断链（Seen: 2026-11-30）
- **现象**：`STATIC_ROUTER_PROMPT` 写了 Schema 中不存在的 `reopen_delivery` / `spawn_followup` 枚举值，且 `/v1/messages` 仅向 Router 传入 `listActiveTasks()`（不含刚完成的任务）、`continue_task` 仅调 `steer()` 不重开、`mode=task` 强行新建孤立 Task，导致用户补充仓库路径等跟进信息时先被误判为 `route_to_chat`、点击「转为后台任务」又新建无上下文的新 Task。
- **防护**：`test/lesson-guard.test.ts` 永久校验 `STATIC_ROUTER_PROMPT` 中所有 `subAction` 与 `RouterDecisionSchema` 100% 一致；Router 注入 `Active & Recent Tasks`（含最近交付摘要与项目路径），`routes-messages.ts` 完整支持 `continue_task` 重开与目录更新、`RunManager` 注入上轮交付到 `upstreamDeliveries`，前端 `RouterTracePanel` 展示完整 System/User Prompt、Raw Response、解析错误与覆写原因。
