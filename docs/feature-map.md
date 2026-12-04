# Pegas v2 Feature Map（功能全景与实现状态）

> 更新日期：2026-12-03
>
> 唯一主文档入口：`docs/architecture.md`（v2.5 融合定稿版）、`docs/router-memory-design.md`、`docs/desk-mechanism-design.md`、`docs/ui-ux-design.md`  
> 状态定义（按 `AGENTS.md` 第 5.3 节如实标记，存在关键缺口或缺少必要交互入口时不得标为 `Usable`）：
> - `Scaffold`：仅有设计、契约、目录或表结构骨架，尚未形成主链路闭环
> - `Partial`：核心后端或局部能力已实现，但存在明显未接线项、缺少关键 UI/配置入口或待重构
> - `Usable`：端到端纵向闭环已接入主链路并有自动化测试证据，可日常稳定使用
> - `Hardened`：在 `Usable` 基础上具备完备边界防护、幂等/恢复/回归守卫并经持续验证

---

## 1. 统一控制面与路由（Router & Intake）

| Feature ID | 能力模块 | 状态 | 权威实现与当前状态 | 自动化证据 | 下一缺口 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `RT-01` | Stage 0 确定性路由（`/tasks`、`/stop`、`/team`、`@项目`、`#任务`） | `Usable` | `server/src/domain/router.ts` 已落地并支持隐式项目匹配。Web 控制面逐段编码项目、事项及审批 ID，服务端解码后定位原有记录并将无效编码作为 400 返回。 | `test/rt-01-route-params.test.ts` | 输入框增加 `@项目` / `#任务` 实时下拉补全 |
| `RT-02` | Stage 1 Pure Router（多轮历史 + 近期任务续跑 + 指代上下文透传 + 置信度门控） | `Usable` | `router-service.ts`、`routes-messages.ts` 与 `routes-messages-helpers.ts` 支持指代性跟进并挂载 `upstreamTaskIds` 和上下文，`dsh`/`pi` 注入 `upstreamDeliveries`。`settings-service.ts` 在保存渠道选择时绑定该渠道的默认路由模型，支持 API 显式覆盖。`llm-client.ts` 支持 JSON 模式 400 降级重试 | `test/router-followup-and-trace.test.ts`（隔离终端模型环境并验证离线续跑）、`test/settings-and-messages.test.ts`、`test/llm-multi-protocol.test.ts`、`test/cli-adapters.test.ts`、`test/lesson-guard.test.ts` | 持续优化跨项目隐式指代消歧 |
| `RT-03` | Router Prompt 透明透视（完整 System/User Prompt、原始响应、解析异常与覆写诊断） | `Usable` | 落库完整 `metadata.routerTrace`（含 `finalAction`/`overriddenBy`/`parseError`/`model`/`latencyMs`），对话页 `RouterTracePanel` 展开可查看并一键复制完整日志 | `test/router-followup-and-trace.test.ts`、`test/api-server-and-sse.test.ts` | — |
| `RT-04` | Chat 误判一键转 Task | `Usable` | 助手回复底部支持「误判？转为任务执行 →」 | `test/settings-and-messages.test.ts` | 补充转换后的状态关联标记，避免原气泡重复操作 |
| `RT-05` | 闲聊与后台任务上下文隔离 | `Usable` | `listTimelineEvents` 使用 `DESC + reverse`，Chat 仅读纯对话历史 | `test/settings-and-messages.test.ts` | 完善自然时间隔断与滑动窗口自动收口（不引入伪「新话题」概念） |
| `RT-06` | 附件入站（图片 / 截图粘贴 / PDF / Office / 代码文件） | `Usable` | 后端 `~/.pegas/inbox-files/` 与上传校验已建，前端 `ComposerBar.tsx` 已实现附件按钮、拖拽与剪贴板粘贴上传 | `test/audit-regressions.test.ts`、`pnpm --filter @pegas/web build` | 补充多模态图片视觉直传测试与预览优化 |
| `RT-07` | Router 决策到 Web/Telegram 控制与 Worker 执行闭环 | `Usable` | Web 与 Telegram 共用 `/v1/messages`；入站消息保留原始 `external_message_id` 去重、机器人回执独立登记防覆盖；Telegram 通道先于调度器/Outbox 启动；`reassign_project` 补齐工作区更新、`project_reassigned` 事件与运行中重启 | `test/router-dispatch.test.ts`、`test/architecture-guard.test.ts`、`pnpm check` | 补齐真实 Telegram Bot 端到端运行态验证与异步合批治理 |
| `RT-08` | 运行中插话 `append` 自动接续队列、未消费 `steer` 兜底与主频道按轮次归位 | `Usable` | `packages/contracts/src/router.ts` 新增 `append_running`；`router-service.ts` 引导区分 `steer_running`/`append_running`/`supersede_and_rerun`；`task-followup-repo.ts` + `run-followups.ts` + `RunManager` 复用 `steer_consumed_by_run_id` 实现当前 Run 完成后自动消耗排队/未消费插话拉起下一轮；`routes-tasks.ts` 提供 `POST /v1/tasks/:id/followups/:eventId`（取消/立刻中止改跑/切排队）与 `steer` 模式参数；前端 `conversation-feed.ts`、`ConversationMessageCards.tsx`、`UserMessageBubble.tsx` 与 `TaskDetailWorkspace.tsx` 实现按轮次归位展示、交互回执与单事输入模式切换 | `test/followup-append-queue.test.ts`（3 用例）、`test/conversation-feed.test.ts`（7 用例）、`pnpm check`（40 文件 164 用例）、`pnpm ratchets:check`、`pnpm --filter @pegas/web build` | 后续在 Telegram 通道补充排队回执内联按钮 |

