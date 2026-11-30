# Pegas v2 Feature Map（功能全景与实现状态）

> 更新日期：2026-11-30  
> 对齐主文档：`PEGAS-V2-ARCHITECTURE.md`（v2.5 融合定稿版）、`PEGAS-V2-ROUTER-MEMORY-DESIGN.md`、`docs/DESK-MECHANISM-DESIGN.md`、`docs/UI-UX-DESIGN.md`  
> 状态图例：`✅ 已实现并验证` ｜ `🟡 已打通基础链路 / 待交互重构` ｜ `⬜ 设计中（待讨论后开发）`

---

## 1. 统一控制面与路由（Router & Intake）

| 能力模块 | 状态 | 当前实现情况 | 下一步计划 |
| :--- | :---: | :--- | :--- |
| Stage 0 确定性路由（`/tasks`、`/stop`、`/team`、`@项目`、`#任务`） | ✅ | `server/src/domain/router.ts` 已实现并有单测 | 输入框增加 `@项目` / `#任务` 实时下拉补全 |
| Stage 1 Pure Router（多轮历史 + 项目归属 + 置信度门控） | ✅ | `router-service.ts` 已接入最新 12 条时间线与项目继承 | 持续优化短追问（如“改成卡片”）自动继承上下文 |
| Router Prompt 透明透视（查看 System/User Prompt 与 JSON 决策） | ✅ | 已落库 `metadata.routerTrace`，对话页可折叠展开查看 | 视觉升级为更轻量的结构化徽章与弹窗/抽屉视图 |
| Chat 误判一键转 Task | ✅ | 助手回复底部支持「误判？转为任务执行 →」 | 补充转换后的状态关联标记，避免原气泡重复操作 |
| 闲聊与后台任务上下文隔离 | ✅ | `listTimelineEvents` 已修复 `DESC + reverse`，Chat 仅读纯对话历史 | 支持手动「开启新话题」分割线，避免超长闲聊漂移 |
| 附件入站（图片 / 截图粘贴 / PDF / Office / 代码文件） | ✅ | 后端 `~/.pegas/inbox-files/` 目录已建，上传接口与 UI 尚未接通 | 新增 `POST /v1/uploads` + 输入框附件按钮/拖拽/`Cmd+V` 粘贴 |

---

## 2. 异构执行器与私有隔离（Executors & Isolation）

| 能力模块 | 状态 | 当前实现情况 | 下一步计划 |
| :--- | :---: | :--- | :--- |
| `~/.pegas/executors/<id>/` 私有态隔离 | ✅ | `dsh`（`DSH_HOME`）与 `pi`（`--agent-dir` / `--session-dir`）已完全隔离 | 在设置页显示各执行器私有目录路径与一键清理缓存 |
| 标准协议模型透传（直连 & Magpie 网关同构） | ✅ | 统一映射标准 `openai` / `anthropic` / `google` 与标准环境变量 | 实测 `dsh 0.2.2-rc.5` `llm-pi-ai` patch 并补齐 `codex` / `claude_code` |
| `builtin` 原生轻量兜底执行器 | ✅ | 进程内多轮工具循环 + `sanitizeDeliverySummary()` 清洗 | 保持低存在感，仅作为外部 CLI 缺失/失败时的兜底备选 |
| 执行器健康检查与自动 `PATH` 探测 | ✅ | 自动补齐 nvm Node `bin`、`~/.local/bin`、Homebrew 路径 | 设置页增加「重新探测」按钮与版本展示 |
| 对话页快捷切换执行器（全局持久化） | ✅ | 目前需跳到「模型与设置」页切换 | 在输入框工具栏增加**执行器快捷下拉胶囊**，实时生效 |
| 权限策略（Approval Policy）快捷切换（默认常规审批） | ✅ | 目前 `dsh` 写死 `--approval-policy never`，前端无切换入口 | 在输入框工具栏增加**权限预设胶囊**（只读 / 常规审批 / 工作区自动） |
| 临时 Agent Team 黑盒 Run（`/team` + Team Bus MCP） | ✅ | `team-bus-mcp.ts`、Watchdog 与单测已落地 | 增加团队协作进度视图卡片 |

---

## 3. 记忆系统与上下文透明（Memory & Context Inspector）

| 能力模块 | 状态 | 当前实现情况 | 下一步计划 |
| :--- | :---: | :--- | :--- |
| L1 `manual.md`（人写只读）+ L2 `pinned.md`（原子重渲染） | ✅ | `memory-service.ts` 已实现 `fs.rename` 原子替换 | 设置页支持直接预览/编辑 `manual.md` |
| 来源分级（`user_explicit` / `external_obs` / `model_inferred`）与安全扫描 | ✅ | 已入库并有单元测试 | 在交付卡底部展示 `candidate` 记忆确认胶囊 |
| Tombstone 墓碑防复活 + FTS5 短词降级检索 | ✅ | 删除写 Tombstone、2 字中文自动降级 `LIKE` | — |
| 5 段可展开 Context Inspector | ✅ | 已实现 5 段堆叠条 + 点击展开原文明细 | 同步支持展示外部 CLI 实际下发的系统/任务上下文 |