---

## 2. 异构执行器与私有隔离（Executors & Isolation）

| Feature ID | 能力模块 | 状态 | 权威实现与当前状态 | 自动化证据 | 下一缺口 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `EX-01` | `~/.pegas/executors/<id>/` 按项目私有态隔离 | `Hardened` | `dsh`（`DSH_HOME`）与 `pi`（`--agent-dir` / `--session-dir`）与宿主全局目录完全隔离，且按项目进一步隔离到 `~/.pegas/executors/<id>/project-<projectId>`（无归属任务落入 `standalone`） | `test/cli-adapters.test.ts`、`test/architecture-guard.test.ts` | 设置页显示各执行器/项目私有目录路径与一键清理缓存 |
| `EX-02` | 标准协议模型透传（直连 & Magpie 网关同构）与多 CLI 流式解析 | `Usable` | 统一映射标准 `openai` / `anthropic` / `google` 与标准环境变量，`dsh`、`pi`、`claude_code`（`stream-json`）与 `codex`（`exec --json`）均已实现结构化 JSONL 流式事件解析与隔离环境变量注入 | `test/cli-adapters.test.ts`、`test/llm-multi-protocol.test.ts` | 后续在装有真实 `claude` / `codex` CLI 的环境补充实机回归 |
| `EX-03` | `builtin` 原生轻量兜底执行器 | `Usable` | `server/src/executor/adapters/builtin-agent-adapter.ts` 多轮工具循环 + `sanitizeDeliverySummary()` | `test/builtin-agent-and-router.test.ts`、`test/lesson-guard.test.ts` | 保持低存在感，仅作为外部 CLI 缺失/失败兜底 |
| `EX-04` | 执行器健康检查与自动 `PATH` 探测 | `Usable` | 自动补齐 nvm Node `bin`、`~/.local/bin`、Homebrew 路径 | `test/cli-adapters.test.ts` | 设置页增加「重新探测」按钮与版本展示 |
| `EX-05` | 对话页快捷切换执行器（全局持久化） | `Usable` | 「模型与设置」页与对话页 `ComposerBar.tsx` 快捷菜单均已支持切换执行器并持久化 | `test/settings-and-messages.test.ts`、`pnpm --filter @pegas/web build` | 展示更多执行器版本与诊断提示 |
| `EX-06` | 外部 CLI 交付、权限策略与人工介入桥接 | `Usable` | `dsh-delivery.ts` 保存本轮助手正文，流截断时从同一私有会话恢复。支持 `read_only` / `ask` / `workspace_auto` 映射与 `ComposerBar.tsx` 权限预设快捷切换，`dsh` headless 沙箱拒绝（含 exit 0 兜底路径）升级为 Pegas 3 秒审批卡并透传 `--add-dir` + `--session-id` 续跑。非权限 `BLOCKED` 转 `human_intervention` 等待人工补充说明并续跑 | `test/dsh-delivery.test.ts`、`test/cli-adapters.test.ts`、`pnpm --filter @pegas/web build` | 持续扩展到更多外部 CLI 的沙箱拦截桥接 |
| `EX-07` | 临时 Agent Team 黑盒 Run（`/team` + Team Bus MCP） | `Usable` | `server/src/mcp/team-bus-mcp.ts`、Watchdog 已落地 | `test/v22-hybrid-architecture.test.ts`、`test/v23-always-on-and-security.test.ts` | 增加团队协作进度视图卡片 |