---

## 4. 大模型接入、用量与安全（LLM Gateway, Usage & Privacy）

| 能力模块 | 状态 | 当前实现情况 | 下一步计划 |
| :--- | :---: | :--- | :--- |
| 四协议统一客户端（`openai-chat` / `openai-responses` / `anthropic` / `gemini`） | ✅ | 支持 Magpie 一键预设、草稿直测连通性、实时拉取 `/models` | — |
| 阶梯计费账本（Usage Ledger）与每日/单 Run 预算硬熔断 | ✅ | `usage-ledger.ts` + `budget-guard.ts` 已落地 | 外部 CLI 上报 Token 用量并汇入统一账本 |
| 微秒级正则出站脱敏（Privacy Redact） | ✅ | `privacy-redact.ts` 已覆盖密钥/Token/敏感模式 | 设置页增加脱敏开关与规则查看 |
| MCP Hub 渐进式能力目录 + 只读 Memory MCP | ✅ | `mcp-hub.ts` 已落地并有单测 | 设置页展示已挂载 MCP Server 与工具数 |

---

## 5. Web UI/UX 与交互体验（详见 `docs/UI-UX-DESIGN.md`）

| 能力模块 | 状态 | 当前实现情况 | 下一步计划（v2.3 UI 重构） |
| :--- | :---: | :--- | :--- |
| 消息类型视觉区分（6 类卡片） | ✅ | 已有基本气泡/任务/交付区分，但层次偏平、视觉区分不够鲜明 | 统一左侧语义色条 + 独立头部标签 + 6 类卡片规范 |
| 权限审批卡片（Approval Card，对话流内联 + 顶部提醒） | ✅ | 后端 API 与审批弹窗已存在，但**对话流内未直接渲染审批卡片** | 在对话流内联渲染高优先级审批卡片 + 顶部待审批提醒条 |
| 对话页进行中任务快捷入口（Active Tasks Strip） | ✅ | 目前只能在左侧栏找，对话页无悬浮/固定快捷条 | 对话页顶部新增 **Active Tasks Strip（进行中任务状态条）** |
| 实时汇报入口（带进行中/待审批角标） | ✅ | 顶栏有小按钮，入口不够醒目且缺少实时角标 | 升级为带进行中/待审批角标的醒目入口，并与 Active Strip 联动 |
| 输入框回车即时清空 + 乐观上屏 + IME 防误触 | ✅ | 目前等接口返回才清空，回车有明显停顿感 | 改为多行自适应 `textarea`，回车立刻清空 + 乐观气泡 + 路由中占位 |
| 左侧最近任务关闭/筛选/清理 | ✅ | 已支持单项 `×` 隐藏、仅进行中筛选、清理与恢复 | 后续补充归档至后端数据库持久化 |
| 长内容折叠与单卡快捷重跑 | ✅ | 已支持 4 行折叠预览、直接「重跑」与「带要求重跑」 | 细化卡片间距、渐变遮罩与排版呼吸感 |

---

## 6. 外部通道与运维（Channels & Ops）

| 能力模块 | 状态 | 当前实现情况 | 下一步计划 |
| :--- | :---: | :--- | :--- |
| Telegram Bot 双向通道（含设置页配置与测试发送） | ✅ | 后端 `TelegramBotChannel` 已实现，但**仅支持 `.env` 配置，无设置页 UI** | 设置页新增「Telegram 接入」卡片（Token/ChatID/通知开关/测试发送 + 热启停） |
| 每日简报（Daily Briefing）与单进程调度器 | ✅ | `briefing-service.ts` + `scheduler.ts` 已落地 | — |
| 外部升级脚本与 SQLite 在线备份 | ✅ | `scripts/pegas-upgrade.mjs` + `VACUUM INTO` 已落地 | — |

---

## 7. v2.3 Always-On 原语、文件化 Role Profile 与四层风控（P0 & P1 已闭环）