---

## 3. 记忆系统与上下文透明（Memory & Context Inspector）

| Feature ID | 能力模块 | 状态 | 权威实现与当前状态 | 自动化证据 | 下一缺口 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `MEM-01` | L1 `manual.md`（人写只读）+ L2 `pinned.md`（原子重渲染） | `Hardened` | `server/src/domain/memory-service.ts` 使用 `fs.rename` 原子替换 | `test/memory-and-fts.test.ts` | 设置页支持直接预览/编辑 `manual.md` |
| `MEM-02` | 来源分级（`user_explicit` / `external_obs` / `model_inferred`）、安全扫描与候选去噪 | `Usable` | `MemoryService.proposeCandidate()` 已入库并接入主链路，内置敏感信息扫描、`external_obs` 防提权、`isOpsStateNoise` 运行态噪音过滤与 `manual.md`/已生效记忆 `restates` 去重。Worker 统一生成待确认候选，旧候选确认前重新验证，删除按数据库归属刷新记忆文件。 | `test/mem-02-memory-ingress.test.ts` | 在交付卡底部展示 `candidate` 记忆确认胶囊 |
| `MEM-03` | Tombstone 墓碑防复活 + FTS5 短词降级检索 | `Hardened` | 删除写 Tombstone、`< 3` 字中文自动降级 `LIKE` | `test/memory-and-fts.test.ts`、`test/m3-briefing-usage-search.test.ts` | — |
| `MEM-04` | 5 段可展开 Context Inspector | `Usable` | `server/src/domain/context-assembler.ts` + 前端 5 段堆叠条与原文明细 | `test/context-assembler.test.ts` | 同步展示外部 CLI 实际下发的系统/任务上下文 |
| `MEM-05` | 时效记忆（`until` / `expires_at`）与过期自动归档 | `Usable` | `006_memory_expiry.sql`、`parseMemoryUntil`、`MemoryRepository.archiveExpired` + 双重时间门禁、`MemoryService.sweepExpiredAndRefresh`、`SingleProcessScheduler` / 启动清扫、`memory_save` 与 `/v1/memories` 全链路已接线 | `test/memory-and-fts.test.ts`、`test/storage-and-migrations.test.ts` | Web 设置页补充时效记忆日期选择器与 `archived` 历史视图切换 |

---

## 4. 大模型接入、用量与安全（LLM Gateway, Usage & Privacy）

| Feature ID | 能力模块 | 状态 | 权威实现与当前状态 | 自动化证据 | 下一缺口 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `GW-01` | 四协议统一客户端（`openai-chat` / `openai-responses` / `anthropic` / `gemini`） | `Usable` | 支持 Magpie 一键预设、草稿直测连通性、实时拉取 `/models` | `test/llm-multi-protocol.test.ts` | — |
| `GW-02` | 阶梯计费、工具步数预算与人工续跑 | `Usable` | `budget-guard.ts`、`worker-step-budget.ts` 和 `worker-budget-continuation.ts` 已接入 Worker 主链路。单轮默认 200 次，第 180 次请求汇报，触顶保存断点并同步写入 urgent Outbox，由 Web 决策接受部分交付（继承原通道并写 Outbox）、缩小范围或追加步数；`reopen` 拦截 `waiting_continue` 并在重跑运行中任务前先中止旧进程。滚动费用查询复用 SQLite 预编译语句，按每次的精确截止时间读取账本。 | `test/gw-02-spend-cache.test.ts` | 统一外部 CLI 的实时汇报与 Token 用量上报 |
| `GW-03` | 微秒级正则出站脱敏（Privacy Redact） | `Hardened` | `privacy-masker.ts` / `privacy-redact.ts` 覆盖密钥/Token/敏感模式。本次覆盖出站上下文与回执脱敏。 | `test/gw-03-context-privacy.test.ts` | 设置页增加脱敏开关与规则查看 |
| `GW-04` | MCP Hub 渐进式能力目录 + 只读 Memory MCP | `Usable` | `server/src/mcp/mcp-hub.ts` 已接入主链路 | `test/v22-hybrid-architecture.test.ts`、`test/v23-always-on-and-security.test.ts` | Phase 3 TODO（见 `docs/engineering-todo.md` `ENG-07`）：补齐外部 MCP Client 传输层、per-server OAuth 刷新锁与连接失败静默降级 |