| 能力模块 | 状态 | 当前实现情况 | 下一步计划 |
| :--- | :---: | :--- | :--- |
| Event Inbox / Outbox / Follow-up 持久化（Migration 003） | ✅ | `003_always_on_primitives.sql` + `AlwaysOnRepository` + `AlwaysOnRuntime` 后台消费循环已接入主链路 | 扩展 Telegram 跨通道双向审批回调 |
| Park-and-Resume 跨执行器断点续传（`progress.md`） | ✅ | 审批挂起写 `progress.md` 并立即释放 Worker 槽位；审批通过后自动拉起新 Run 注入断点继续 | 接入外部 CLI 原生 `--resume` 会话句柄 |
| `Past Messages` 防重复播报注入 | ✅ | `ContextAssembler` 自动读取最近已发送 Outbox 摘要注入任务上下文 | 增加前端 Outbox 历史查看面板 |
| 文件化 Role Profile（`~/.pegas/profiles/*.md` + `adapters.yaml`） | ✅ | 内置 5 个角色（`general`/`coding`/`research`/`life_ops`/`lead`），支持多行 YAML 与 `GET /v1/profiles`，`TaskRepository` 完整持久化 `worker_profile` | 支持 Web 设置页可视化编辑 Profile |
| 四层 `AutoGuardPipeline`（L0-L3 + 熔断） | ✅ | `BuiltinAgentAdapter` 完整处理 `allow`/`deny`/`block_retry`/`park_for_approval` 并在时间线落库 `auto_guard_circuit` | 为外部 CLI 增加统一 Hook 拦截代理 |
| Streamable HTTP MCP Hub & Team Bus（`/mcp/hub/:runId`、`/mcp/team/:runId`） | ✅ | 支持 JSON-RPC `initialize`/`tools/list`/`tools/call`、`call_tool` 动态派发、`PEGAS_MCP_HUB_URL` 与 Local Bridge 能力文件签发/回收 | P2：接入 Electron 桌面客户端与系统托盘 |

---

## 8. 书桌（Desk）机制与 P2 Electron 桌面端（已落地）

| 能力模块 | 状态 | 当前实现情况 | 下一步计划 |
| :--- | :---: | :--- | :--- |
| 书桌配置与快照持久化（Migration 004：`desks` / `desk_snapshots`） | ✅ | `packages/contracts/src/desk.ts` + `desk-repo.ts` + 启动 `running -> interrupted` 自愈 | 补充多目录统计概览 |
| 双模式确定性扫描（`poll` 31m 时间槽对齐 + `fs_watch` 4s 防抖） | ✅ | `desk-watcher.ts` 仅扫根目录与一级子目录，过滤隐藏目录/符号链接/`_out`，无变化 0 Token 短路 | 支持前端查看差量文件清单 |
| 防自激执行与一键升格（`DeskRunner` + `/v1/desks/*` + `DeskPage.tsx`） | ✅ | 严格只读 `DESK.md`、产物写 `_out/`、执行后重算指纹、懒加载 `desk_report_status` 保 KV-Cache、支持 `deny_on_prompt` 与 `ask_human` 审批及「转入对话」升格 | 接入 Telegram 内联「转入对话」按钮 |
| P2 单进程 Electron 桌面端（`desktop/`） | ✅ | 单实例锁、macOS 登录 Shell `PATH` 继承、`~/.pegas/logs/desktop.log` 落盘、托盘 + `CmdOrCtrl+Shift+P` 唤起、60s 闲置销毁渲染进程轻量化模式、休眠唤醒重连与 `PEGAS_REMOTE_URL` 远程模式 | macOS DMG 签名公证与自动更新 |

---

## 9. v2.5 调度与演化机制（吸收 dsh-superagent，Migration 005 已闭环）

| 能力模块 | 状态 | 当前实现情况 | 下一步计划 |
| :--- | :---: | :--- | :--- |
| `off` / `observe` / `auto` 三档试跑模式（Schedules & Desks） | ✅ | `005_v25_scheduling_and_evolution.sql` 新增 `dispatch_mode` 与 `observe_audit_logs`；新建书桌/定时规则默认 `observe`，命中仅写 `"would accept"` 审计日志不建 Task，支持 `GET /v1/ops/observe-logs` 查看 | 扩展 Webhook 入站规则试跑视图 |
| Worker 主动退回 `POST /bridge/handback` 与 Bridge 扩展 | ✅ | `LocalBridgeServer` 新增 `/bridge/handback`、`/bridge/poll-steer`、`/bridge/schedule-followup`；Worker 显式附带 `reason` 退回给 Pure Router 重新评估派单，持有消息期间非 `/stop` 不抢答 | 在外部 CLI Adapter 封装一键 handback 工具指令 |
| 并发 Worker `3 + 1` 人类优先预留槽（`WorkerSlotScheduler`） | ✅ | `slot-scheduler.ts` + `RunManager` 强制常规池（默认 3）与 `+1` 人类优先应急预留槽，后台/定时任务占满常规池时人类交互直通应急槽并优先抢占，暴露 `GET /v1/ops/slots` | 在顶栏实时汇报弹窗展示实时槽位占用条 |
| 内置 Profile `base` 版本追踪与 `Default updated` 升级提示 | ✅ | `RoleProfileLoader` 持久化 `.profile-bases.json`；未改动内置模板自动跟随升级，已覆写模板标记 `defaultUpdated` 并计算行级 diff，提供 `PUT /v1/profiles/:id`、`POST /v1/profiles/:id/resolve-default` 与设置页可视化面板 | 支持系统 Prompt 模板共用同一套版本 diff 面板 |