---

## 5. Web UI/UX 与交互体验（详见 `docs/ui-ux-design.md`）

| Feature ID | 能力模块 | 状态 | 权威实现与当前状态 | 自动化证据 | 下一缺口 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `UI-01` | 消息类型视觉区分（6 类卡片） | `Partial` | 已有基本气泡/任务/交付区分，层次偏平待按 UI 规范重构 | `test/ui-tool-and-artifact-contracts.test.ts` | 统一左侧语义色条 + 独立头部标签 + 6 类卡片规范 |
| `UI-02` | 权限审批卡片（对话流内联 + 顶部提醒） | `Partial` | 后端 API 与弹窗存在，对话流内联审批卡片待补齐 | `test/api-server-and-sse.test.ts` | 对话流内联渲染高优先级审批卡片 + 顶部待审批提醒条 |
| `UI-03` | 对话页进行中任务快捷入口（Active Tasks Strip） | `Partial` | 目前仅左侧栏可见，对话页缺少悬浮/固定快捷条 | — | 对话页顶部新增 Active Tasks Strip |
| `UI-04` | 实时汇报入口（带进行中/待审批角标） | `Partial` | 顶栏已有基础入口，缺少醒目角标与 Active Strip 联动 | — | 升级为带进行中/待审批角标的醒目入口 |
| `UI-05` | 输入框回车即时清空 + 乐观上屏 + IME 防误触 | `Partial` | 需重构为多行自适应 `textarea` + 完整乐观上屏与失败回填恢复 | — | 落实 `LESSON-13` 全量交互体验与回归测试 |
| `UI-06` | 左侧最近任务关闭/筛选/清理 | `Usable` | 支持单项 `×` 隐藏、仅进行中筛选、清理与恢复 | `web/src/` 编译与类型检查 | 后续补充归档至后端数据库持久化 |
| `UI-07` | 长内容折叠、单卡快捷重跑与同任务多轮折叠 | `Usable` | `conversation-delivery.ts` 将首次和重跑的完整 Worker 结果发布回发起任务的对话，按 Run 去重并拒绝旧轮完成事件。支持折叠预览、直接「重跑」与「带要求重跑」，在档案保留历史各轮 | `test/conversation-delivery.test.ts`、`test/dsh-delivery.test.ts`、`web/src/` 类型检查 | 细化卡片间距、渐变遮罩与排版呼吸感 |
| `UI-08` | Task-First 心流交互体系、双层级因果图谱与 5 类视觉化证据 | `Usable` | Tactile Studio 设计令牌与三档主题、侧栏和后台胶囊、`DecisionCard`、单事档案、双层级因果图谱、`RunPlanCard`、工具轨迹、证据 Lightbox、检索与偏好设置已接入实时 API/SSE。任务库选择标记与列表重排、后台胶囊浮层采用连续过渡并适配减少动态效果偏好。`ConversationRunCards.tsx` 消费 `task-repo.ts` 从 Run 表生成的启动回执与失败记录，最新失败可人工重跑或切换 builtin；`git-diff-collector.ts` + `RunManager` 在交付时自动采集当前仓库及外部新建 worktree 的 Git Diff 落盘为 `diff` 产物，经 `/v1/tasks/:id` 供 `TaskArchiveModal` 真实渲染；`project-artifacts.ts`、RunManager 和任务 API 登记明确声明的独立项目，产物页支持历史补登记和 Git 提交卡片 | `test/ui-tool-and-artifact-contracts.test.ts`、`test/project-artifacts.test.ts`、`test/git-diff-artifacts.test.ts`、`test/worker-run-feedback.test.ts`、`test/architecture-guard.test.ts`、`pnpm --filter @pegas/web build` | 接入 RT-09 后补齐跨续跑 Diff；持续接入更多执行器的截图/录屏/文档 Diff；减少动态效果设置变更后需刷新 |
| `UI-09` | 单事 Run 谱系树、主对话原地翻轮与用户输入编辑重发 | `Usable` | `008_run_lineage.sql` 扩展 `runs` 谱系列（`parent_run_id`/`trigger_kind`/`trigger_instruction`），`POST /v1/tasks/:id/reopen` 与 `POST /v1/messages/:eventId/edit` 支持兄弟重跑、父子返工/续跑、纯 Chat 局部版本与未合并/已合并任务编辑重发；主对话支持 `‹ 第 k/n 轮 ›` 原地翻轮、重跑中保留上轮折叠条与用户气泡内联编辑；`TaskArchiveModal` 接入 `RunLineageList` 缩进谱系树 | `test/run-lineage-and-edit.test.ts`、`test/storage-and-migrations.test.ts`、`test/architecture-guard.test.ts`、`pnpm --filter @pegas/web build` | 后续补充多轮交付产物 Diff 对比视图 |
| `UI-10` | Codex 风格单事动态过程流与结束后整体折叠 | `Usable` | `run_progress_note` SSE + `run_audit_entries`（`progress_note`）按序记录中间汇报，`publishWorkerDelivery` 落库 `durationMs`/`toolCount`；前端 `RunActivityStream` 在执行中交替展示折叠工具批次与中间汇报，结束后整体折叠为「用时 · 工具调用数」单行并在下方干净呈现最终交付 | `test/run-activity-stream.test.ts`、`test/conversation-feed.test.ts`、`pnpm --filter @pegas/web build` | 后续支持在展开的批次内按工具类型快速筛选 |
| `UI-11` | 统一异步收件箱（Inbox Zero 分流 + 按 Task 聚合 + 左列表右详情 + 简报收敛） | `Usable` | Migration `009_outbox_read_state.sql` 为 `outbox_messages` 新增可空 `read_at`/`archived_at` 列与索引，`routes-inbox.ts` 暴露 `GET /v1/inbox` 与 `POST /v1/inbox/state`；前端 `InboxPage`（`inbox-model.ts`）以左列表 + 右详情整合「待处理 / 未读动态 / 每日简报 / 历史归档」，按 `taskId` 聚合折叠通知并支持已读、归档、类型过滤与检索；左侧 5 项主导航将「收件箱」置于第 2 位（带待处理/未读角标）并收敛原「简报」页，顶部 `DynamicCapsule` 提供「进入收件箱」快捷入口；收件箱交付支持 GFM 表格及绑定交付 Run 的已引用文本文件预览 | `test/inbox-delivery-file.test.ts`、`test/inbox-markdown.test.ts`、`test/inbox-and-migration.test.ts`、`test/storage-and-migrations.test.ts`、`pnpm --filter @pegas/web build` | 后续支持键盘快捷键（`j/k/e`）快速批量 Triage |
| `UI-12` | V5 统一对话、事项聚焦、跟进与相关收件箱入口 | `Partial` | `TaskRepository.claimTaskReopen` 认领执行轮次，审批与预算续跑在槽位认领时原子消费 `resume.payload`，旧审批按当前暂停轮次拒绝，事项历史按游标合并，归档迁移保留服务端显式偏好。沿用 Migration 011。 | `test/v5-audit-regressions.test.ts`、`test/v5-server-e2e.test.ts`、`test/p0-runtime-invariants.test.ts`、`test/storage-and-migrations.test.ts` | 继续补齐真实执行器跨端并发、历史定位及安全改绑。累计改动展示历史产物。 |

---

## 6. 外部通道、运维与工程治理（Channels, Ops & Governance）

| Feature ID | 能力模块 | 状态 | 权威实现与当前状态 | 自动化证据 | 下一缺口 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `OPS-01` | Telegram Bot 双向通道（含设置页配置与测试发送） | `Usable` | 后端 `TelegramBotChannel` 与设置页 `TelegramSettingsCard.tsx`（含 Token、代理、测试发送与热启停）均已打通 | `test/m2-telegram-and-ops.test.ts`、`pnpm --filter @pegas/web build` | 补充真实 Bot 长连接稳定性观测 |
| `OPS-02` | 每日简报（Daily Briefing）与单进程调度器 | `Usable` | `scheduler.ts` 支持 ISO 一次性和带时区 cron。启用 Telegram 简报时，同事务保存 Outbox 与下次时间 | `test/durable-scheduler.test.ts`、`test/m3-briefing-usage-search.test.ts` | — |
| `OPS-03` | 外部升级脚本与 SQLite 在线备份 | `Usable` | `scripts/pegas-upgrade.mjs` + `VACUUM INTO` 已落地。先构建自包含候选并排空旧实例，停机确认后备份，按发布与进程身份验证候选。回滚保留失败数据及原备份。 | `test/ops-03-upgrade-recovery.test.ts`、`test/ops-03-drain.test.ts` | 演进为不可变 Candidate + 独立 Supervisor（见 `ENG-04`） |
| `OPS-04` | 开发流程规范与仓库文档治理 | `Usable` | `AGENTS.md`、统一容器 `pegas-workspace/{pegas,worktrees,research}`、分支内任务单 `docs/tasks/`、`docs/engineering-todo.md` 与 `docs/` 全小写 kebab-case 单源收口已落地 | `test/lesson-guard.test.ts`、`test/architecture-guard.test.ts` | — |
| `ENG-01` | `pnpm smoke` 端到端冒烟脚本 | `Usable` | `scripts/smoke.mjs` + `package.json` `smoke` 覆盖隔离 `PEGAS_HOME` 服务启动、SQLite 初始化、`/healthz`、鉴权、SSE 与 `SIGTERM` 优雅退出。本次覆盖编译产物冒烟验证。 | `pnpm smoke --dist` | — |
| `ENG-02` | GitHub Actions CI 工作流 | `Usable` | `.github/workflows/ci.yml` 自动执行 `pnpm check`、`pnpm ratchets:check` 与 `pnpm smoke`。本次覆盖构建门禁与 Web 分包。 | `pnpm build` | 推送至远程启用分支保护门禁 |
| `ENG-06` | 工程棘轮门禁（Ratchets）基线系统 | `Usable` | `scripts/checks/ratchets.mjs` 纯 Node 棘轮引擎 + `scripts/checks/ratchets/{no-explicit-any,no-ts-suppress,no-silent-catch,web-file-lines}.mjs` 与已冻结基线、`package.json` `ratchets:check` / `ratchets:tighten` 及 `scripts/checks/README.md` 已落地并接入主门禁。桌面主进程与 preload 纳入显式 any 和 TypeScript 禁检注释两条棘轮。显式 any 由既有 TypeScript 解析器识别。 | `test/eng-06-desktop-ratchets.test.ts` | 后续结合日常清理逐步执行 `pnpm ratchets:tighten` 归零 `no-silent-catch` 与 `web-file-lines` 历史存量 |

---

## 7. v2.3 Always-On 原语、文件化 Role Profile 与四层风控

| Feature ID | 能力模块 | 状态 | 权威实现与当前状态 | 自动化证据 | 下一缺口 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `AO-01` | Event Inbox / Outbox / Follow-up 持久化（Migration 003） | `Usable` | Scheduler 事务内入箱与推进，按发生键幂等建立 Task/Run，消费前切 `observe` 补写审计且继承来源 `workerProfile`，未启动队列重启后可恢复。服务先以 fail-closed 探测独占 Local Bridge socket（仅 `ECONNREFUSED`/`ENOENT` 视为 stale），再扫描恢复僵尸 Run。异步消息的事项及待运行记录同事务保存并可重启恢复，Telegram 按确认回执与安全错误信息处理退避或死信，迁移 012 索引化计划到期查询并保留原发生键。 | `test/ao-01-always-on-delivery.test.ts`、`test/storage-and-migrations.test.ts` | 扩展 Telegram 跨通道审批与外部投递对账 |
| `AO-02` | Park-and-Resume 跨执行器断点续传（`progress.md`） | `Usable` | 审批挂起写 `progress.md` 并释放 Worker 槽位；通过后自动拉起新 Run 注入断点 | `test/v23-always-on-and-security.test.ts` | 接入外部 CLI 原生 `--resume` 会话句柄 |
| `AO-03` | `Past Messages` 防重复播报注入 | `Usable` | `ContextAssembler` 自动读取最近已发送 Outbox 摘要注入任务上下文 | `test/v23-always-on-and-security.test.ts` | 增加前端 Outbox 历史查看面板 |
| `AO-04` | 文件化 Role Profile（`~/.pegas/profiles/*.md` + `adapters.yaml`） | `Usable` | 内置 5 个角色，`TaskRepository` 完整持久化 `worker_profile` | `test/v23-always-on-and-security.test.ts` | 支持 Web 设置页更丰富的 Profile 编辑体验 |
| `AO-05` | 四层 `AutoGuardPipeline`（L0-L3 + 污点追踪 + 持久化写防投毒 + 熔断） | `Usable` | `packages/contracts/src/security.ts` + `server/src/domain/taint-tracker.ts` + `server/src/domain/auto-guard.ts` + `builtin-guard-helper.ts` + `BuiltinAgentAdapter` 已落地确定性 `RunTaintTracker`（`outsideOnlyTargets`）、L1 污点升级、3 套隔离 Rubric 分类器构造与持久化状态写防投毒，并在 `server/src/index.ts` 默认接入基于 `router` 轻量模型槽位的 L2 分类器（异常/不可解析时严格 fail-closed）。写操作先经过完整、有界的参数检查。超限操作拒绝并提示拆分，外部观测截断后要求人工确认。 | `test/ao-05-guard-input-bounds.test.ts` | 后续补充外部 CLI Hook 外围拦截代理 |
| `AO-06` | Streamable HTTP MCP Hub & Team Bus（`/mcp/hub/:runId`、`/mcp/team/:runId`） | `Usable` | JSON-RPC 全链路、动态派发、`PEGAS_MCP_HUB_URL` 与 Local Bridge 能力文件签发/回收已落地 | `test/v23-always-on-and-security.test.ts` | — |
| `AO-07` | Task Watchdog 运行态定期巡检、Router 汇报门控与实时生命体征 | `Usable` | 后端 `TaskWatchdog`（零 LLM 60s 探针 + `silent`/`ambient_update`/`escalate_stalled` 门控 + `POST /v1/tasks/:id/probe` + `GET /v1/ops/liveness` + SSE `run_liveness`）已与前端实时状态入口（顶部 `DynamicCapsule`、对话流 `RunPlanCard`/卡死恢复 `DecisionCard`、历史 `WatchdogNoticeCard`、`TaskArchiveModal` 实时探针与「立即巡检」按钮）以及 Desktop/浏览器系统通知（`notifications.ts` 接入 `usePegasSse`）端到端打通 | `test/task-watchdog.test.ts`、`test/ui-tool-and-artifact-contracts.test.ts`、`test/client-notifications-and-watchdog-card.test.ts` | 后续补充多执行器原生子进程树探针细化 |
| `AO-08` | Run 级 `👍 / 👎` 人工评测反馈、零 LLM Turn Checks 与单行脱敏用量回执 | `Usable` | SQLite Migration `007_run_feedback.sql`、`FeedbackRepository`、`/v1/runs/:id/feedback`、`/v1/ops/feedback`、`BriefingService` 复盘摘要已与前端内联 `RunFeedbackBar` 及「简报」页 Harness 复盘面板打通；新增 `turn-checks.ts` 在所有执行器交付时运行零 LLM 确定性自检（未处理工具错误、步数近限、过短/空交付）并生成单行脱敏用量回执（含真实 `cacheHitRatio`）挂载至交付卡页脚与 `run_audit_entries`。对话交付与事项档案按 Run 隔离反馈和在途保存，回读按更新时间匹配。 | `test/run-feedback.test.ts`、`test/run-feedback-state.test.ts`、`test/turn-checks-and-receipt.test.ts`、`test/storage-and-migrations.test.ts`、`pnpm --filter @pegas/web build` | 后续新增一键将近期 `👎` 与异常自检样本交给 Pegas 自动生成 Harness 优化建议 |
| `AO-09` | 统一 `/waiting` 挂起队列与 Park-and-Resume SHA-256 参数锁 | `Usable` | `waiting-queue.ts`、`approval-lock.ts`、`GET /v1/ops/waiting`、`POST /v1/ops/waiting/cancel`、Stage-0 `/waiting`（Web/Telegram 共用）与 `ComposerBar.tsx` 斜杠补全已打通；挂起审批落盘规范化 SHA-256 摘要至 `kv_state`、`run_audit_entries` 与 `progress.md`，审批放行时强校验防参数漂移（漂移返回 `409 approval_payload_drift`）。书桌挂起快照与审批锁同事务发布，旧无锁审批启动后失效并支持重新发起。 | `test/ao-09-approval-lock.test.ts`、`test/desk-mechanism.test.ts` | 后续在前端顶部胶囊增加 `/waiting` 一键抽屉视图 |

---

## 8. 书桌（Desk）机制与 Electron 桌面端

| Feature ID | 能力模块 | 状态 | 权威实现与当前状态 | 自动化证据 | 下一缺口 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `DSK-01` | 书桌配置与快照持久化（Migration 004：`desks` / `desk_snapshots`） | `Usable` | `packages/contracts/src/desk.ts` + `desk-repo.ts` + 启动 `running -> interrupted` 自愈 | `test/desk-mechanism.test.ts`、`test/storage-and-migrations.test.ts` | 补充多目录统计概览 |
| `DSK-02` | 双模式确定性扫描（`poll` 31m 时间槽对齐 + `fs_watch` 4s 防抖） | `Usable` | `desk-watcher.ts` 仅扫根目录与一级子目录，无变化 0 Token 短路 | `test/desk-mechanism.test.ts` | 支持前端查看差量文件清单 |
| `DSK-03` | 防自激执行与一键升格（`DeskRunner` + `/v1/desks/*` + `DeskPage.tsx`） | `Usable` | 只读 `DESK.md`、产物写 `_out/`、重算指纹、支持 `deny_on_prompt` / `ask_human` 审批与「转入对话」升格 | `test/desk-mechanism.test.ts` | 接入 Telegram 内联「转入对话」按钮 |
| `DSK-04` | 单进程 Electron 桌面端（`desktop/`） | `Usable` | 单实例锁、登录 Shell `PATH` 继承、托盘与快捷键唤起、60s 闲置轻量化模式、远程模式。打包 Web 通过可跨启动复用的本地 HTTP 端口加载，preload 仅向主窗口下发连接配置，后端携带独立的运行包与迁移。Windows Bridge 使用按数据目录派生的命名管道。 | `test/dsk-04-desktop-hardening.test.ts`、`test/dsk-04-windows-bridge.test.ts` | 签名、公证及 Windows 安装验证 |

---

## 9. v2.5 调度与演化机制（Migration 005）

| Feature ID | 能力模块 | 状态 | 权威实现与当前状态 | 自动化证据 | 下一缺口 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `EVO-01` | `off` / `observe` / `auto` 三档试跑模式（Schedules & Desks） | `Usable` | `005_v25_scheduling_and_evolution.sql`、`dispatch_mode`、`observe_audit_logs` 与 `GET /v1/ops/observe-logs` 已落地 | `test/v25-scheduling-and-evolution.test.ts`、`test/storage-and-migrations.test.ts` | 扩展 Webhook 入站规则试跑视图 |
| `EVO-02` | Worker 主动退回 `POST /bridge/handback` 与 Bridge 扩展 | `Usable` | `LocalBridgeServer` 新增 `/bridge/handback`、`/bridge/poll-steer`、`/bridge/schedule-followup` + `handback-service.ts`。Bridge 按当前 Run 与项目授权限制读写，Worker 退回跨项目和全局操作时交回主对话确认。 | `test/evo-02-bridge-isolation.test.ts` | 在外部 CLI Adapter 封装一键 handback 工具指令 |
| `EVO-03` | 并发 Worker `3 + 1` 人类优先预留槽（`WorkerSlotScheduler`） | `Usable` | `slot-scheduler.ts` + `RunManager` 强制常规池与 `+1` 应急预留槽，暴露 `GET /v1/ops/slots`。端口成对申请可回滚，异步工作区初始化响应取消，失败时仅回滚干净的全新工作区。 | `test/evo-03-worker-resources.test.ts` | 在顶栏实时汇报弹窗展示实时槽位占用条 |
| `EVO-04` | 内置 Profile `base` 版本追踪与 `Default updated` 升级提示 | `Usable` | `RoleProfileLoader` 持久化 `.profile-bases.json` + 行级 diff + `ProfileVersionPanel.tsx` | `test/v25-scheduling-and-evolution.test.ts` | 支持系统 Prompt 模板共用同一套版本 diff 面板 |
