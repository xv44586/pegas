# Pegas v2 Feature Map（功能全景与实现状态）

> 更新日期：2026-12-04（2.8.0）
>
> 运行边界见[总体架构](architecture.md)，交互见 [V5 统一对话与单事聚焦](ui-ux-v5-unified-thread-architecture.md)，本次交付见 [2.8.0 发布说明](release-notes-v2-8-0.md)。专题见[文档导航](index.md)。
> 状态定义（按 `AGENTS.md` 第 5.3 节如实标记，存在关键缺口或缺少必要交互入口时不得标为 `Usable`）：
> - `Scaffold`：仅有设计、契约、目录或表结构骨架，尚未形成主链路闭环
> - `Partial`：核心后端或局部能力已实现，但存在明显未接线项、缺少关键 UI/配置入口或待重构
> - `Usable`：端到端纵向闭环已接入主链路并有自动化测试证据，可日常稳定使用
> - `Hardened`：在 `Usable` 基础上具备完备边界防护、幂等/恢复/回归守卫并经持续验证
> - `Retired`：已从产品入口与服务运行路径移除，保留历史 Feature ID

---

## 1. 统一控制面与路由（Router & Intake）

| Feature ID | 能力模块 | 状态 | 权威实现与当前状态 | 自动化证据 | 下一缺口 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `RT-01` | Stage 0 确定性路由（`/tasks`、`/stop`、`@项目`、`#任务`） | `Usable` | `server/src/domain/router.ts` 已落地并支持隐式项目匹配。Web 控制面逐段编码项目、事项及审批 ID，服务端解码后定位原有记录并将无效编码作为 400 返回。 | `test/rt-01-route-params.test.ts` | 输入框增加 `@项目` / `#任务` 实时下拉补全 |
| `RT-02` | Stage 1 Pure Router（多轮历史 + 近期任务续跑 + 指代上下文透传 + 置信度门控） | `Usable` | `router-service.ts`、`routes-messages.ts` 与 `routes-messages-helpers.ts` 支持指代性跟进并挂载 `upstreamTaskIds` 和上下文，Pi RPC 注入 `upstreamDeliveries`。`settings-service.ts` 在保存渠道选择时绑定该渠道的默认路由模型，支持 API 显式覆盖。`llm-client.ts` 支持 JSON 模式 400 降级重试 | `test/router-followup-and-trace.test.ts`（隔离终端模型环境并验证离线续跑）、`test/settings-and-messages.test.ts`、`test/llm-multi-protocol.test.ts`、`test/pi-rpc-adapter.test.ts`、`test/lesson-guard.test.ts` | 持续优化跨项目隐式指代消歧 |
| `RT-03` | Router Prompt 透明透视（完整 System/User Prompt、原始响应、解析异常与覆写诊断） | `Usable` | 落库完整 `metadata.routerTrace`（含 `finalAction`/`overriddenBy`/`parseError`/`model`/`latencyMs`），对话页 `RouterTracePanel` 展开可查看并一键复制完整日志 | `test/router-followup-and-trace.test.ts`、`test/api-server-and-sse.test.ts` | — |
| `RT-04` | Chat 误判一键转 Task | `Usable` | 助手回复底部支持「误判？转为任务执行 →」 | `test/settings-and-messages.test.ts` | 补充转换后的状态关联标记，避免原气泡重复操作 |
| `RT-05` | 闲聊与后台任务上下文隔离 | `Usable` | `listTimelineEvents` 使用 `DESC + reverse`，Chat 仅读纯对话历史 | `test/settings-and-messages.test.ts` | 完善自然时间隔断与滑动窗口自动收口（不引入伪「新话题」概念） |
| `RT-06` | 上传附件并在当前事项读取文本正文 | `Usable` | 配套 [上传收据](../server/src/domain/uploaded-attachments.ts)、[受管读取](../server/src/bridge/attachment-tools.ts)与 [Pi 扩展](../server/src/executor/adapters/pi-workspace-extension.ts)。V3 按 Run 读取最多 1 MiB 的 UTF-8 正文，续跑保留已授权附件，模型只看到已分配的附件清单和经校验的分页结果。图片、PDF 与 Office 可上传留存。 | [回归测试](../test/rt-06-v3-worker-attachment-read.test.ts)、[真实 Pi 验收](tasks/rt-06-v3-worker-attachment-read.md#候选证据) | 桌面 Phase 1 实测。图片的视觉输入与 PDF、Office 正文处理分别验收。 |
| `RT-07` | Router 决策到 Web/Telegram 控制与 Worker 执行闭环 | `Usable` | Web 与 Telegram 共用 `/v1/messages`。Stage 0 核验明确目标，管理命令优先于卡片回复。V3 使用严格三选一。重名、目标冲突和不明确的多目标跟进进入持久澄清，绑定原消息、附件与只读意图。普通执行校验当前 Run，用户点击验收后才派生后续事项。主对话流式回复使用稳定标识，回执与用量同事务提交。 已加载的同毫秒问答按原提问在前、关联回复在后显示。 | `test/rt-07-v3-routing.test.ts`、`test/rt-07-v3-transition-delivery.test.ts`、[状态迁移复验](tasks/rt-07-v3-transition-proof.md)、[首批模型语料验收](tasks/rt-07-v3-three-way-router.md#ac-12-首批模型语料复验)、[聊天流式与重放](tasks/rt-07-v3-stream-chat.md)、[RunManager 依赖](tasks/rt-07-run-manager-dependencies.md) | 真实 Telegram 渠道验收 |
| `RT-08` | 主对话与事项详情可区分插话已接收、已应用、待确认和排队接续 | `Usable` | V3 候选中 `pi-rpc-adapter.ts` 与受信扩展建立原消息及当前 Run 的模型应用证据，`steering-evidence.ts` 持久化回执。`run-followups.ts` 和 `routed-message-runs.ts` 处理同轮追加、重启和失败重试。主对话与详情从原事件投影状态。 | `test/rt-08-v3-steering.test.ts`、`test/followup-append-queue.test.ts`、`scripts/verify-v3-steering.mjs`、[AC-2.1 复验](tasks/rt-08-v3-steering-proof.md#验证证据) | Telegram 回执按钮随跨端验收验证。 |
| `RT-09` | 审批挂起时确认放弃原申请并继续同一事项 | `Usable` | [原指令确认](../server/src/api/routes-approval-redirect.ts)与批准共用当前审批事务。[续跑](../server/src/scheduler/approval-resume.ts)保留已确认目标及附件引用，工作目录授权按原运行与当前项目配置的交集判定。Web 与 Telegram 从原提案确认。 | [回归测试](../test/rt-09-v3-approval-redirect.test.ts)、[浏览器与真实 Pi 证据](tasks/rt-09-v3-approval-redirect.md#候选证据) | 实际桌面与 Telegram 跨端验收。上传文本读取见 RT-06。 |
| `RT-10` | 回答已有事项的 Worker 澄清并续跑 | `Usable` | [Local Bridge](../server/src/bridge/local-bridge.ts)提交 Pi 问题与 SQLite 挂起。主对话和事项详情从原卡答复，Telegram 发送前保存账号与问题回执，丢失消息 ID 后可从原通知恢复。一次性续跑保留工作区、进展、答复和附件引用。 | [回归测试](../test/rt-10-v3-worker-clarification.test.ts)、[真实 Pi 与浏览器证据](tasks/rt-10-v3-worker-clarification.md#候选证据)、[Telegram 回执恢复](tasks/rt-10-v3-worker-clarification.md#telegram-投递回执恢复) | 真实 Telegram 手机验收。上传文本读取见 RT-06。 |

---

## 2. 异构执行器与私有隔离（Executors & Isolation）

| Feature ID | 能力模块 | 状态 | 权威实现与当前状态 | 自动化证据 | 下一缺口 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `EX-01` | `~/.pegas/executors/<id>/` 按项目私有态隔离 | `Hardened` | Pi RPC 使用私有 `--agent-dir` 与 `--session-dir`，按项目隔离到 `~/.pegas/executors/pi/project-<projectId>`。无归属的任务使用 `standalone`，各事项拥有独立会话 | `test/pi-rpc-adapter.test.ts`、`test/architecture-guard.test.ts` | 设置页按项目显示私有目录和缓存状态 |
| `EX-02` | Pi RPC 执行与项目隔离 | `Usable` | `server/src/index.ts` 在生产只注册 Pi，`llm-binding.ts` 与 `pi-model.ts` 支持 `openai-chat`、`openai-responses`、`anthropic`、`gemini` 多协议及经安全校验的自定义请求头透传。`pi-rpc-adapter.ts` 使用可重置空闲心跳超时，实时透传经流式边界脱敏的 `text_delta`（保护多 token 鉴权头与多行 PEM 私钥）与即时 `tool_start`。交付、继续和恢复经 `pi-rpc-adapter.ts`、RunManager 与 SQLite。安装包使用版本校验后的包内 Pi（`>= 1.7.0` 1.x）。启动失败记录在当前事项，旧执行器选项不能改写当前 Run。项目与全局运行设置的默认执行器在保存和读取时统一使用 Pi。 | `test/ex-02-pi-only-runtime.test.ts`、`test/ex-02-pi-project-form.test.ts`、`test/pi-rpc-adapter.test.ts`、`test/gw-04-v3-bridge-lifecycle.test.ts`、[流式与多协议](tasks/ex-02-v3-streaming-and-multi-protocol.md)、[项目与全局默认](tasks/ex-02-pi-project-default.md)、[任务单](tasks/ex-02-single-pi-runtime.md) | 原生 Windows 安装包验证 |
| `EX-03` | builtin 原生轻量兜底执行器 | 已退役 | 移除 builtin 执行器、工具循环和专用风控适配器。Pi 以当轮授权工具注册、构建提示与 Context 快照。Pi 交付按 RPC 结构提取助手正文，工具轨迹使用 Pegas 回执。 | [退役与验证](tasks/ex-03-retire-builtin.md)、`test/pi-rpc-probe.test.ts`、`test/rt-06-v3-worker-attachment-read.test.ts`、`test/architecture-guard.test.ts` | 旧 CLI 适配器与门控已分别由 EX-06 和 AO-05 退役。 |
| `EX-04` | 执行器健康检查与自动 `PATH` 探测 | `Usable` | 自动补齐 nvm Node `bin`、`~/.local/bin`、Homebrew 路径 | `test/pi-rpc-adapter.test.ts` | 设置页增加「重新探测」按钮与版本展示 |
| `EX-05` | 单引擎界面保留权限、模型渠道和 Pi 诊断 | `Usable` | `ComposerBar.tsx` 快捷菜单只设置权限档位。偏好设置「模型与运行状态」保留模型渠道与连接测试，并只读显示 Pi 健康检查及其诊断。对话与收件箱使用普通恢复动作 | [单引擎界面](tasks/ex-05-single-engine-ui.md)、`test/ex-05-single-engine-ui.test.ts`、`test/ao-05-v3-composer-policy.test.ts`、`test/inbox-and-tasks-alignment.test.ts`、`test/task-watchdog.test.ts` | 随 Phase 2 全量验收桌面发行包 |
| `EX-06` | 旧 CLI 执行链路 | 已退役 | DSH、Claude Code、Codex 与 Pi JSON 的启动、解析和交付恢复已删除。Pi RPC 保留私有会话、模型绑定和项目交付，RunManager 校验并登记明确声明的 Git 根目录 | [退役与验证](tasks/ex-06-retire-cli-adapters.md)、`test/pi-rpc-adapter.test.ts`、`test/project-artifacts.test.ts`、`test/architecture-guard.test.ts` | 随模块 0 完成干净切库验收 |
| `EX-07` | Team 模式与 Team Bus MCP | 已退役 | 首词 `/team` 明确提示退役。Team Bus HTTP 与输入框入口已删除。历史 Task 和 Run 的 `executionMode` 按原数据读取，新建事项和 Run 使用普通模式。 | `test/router-dispatch.test.ts`、`test/rt-07-v3-routing.test.ts`、[Team 退役](tasks/ex-07-retire-team.md) | V3 干净建库后清理历史模式字段 |
| `EX-08` | V3 隔离项目检查与交付凭证 | `Usable` | `project-checks.ts` 在可写 Run 交付前使用用户配置的固定镜像检查受管 Git 工作区的副本。受管工作区与基线一致的只读 Run 可直接交付分析结果。额外检查按当前权限自动执行或使用一次性审批续跑。源码只读挂载，容器产物写入有容量上限的临时盘。失败本轮可展开脱敏输出并审阅 Diff。取消等待容器停止，后台按 SQLite 清理记录重试。 | `test/ex-08-project-checks.test.ts`、`test/turn-aggregator.test.ts`、[真实 Pi、容器及浏览器证据](tasks/ex-08-v3-isolated-project-checks.md#候选验证)、[只读交付](tasks/ex-08-v3-read-only-delivery.md)、[项目命令审批](tasks/ex-08-v3-project-commands.md#审批复验) | 继续验收 AC-4.1 的外部动作门控和桌面 AC-5.2 |
| `EX-09` | V3 Skill 热加载与对话沉淀 | `Usable` | 当前 Run 的受管快照经 Pi 原生目录按需读取。个人事项可提议创建或修改全局 Skill，复用审批预览和一次性票据。项目事项保留快照读取。 | `test/ex-09-v3-skill-lifecycle.test.ts`、[个人提案边界](tasks/ex-09-personal-skill-proposals.md)、[真实 Pi、模型与 HTTP 联测](tasks/ex-09-v3-skill-lifecycle.md#候选证据) | 桌面与手机跨端审批，以及不同模型的 Skill 选择验证 |

---

## 3. 记忆系统与上下文透明（Memory & Context Inspector）

| Feature ID | 能力模块 | 状态 | 权威实现与当前状态 | 自动化证据 | 下一缺口 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `MEM-01` | L1 `manual.md`（人写只读）+ L2 `pinned.md`（原子重渲染） | `Hardened` | `server/src/domain/memory-service.ts` 使用 `fs.rename` 原子替换 | `test/memory-and-fts.test.ts` | 设置页支持直接预览/编辑 `manual.md` |
| `MEM-02` | Pi 按需回忆与候选记忆确认 | `Usable` | 当前 Run 经 Local Bridge 检索已生效的个人及本项目记忆、同项目交付摘要。候选来源由服务端登记并校验。用户在「记忆与项目」确认后启用。外部观察按需召回，交给模型前持久化事项污点。 | [任务单](tasks/mem-02-v3-worker-memory.md)、`test/mem-02-v3-worker-memory.test.ts`、`test/mem-02-memory-ingress.test.ts` | 用日常项目和模型验证召回质量。 |
| `MEM-03` | Tombstone 墓碑防复活 + FTS5 短词降级检索 | `Hardened` | 删除写 Tombstone、`< 3` 字中文自动降级 `LIKE` | `test/memory-and-fts.test.ts`、`test/m3-briefing-usage-search.test.ts` | — |
| `MEM-04` | 5 段可展开 Context Inspector 与项目 `AGENTS.md` 级联加载 | `Usable` | `server/src/domain/context-assembler.ts` + `server/src/domain/project-instructions.ts` 支持主工作区至当前子目录的 `AGENTS.override.md` / `AGENTS.md` / `CLAUDE.md` 有界只读级联注入（32 KiB 上限、脱敏、防软链接与 UTF-8 码点安全截断），并在 `workspace-tools.ts` 实施 L1 写保护；前端提供 5 段堆叠条与原文明细 | `test/context-assembler.test.ts`、`test/project-instructions.test.ts`、[任务单](tasks/mem-04-v3-project-agents-md.md) | 同步展示外部 CLI 实际下发的系统/任务上下文 |
| `MEM-05` | 时效记忆（`until` / `expires_at`）与过期自动归档 | `Usable` | V3 `001_v3_initial.sql`、`parseMemoryUntil`、`MemoryRepository.archiveExpired` + 双重时间门禁、`MemoryService.sweepExpiredAndRefresh`、`SingleProcessScheduler` / 启动清扫、`/v1/memories` 写入、确认与读取已接线 | `test/memory-and-fts.test.ts`、`test/storage-and-migrations.test.ts` | Web 设置页补充时效记忆日期选择器与 `archived` 历史视图切换 |

---

## 4. 大模型接入、用量与安全（LLM Gateway, Usage & Privacy）

| Feature ID | 能力模块 | 状态 | 权威实现与当前状态 | 自动化证据 | 下一缺口 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `GW-01` | 四协议统一客户端（`openai-chat` / `openai-responses` / `anthropic` / `gemini`） | `Usable` | 支持 Magpie 一键预设、草稿直测连通性、实时拉取 `/models` | `test/llm-multi-protocol.test.ts` | — |
| `GW-02` | 阶梯计费、工具步数预算与人工续跑 | `Usable` | `budget-guard.ts`、`worker-step-budget.ts` 和 `worker-budget-continuation.ts` 已接入 Worker 主链路。单轮默认 200 次，第 180 次请求汇报，触顶保存断点并同步写入 urgent Outbox，由 Web 决策接受部分交付（继承原通道并写 Outbox）、缩小范围或追加步数；`reopen` 拦截 `waiting_continue` 并在重跑运行中任务前先中止旧进程。滚动费用查询复用 SQLite 预编译语句，按每次的精确截止时间读取账本。 | `test/gw-02-spend-cache.test.ts` | 统一外部 CLI 的实时汇报与 Token 用量上报 |
| `GW-03` | 规则驱动的出站脱敏 | Hardened | `PrivacyMasker` 与 `SessionPrivacyRedactor` 处理已知敏感模式。覆盖 Worker 上下文和快照、CLI 提示、实时插话与审批备注、模型调用及 Telegram 出站摘要。主对话显式闲聊与自动路由在历史裁剪前脱敏，模型失败写入本地提示。 | `test/gw-03-context-privacy.test.ts`、[主对话回归](tasks/gw-03-v3-chat-privacy.md) | 验证真实通道行为并扩展规则可见性 |
| `GW-04` | 受管 MCP 工具发现、调用与审批 | `Partial` | V3 Worker 经 Local Bridge 使用已登记的只读工具，并为已登记的通用写工具申请一次性审批。受管续跑派发确切操作，保存回执和污点。结果未知时从事项详情核对。外部连接按需建立，默认空闲十分钟回收。新调用等待旧连接清理后复验权限并重连，单端点故障独立降级。 | `test/gw-04-v3-external-mcp.test.ts`、`test/gw-04-v3-external-write.test.ts`、[外部写审批](tasks/gw-04-v3-external-mcp.md#一次性外部写审批)、[真实启动与回收](tasks/gw-04-v3-bridge-lifecycle.md#验证证据) | OAuth、真实 Telegram 和桌面执行端急停联验 |
| `GW-05` | V3 图片附件与 Telegram 发图 | `Partial` | [图片封存](../server/src/domain/uploaded-attachments.ts)、[Telegram 接入](../server/src/channels/telegram/routing.ts)、[Pi 视觉会话](../server/src/executor/adapters/pi-rpc-adapter.ts)。用户开启当前模型的读图能力后，Worker 通过已授权附件读取 PNG 或 JPEG。 | [封存与失败重试](../test/rt-06-v3-worker-attachment-read.test.ts)、[Telegram 澄清](../test/ops-01-v3-telegram-approval.test.ts)、[候选证据](tasks/gw-05-v3-image-attachments.md#候选证据) | 所有者手机与日常视觉模型实测。 |
| `GW-06` | V3 Playwright 网页读取与审批提交 | `Partial` | 已登记 profile 可经 Local Bridge 读取页面（支持 `gzip`/`deflate`/`br` 压缩响应与 `1 MiB` 解压容量上限防 zip-bomb），并用 Pegas 登录资料为已登记的 HTML 表单申请一次性提交。批准绑定账号、目标与完整字段。登录窗口、后台读取和提交共用 SQLite 租约，确认 Chromium 进程组退出才交接。Chromium 保持会话 Cookie，Worker 从断网的空白页启动。macOS 系统钥匙串和真实站点登录交接已验收。 | `test/gw-06-v3-playwright-browser.test.ts`、`test/gw-06-v3-browser-profile.test.ts`、`test/gw-06-v3-browser-submit.test.ts`；[运行证据](tasks/gw-06-v3-playwright-browser.md)、[会话交接](tasks/gw-06-v3-session-cookie-handoff.md)、[压缩响应与防线](tasks/gw-06-v3-compressed-fetch.md) | 桌面分发和系统兼容、动态页面、系统快捷键急停 |
| `GW-07` | V3 macOS 原生窗口观察与受控无障碍操作 | `Partial` | `CuaService` 使用独占租约、签名驱动专用 daemon 和精确应用授权。macOS 本地安装包使用自身携带的驱动。观察已打开的应用窗口。显式开启 `calculatorButtons` 或 `allowActions` 后，指定 Run 可按系统计算器按钮或已授权应用的受控无障碍控件（`perform_action`），并在同窗口再次观察核验后释放待核对锁。Pi 目录优先列出专用工具与 Playwright。应用或窗口查询失败时保留可操作提示。子进程组在启动前登记。合法观察按请求顺序等待，并在旧租约释放后复验授权。 | `test/gw-07-v3-cua-driver.test.ts`、`test/gw-07-cua-general-actions.test.ts`、`test/gw-04-v3-bridge-lifecycle.test.ts`、[候选证据](tasks/gw-07-v3-cua-driver.md#候选证据)、[通用动作闭环](tasks/gw-07-v3-cua-general-actions.md) | 真实 TCC 授权、后台按钮回读、系统快捷键急停、输入区和托盘的占用与停止状态 |

---

## 5. Web UI/UX 与交互体验

| Feature ID | 能力模块 | 状态 | 权威实现与当前状态 | 自动化证据 | 下一缺口 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `UI-01` | 消息归属、进展与交付的视觉层级 | Partial | `ConversationFeedItem` 与 `ConversationMessageCards` 区分用户消息、路由、进展和交付。阶段汇报与工具轨迹采用中性边框，保留明确状态。 | `test/conversation-feed.test.ts`、[卡片浏览器验收](tasks/ui-12-v280-card-hierarchy.md) | 补齐主要异常、窄屏与键盘路径的端到端视觉回归 |
| `UI-02` | 权限审批与提醒入口 | Usable | `LiveActionTray`、聚焦现状条、收件箱与后台胶囊共用按 `approvalId` 提交的决策。展示明确影响，旧或失效请求按服务端状态刷新。 | `test/p2-frontend-state.test.ts`、`test/ao-09-approval-lock.test.ts` | 验证真实跨端同时查看和处理同一审批 |
| `UI-03` | 主对话活动任务与单次定向入口 | Usable | 从事项卡选择插话，仅在选中事项时显示本次发送的定向条。任务列表负责筛选与归档。 | `test/ui-12-v3-composer-continuity.test.ts`、[旧活动条退役](tasks/ui-03-retire-active-task-dock.md)、[V3 首页](tasks/ui-12-v3-conversation-home.md) | AC-5.1 实体中文输入法与 Telegram 验收 |
| `UI-04` | 后台胶囊与实时汇报 | Usable | `DynamicCapsule` 汇总连接状态、活跃事项和待处理数量，展开可进入对应事项、处理审批及预算暂停。 | `test/client-notifications-and-watchdog-card.test.ts`、`test/task-watchdog.test.ts` | 补充后台胶囊端到端交互回归 |
| `UI-05` | 输入框、乐观反馈与 IME 防误触 | Partial | `ComposerBar` 使用多行输入，发送时清空草稿并由 `ConversationPage` 显示乐观消息，失败保留带原始目标的重试入口。主输入框和聚焦输入框处理输入法组合态。 | `test/lesson-guard.test.ts`、`pnpm build` | 补齐真实 IME、附件失败和长线程下的浏览器回归 |
| `UI-06` | 事项归档与筛选 | Usable | `useArchivedTasks` 和 `POST /v1/tasks/:id/archive` 管理服务端 UI 归档与浏览器旧偏好迁移，任务库提供归档回访。显式恢复优先于旧偏好。 | `test/v5-server-e2e.test.ts`、`test/inbox-and-tasks-alignment.test.ts`、`test/p2-frontend-state.test.ts` | 补充跨端归档同步场景 |
| `UI-07` | 长内容折叠、单卡快捷重跑与同任务多轮折叠 | `Usable` | `conversation-delivery.ts` 将首次和重跑的完整 Worker 结果发布回发起任务的对话，按 Run 去重并拒绝旧轮完成事件。支持折叠预览、直接「重跑」与「带要求重跑」，在档案保留历史各轮 | `test/conversation-delivery.test.ts`、`test/pi-rpc-adapter.test.ts`、`web/src/` 类型检查 | 细化卡片间距、渐变遮罩与排版呼吸感 |
| `UI-08` | 工作台视觉体系、事项档案、Git Diff 与项目产物 | `Usable` | Tactile Studio 设计令牌与三档主题（生产页面通过同源 `theme-init.js` 在挂载前应用保存的配色）、侧栏和后台胶囊、`DecisionCard`、任务列表、单事档案、`RunPlanCard`、工具轨迹、证据 Lightbox、检索与偏好设置已接入实时 API/SSE。任务库选择标记与列表重排、后台胶囊浮层采用连续过渡并适配减少动态效果偏好。`ConversationRunCards.tsx` 消费 `task-repo.ts` 从 Run 表生成的启动回执与失败记录，最新失败可人工重跑；`git-diff-collector.ts` + `RunManager` 在交付时自动采集当前仓库及外部新建 worktree 的 Git Diff 落盘为 `diff` 产物，经 `/v1/tasks/:id` 供 `TaskArchiveModal` 真实渲染；`project-artifacts.ts`、RunManager 和任务 API 登记明确声明的独立项目，产物页支持历史补登记和 Git 提交卡片 | [V3 图谱退役](tasks/ui-08-retire-causal-maps.md)、`test/ui-08-desktop-theme-bootstrap.test.ts`、`test/ui-tool-and-artifact-contracts.test.ts`、`test/project-artifacts.test.ts`、`test/git-diff-artifacts.test.ts`、`test/worker-run-feedback.test.ts`、`test/architecture-guard.test.ts`、`pnpm --filter @pegas/web build` | 接入 RT-09 后补齐跨续跑 Diff；持续补齐截图、录屏和文档 Diff；减少动态效果设置变更后需刷新 |
| `UI-09` | 单事 Run 谱系、交付与历史消息回查 | `Usable` | `001_v3_initial.sql` 中的 Run 谱系保存父 Run、触发方式与指令。`POST /v1/tasks/:id/reopen` 支持兄弟重跑与父子返工，审批续跑保留父子归属。旧模式交付卡可原地翻轮，V3 主对话按 Run 显示短回执，完整档案通过 `ArchiveHistoryView` 展示 Run 谱系。已发送消息只读，既有版本仍可翻看。 | [编辑重发退役](tasks/ui-09-retire-message-edit.md)、`test/run-lineage-and-edit.test.ts`、`test/ui-12-delivery-receipts.test.ts`、`test/rt-07-delivery-acceptance.test.ts` | 后续补充多轮交付产物 Diff 对比视图 |
| `UI-10` | Codex 风格单事动态过程流与结束后整体折叠 | `Usable` | `run_progress_note` SSE + `run_audit_entries`（`progress_note`）按序记录中间汇报，`publishWorkerDelivery` 落库 `durationMs`/`toolCount`；前端 `RunActivityStream` 在执行中交替展示折叠工具批次与中间汇报，结束后整体折叠为「用时 · 工具调用数」单行并在下方干净呈现最终交付 | `test/run-activity-stream.test.ts`、`test/conversation-feed.test.ts`、`pnpm --filter @pegas/web build` | 后续支持在展开的批次内按工具类型快速筛选 |
| `UI-11` | 统一异步收件箱（Inbox Zero 分流 + 按 Task 聚合 + 左列表右详情 + 简报收敛） | `Usable` | V3 初始 schema 的 `outbox_messages` 持久化 `read_at`/`archived_at`，`routes-inbox.ts` 暴露 `GET /v1/inbox` 与 `POST /v1/inbox/state`；前端 `InboxPage`（`inbox-model.ts`）以左列表 + 右详情整合「待处理 / 未读动态 / 每日简报 / 历史归档」，按 `taskId` 聚合折叠通知并支持已读、归档、类型过滤与检索；左侧 5 项主导航将「收件箱」置于第 2 位（带待处理/未读角标）并收敛原「简报」页，顶部 `DynamicCapsule` 提供「进入收件箱」快捷入口；收件箱交付支持 GFM 表格及绑定交付 Run 的已引用文本文件预览 | `test/inbox-delivery-file.test.ts`、`test/inbox-markdown.test.ts`、`test/inbox-and-migration.test.ts`、`test/storage-and-migrations.test.ts`、`pnpm --filter @pegas/web build` | 后续支持键盘快捷键（`j/k/e`）快速批量 Triage |
| `UI-12` | 统一对话、事项聚焦与跟进 | Partial | 主对话与事项详情读取同一权威时间线。V3 对话内联当前审批，同一 Run 告警原位更新，交付短回执定位原报告。回执丢失时按原消息、附件与目标重试。主对话和事项共用组合输入校验，事项回执保留后续草稿和主动打开新事项的入口。事项首屏显示当前轮次、指令、审批、进度、检查及 Diff 入口。较早轮次按批展开，当前或上一份交付按实际事件定位。冻结 Diff 按产物读取，收起时显示操作和已知文件名。 | `test/ui-12-delivery-lookup.test.ts`、`test/ui-12-delivery-receipts.test.ts`、[V3 首页](tasks/ui-12-v3-conversation-home.md)、[中文输入与回执](tasks/ui-12-v3-conversation-home.md#中文组合输入与迟到回执)、[实际桌面验收记录](tasks/ui-12-v3-focus-deliveries.md)、[长历史复验](tasks/ui-12-v3-long-history.md)、[补丁按需读取](tasks/ui-12-v3-lazy-diffs.md)、[最小窗口复验](tasks/ui-12-v3-approval-first-screen.md)、[Diff 入口复验](tasks/ui-12-v3-diff-summary.md) | 实体中文输入法、真实 Telegram 待验收 |
| `UI-13` | V6.0 三栏主对话收敛、右侧单组件抽屉与 Yakul 全端形象（`v2.9.0`） | `Usable` | 物理移除 V5 独立 `InboxPage`/`TasksPage`/`BriefingPage`/`InboxDetailPane`/`inbox-model`，主对话常驻居中并内嵌 `DailyBriefingCard` 与 `OutboxRemindersCard`；`StudioLeftRail`（`244px`）收敛为正交 `任务 \| 定时` 分栏（8 状态 + 近 7 天回顾 + `RailSchedulesTab` 防重提交），底部集成 `CapabilitiesModal`、`PreferencesModal` 与默认隐藏的 `LiveLogTicker`；`TaskFocusView` 升级为三标签页右侧抽屉（`实时现场`/`产出与 Diff`/`Context 与详情`，单行图标顶栏并与顶栏右侧 `PanelRight` 对称折叠/展开，`< 1280px` 自动收起左栏防挤压）；补齐 `.t-xs` 与缺失 CSS 变量，主对话交付回执采用卡片化双行布局并剥离 Markdown 源码；`ComposerProjectPill` 保留 `/` 控制命令原文；`DynamicCapsule` 支持单任务停止与 CUA 红态；Web 与 Desktop 全端替换为 Yakul 图标与自适应 `PegasAvatar` | [UI-13 任务单](tasks/ui-13-v6-shell-and-yakul.md)、[UI-13 真机布局修复单](tasks/ui-13-v6-layout-and-tokens.md)、`test/ui-13-v6-shell-and-yakul.test.ts`、`test/inbox-and-tasks-alignment.test.ts`、`test/ui-12-delivery-receipts.test.ts`、`pnpm ratchets:check`、Chromium 交互复测 | 后端 5 项增量由 V6.1（PR #37）承接；macOS 打包实机托盘图标待本机复核 |
| `UI-14` | V6.1 五项后端增量（全局日志 SSE、`AGENTS.md` 分段、`manual.md` 编辑、定时 `until` 与熔断、CDP 评估） | `Usable` | `SseHub` + `GET /v1/ops/logs`（带 `bootId`）与前端 `(epoch, serverSeq)` 合并去重；`ContextAssembler` 独立计量 `projectInstructions` 且零重算；`MemoryService` + `GET/PUT /v1/memory/manual` 原子写入与 SHA-256 `409` 冲突检测 + `ManualMemoryEditor`；`POST /v1/schedules`（`cron + until`）与 `RunManager`/`OpsRepository` 按 `taskId` 和 `recordedOccurrences` 隔离旧周期重跑的 3 次连续失败熔断；`docs/browser-cdp-handoff-eval.md` 定稿评估 | [UI-14 任务单](tasks/ui-14-v6-1-backend-increments.md)、`test/v6-1-backend-increments.test.ts`、`test/rt-10-v3-worker-clarification.test.ts`、`test/durable-scheduler.test.ts`、`pnpm check` | 无阻塞缺口 |

---

## 6. 外部通道、运维与工程治理（Channels, Ops & Governance）

| Feature ID | 能力模块 | 状态 | 权威实现与当前状态 | 自动化证据 | 下一缺口 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `OPS-01` | Telegram Bot 双向通道与 V3 所有者审批 | `Usable` | `TelegramBotChannel` 负责轮询、通知与交付。V3 文件及 Skill 审批可通过所有者私聊按钮核对、批准或中止；`sendNotice` 与 `sendReview` 在 `sendMessage` 时直接附带 Inline Keyboard（`installed: true`），避免 2 秒二次编辑延迟。服务端复用审批摘要和一次性续跑，旧按钮按持久绑定清除。发送响应丢失时沿用上层投递恢复。设置页测试增加配置加载门控、20 秒超时和安全错误提示，禁止隐式重发及重定向；新增 `test/telegram-test-feedback.test.ts` 与 `test/telegram-test-client.test.ts`（新增 11/11 通过；完整门禁受桌面依赖限制），见[测试消息修复](tasks/ops-01-telegram-test-feedback.md)。 | `test/m2-telegram-and-ops.test.ts`、`test/ops-01-v3-telegram-approval.test.ts`、[隔离 Bot 联测](tasks/ops-01-v3-telegram-approval.md#候选证据)、[响应丢失复验](tasks/ops-01-v3-telegram-ambiguous-send.md)、[直出审批按钮](tasks/ops-01-v3-telegram-single-card-approval.md) | 真实所有者手机验收 AC-5.5，Telegram 图片导入和长连接观测 |
| `OPS-02` | 每日简报（Daily Briefing）与单进程调度器 | `Usable` | `scheduler.ts` 支持 ISO 一次性和带时区 cron。启用 Telegram 简报时，同事务保存 Outbox 与下次时间 | `test/durable-scheduler.test.ts`、`test/m3-briefing-usage-search.test.ts` | — |
| `OPS-03` | 候选升级、SQLite 备份和回滚 | Usable | `scripts/pegas-upgrade.mjs` 构建候选并装入冻结生产依赖。旧进程排空退出并确认独占数据目录后备份，按发布 ID、进程身份和已选 V3 运行模式验证候选。激活证明持久确认后才放行写入，激活前失败按条件回滚。见[运行手册](upgrade-and-rollback.md)。 | `test/ops-03-upgrade-recovery.test.ts`、`test/ops-03-drain.test.ts` | 补齐一体化独立 Supervisor 和持续健康观察（ENG-04） |
| `OPS-04` | 开发流程与文档治理 | Usable | `AGENTS.md` 约束独立 worktree 和验收，`docs/tasks/` 收录交付任务单。[文档导航](index.md)连接运行架构、实现状态、交互设计与版本交付。 | `test/lesson-guard.test.ts`、`test/architecture-guard.test.ts` | 随实际交付更新工作流与文档 |
| `ENG-01` | V3 建库、显式重置、启动冒烟与构建产物 | `Usable` | `001_v3_initial.sql` 是当前数据库权威定义，普通启动确认谱系，旧库只能经本机显式重置。构建与候选升级校验 SQL 文件名及内容，合约与服务端重复编译清理已退役产物。 | [干净建库](tasks/eng-01-v3-clean-schema.md)、[合约包重复构建](tasks/eng-01-clean-contracts-output.md)、`test/eng-01-v3-clean-schema.test.ts` | 安装包原生验证 |
| `ENG-02` | GitHub Actions CI 工作流 | Usable | Linux 门禁运行冻结安装、生产构建、类型检查与测试、棘轮和冒烟。Windows 门禁执行未签名桌面打包和后端启动验证。 | `.github/workflows/ci.yml`、`test/dsk-04-windows-bridge.test.ts` | 签名安装校验与更完整的客户端覆盖 |
| `ENG-06` | 工程棘轮门禁（Ratchets）基线系统 | `Usable` | `scripts/checks/ratchets.mjs` 纯 Node 棘轮引擎 + `scripts/checks/ratchets/{no-explicit-any,no-ts-suppress,no-silent-catch,web-file-lines}.mjs` 与已冻结基线、`package.json` `ratchets:check` / `ratchets:tighten` 及 `scripts/checks/README.md` 已落地并接入主门禁。桌面主进程与 preload 纳入显式 any 和 TypeScript 禁检注释两条棘轮。显式 any 由既有 TypeScript 解析器识别。 | `test/eng-06-desktop-ratchets.test.ts` | 后续结合日常清理逐步执行 `pnpm ratchets:tighten` 归零 `no-silent-catch` 与 `web-file-lines` 历史存量 |

---

## 7. v2.3 Always-On 原语、文件化 Role Profile 与四层风控

| Feature ID | 能力模块 | 状态 | 权威实现与当前状态 | 自动化证据 | 下一缺口 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `AO-01` | Event Inbox / Outbox / Follow-up 持久化（Migration 003） | `Usable` | Scheduler 事务内入箱和推进，按发生键幂等建立 Task/Run，未启动队列跨重启恢复。V3 提醒经当前轮次的 L1 审批保存，到期直接投递已核对的文案。计划关闭与本地 Outbox 去重共用事务。Telegram 提案锁定原账户，换绑时保留本地收件箱投递。 | `test/ao-01-always-on-delivery.test.ts`、`test/ao-01-v3-durable-reminder.test.ts`、[V3 常驻提醒](tasks/ao-01-v3-durable-reminder.md)、[已批准延迟跟进](tasks/ao-01-worker-scheduled-followup.md) | 真实 Telegram 跨通道、外部投递对账 |
| `AO-02` | Park-and-Resume 跨执行器断点续传（`progress.md`） | `Usable` | 审批挂起写 `progress.md` 并释放 Worker 槽位；通过后自动拉起新 Run 注入断点 | `test/v23-always-on-and-security.test.ts` | 接入外部 CLI 原生 `--resume` 会话句柄 |
| `AO-03` | `Past Messages` 防重复播报注入 | `Usable` | `ContextAssembler` 自动读取最近已发送 Outbox 摘要注入任务上下文 | `test/v23-always-on-and-security.test.ts` | 增加前端 Outbox 历史查看面板 |
| `AO-04` | 文件化 Role Profile（`~/.pegas/profiles/*.md`） | `Usable` | 事项记录角色标识。Context 快照和 Pi 提示使用已脱敏的角色 Markdown，用户手册优先。实际权限由当前 Run 核验。 | [角色指引](tasks/ao-04-pi-role-guidance.md)、`test/pi-rpc-adapter.test.ts`、`test/v23-always-on-and-security.test.ts` | — |
| `AO-05` | V3 权限预设、事项污点与审批 | `Usable` | 事项和 Run 持久化权限上限与外部来源。Local Bridge 校验权限、路径与登记工具，提供 `list_dir` / `read_file` / `search_text` / `edit_file` / `create_file` / `delete_file` 受控文件能力（只读轮仅开放前三项，`create_file`/`delete_file` 禁止覆盖、符号链接、NUL 字节、敏感凭据、`manual.md` 及外部目录/污点直写）。非 Git 项目目录与单次任务临时授权目录（`workspaceMode: directory`）同样开放受控文件工具：只读直通，修改/新建/删除强制走 Park-and-Resume 审批卡，修改与删除前自动写入 `~/.pegas/snapshots/` 快照备份。macOS 的系统和用户 Library 目录不能取得工作区能力。外部观察在进入模型之前写入 SQLite，敏感操作绑定精确审批。V2 工具分类器、内存污点与专用契约已退役。 | [旧实现退役](tasks/ao-05-retire-v2-guard.md)、[macOS 工作区边界](tasks/ao-05-v3-macos-library-boundary.md)、[受控工作区文件工具](tasks/ao-05-v3-workspace-fs-tools.md)、[非 Git 与临时目录](tasks/ao-05-non-git-workspace.md)、`test/ao-05-workspace-fs-tools.test.ts`、`test/ao-05-non-git-workspace.test.ts`、`test/ao-05-v3-taint-recovery.test.ts`、`test/evo-02-bridge-isolation.test.ts`、`test/ao-09-v3-worker-approval.test.ts`、`test/evo-03-worker-resources.test.ts` | 按 V3 验收清单实测跨端和外部工具动作 |
| `AO-06` | 旧入站 HTTP MCP Hub（`/mcp/hub/:runId`） | `Retired` | HTTP 入口与旧工具分发已删除，Worker 经 GW-04 的 Local Bridge 使用受管工具。 | [GW-04 路由退役](tasks/gw-04-retire-http-mcp-hub.md)、`test/v23-always-on-and-security.test.ts`、`test/gw-04-v3-bridge-lifecycle.test.ts` | — |
| `AO-07` | Task Watchdog 运行态定期巡检、Router 汇报门控与实时生命体征 | `Usable` | 后端 `TaskWatchdog`（零 LLM 60s 探针 + `silent`/`ambient_update`/`escalate_stalled` 门控 + `POST /v1/tasks/:id/probe` + `GET /v1/ops/liveness` + SSE `run_liveness`）已与前端实时状态入口（顶部 `DynamicCapsule`、对话流 `RunPlanCard`/卡死恢复 `DecisionCard`、历史 `WatchdogNoticeCard`、`TaskArchiveModal` 实时探针与「立即巡检」按钮）以及 Desktop/浏览器系统通知（`notifications.ts` 接入 `usePegasSse`）端到端打通 | `test/task-watchdog.test.ts`、`test/ui-tool-and-artifact-contracts.test.ts`、`test/client-notifications-and-watchdog-card.test.ts` | 后续补充多执行器原生子进程树探针细化 |
| `AO-08` | Run 交付的确定性自检与脱敏用量回执 | `Usable` | `turn-checks.ts` 在交付时检查未处理的工具错误、步数近限和空交付。自检和含真实 `cacheHitRatio` 的脱敏用量写入交付元数据。未通过的自检另写入 Run 审计。人工评分界面、API 和运行时数据库依赖已退役。 | `test/turn-checks-and-receipt.test.ts`、`test/ui-12-delivery-receipts.test.ts`、`test/api-server-and-sse.test.ts`、[AO-08 任务单](tasks/ao-08-retire-run-feedback.md) | 模块 0 最终切库时移除历史评分表 |
| `AO-09` | 从审批卡核对具体修改，暂停当前 Worker 并在用户决定后续跑 | `Usable` | `/waiting`、`approval-lock.ts` 与 `routes-approvals.ts` 继续提供统一挂起队列和摘要校验。V3 文件编辑通过 Local Bridge 挂起，`workspace-approval.ts` 绑定续跑票据、执行与核对结果。同一审批卡提供批准、附理由拒绝和中止，SQLite 记录可在丢失 Session 或进度文件时恢复续跑上下文。启动发现挂起 Worker 仍活动时保留决定和续跑，暂停派发至桌面核验。 | `test/ao-09-approval-lock.test.ts`、`test/ao-09-v3-worker-approval.test.ts`、`test/ao-10-v3-emergency-stop.test.ts`、[挂起复验](tasks/ao-09-v3-worker-approval.md#phase-1-挂起复验) | 真实跨端验收 |
| `AO-10` | V3 全局急停与本机恢复队列 | `Partial` | 精确 `/stop`、控制 API 与桌面急停共用 SQLite 状态。已验证 Pi、受管 Chromium 和待运行队列的正常停机、重启暂停与本机恢复。桌面核验可补齐急停期间迟到的 Worker 组号，并通过私有连接关闭已验证归属的旧 CuaDriver。 | `test/ao-10-v3-emergency-stop.test.ts`、[旧驱动复核](tasks/ao-10-v3-cua-orphan-recovery.md) | 实际全局快捷键、原生 CUA daemon 停止、Windows 进程组与未知身份恢复 |

---

## 8. Electron 桌面端与旧书桌退役

| Feature ID | 能力模块 | 状态 | 权威实现与当前状态 | 自动化证据 | 下一缺口 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `DSK-01` | 旧书桌配置与快照持久化 | `Retired` | 配置与快照契约和仓库已删除。历史 SQLite 迁移沿用发布记录，启动仍核验当前审批并抑制陈旧通知。 | [书桌退役](tasks/dsk-01-retire-desk.md)、`test/ao-09-approval-lock.test.ts`、`test/architecture-guard.test.ts` | 历史表随 ENG-01 收口 |
| `DSK-02` | 旧书桌定时轮询与文件监听 | `Retired` | 书桌规则已停止执行，定时任务与提醒由独立调度器处理。 | [DSK-01 退役验收](tasks/dsk-01-retire-desk.md)、`test/v25-scheduling-and-evolution.test.ts` | — |
| `DSK-03` | 旧书桌巡检执行、导航与升格 | `Retired` | 巡检、升格入口和 Web 页面已删除。旧浏览记录回到主对话。 | [DSK-01 退役验收](tasks/dsk-01-retire-desk.md)、`test/dsk-04-task-location.test.ts`、`test/ao-09-approval-lock.test.ts` | — |
| `DSK-04` | Electron 桌面端与独立后端 | Usable | Electron 管理窗口、托盘、快捷键与本地后端子进程。后台托盘从后端读取运行中事项、当前待审批和 CUA 占用。本机窗口和审批订阅在后端就绪后启动，也可连接远程后端。桌面主进程在构建时内联共享契约，可脱离工作区加载。打包 Web 使用可跨启动复用的回环端口，preload 限制在受信主窗口。Windows 后端按数据目录绑定命名管道。macOS 和 Linux 的长数据目录通过私有短别名连接原位置的 socket，桌面控制使用子进程公布的地址。Web 和 Electron 共享事项深链。Electron 主进程独立订阅审批，明确失败时对仍待办的通知补发一次，系统唤醒或重新进入前台时可复核已失败待办。点击从可信来源重开事项及原审批，只读决定可在首屏核对。关闭优先于迟到加载。macOS 与 Windows V3 安装包共用经过摘要校验的 Pi 1.7.0 和包内 Node，启动兼容 Pi 1.7.0 及后续 1.x，Windows CI 在解包应用的 Node 模式下复用桌面启动的 Pi 选择与版本检查，并覆盖 RPC 交付。受管 Chromium 校验安装完成凭证。macOS 安装包含锁定版本的签名 CuaDriver。本机设置核验包内驱动与系统权限，由用户主动发起首次授权。开发桌面和独立服务兼容经校验的 CuaDriver 0.67.0 及后续 0.x。引导期间可手动复查，窗口回到前台时自动刷新。关闭原生引导后可直接继续使用设置。经核验的缺权限报告在当前事项提供检查入口。读取和点击时复查原角色与应用登记，关闭设置后焦点回到入口。 | `test/dsk-04-desktop-package.test.ts`、`test/dsk-04-cua-first-use-ui.test.ts`、[首次权限引导](tasks/dsk-04-cua-first-use.md)、[引导等待恢复](tasks/dsk-04-cua-guide-recovery.md)、[内置驱动](tasks/dsk-04-bundled-cua-driver.md)、[打包与版本兼容](tasks/dsk-04-v3-packaging-and-single-track.md)、`test/dsk-04-setup-doctor.test.ts`、`test/dsk-04-desktop-hardening.test.ts`、`test/dsk-04-approval-notifications.test.ts`、`test/dsk-04-windows-bridge.test.ts`、`test/dsk-04-task-location.test.ts`、`test/dsk-04-tray-activity.test.ts`、[桌面指南](desktop-client-guide.md)、[后台审批通知](tasks/dsk-04-v3-notification-deep-link.md#后台窗口复验)、[桌面浏览器分发](tasks/dsk-04-v3-bundled-browser.md)、[本机冷启动](tasks/dsk-04-v3-startup-readiness.md)、[长数据目录回归](tasks/dsk-04-v3-long-home.md) | macOS 和 Windows 系统通知实际点击、已在 Telegram 处理的旧通知、正式安装包签名、Windows 真实用户启动与系统急停、真实 TCC 授权和 CUA 执行验收 |

---

## 9. v2.5 调度与演化机制（Migration 005）

| Feature ID | 能力模块 | 状态 | 权威实现与当前状态 | 自动化证据 | 下一缺口 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| `EVO-01` | 按启用状态触发定时规则 | `Usable` | `OpsRepository` 与 `SingleProcessScheduler` 只派发已启用的 `auto` 计划。写入只接受 `off` 与 `auto`，历史观察模式按关闭读取。待消费事件在创建事项前复验，旧观察审计已退役。 | `test/v25-scheduling-and-evolution.test.ts`、`test/durable-scheduler.test.ts`、`test/ao-01-always-on-delivery.test.ts`、[退役任务单](tasks/evo-01-retire-observe-mode.md) | 最终切库时移除观察审计表与旧枚举值 |
| `EVO-02` | Worker 将跨范围插话退回主对话 | `Usable` | 「询问用户」工具的退回方式经 Local Bridge 校验当前轮与已确认送达的原插话。主对话出现一条持久回执并可打开来源事项。后续归属由用户重新发送时确定。 | `test/evo-02-v3-worker-handback.test.ts`、`test/ui-12-delivery-receipts.test.ts`、[任务单](tasks/evo-02-worker-handback.md) | — |
| `EVO-03` | 并发 Worker `3 + 1` 人类优先预留槽（`WorkerSlotScheduler`） | `Usable` | `slot-scheduler.ts` + `RunManager` 强制常规池与 `+1` 应急预留槽，暴露 `GET /v1/ops/slots`。端口成对申请可回滚，异步工作区初始化响应取消，失败时仅回滚干净的全新工作区。Pi RPC 候选按项目和事项隔离 Git 工作区、校验续跑归属，并按工作区创建基线生成可审阅 Diff。 | `test/evo-03-worker-resources.test.ts`、`test/git-diff-artifacts.test.ts`、`test/turn-aggregator.test.ts` | 受控工具接入后验收真实项目检查与桌面结果；在顶栏展示实时槽位占用条 |
| `EVO-04` | 工作角色模板加载与版本基线 | `Usable` | `RoleProfileLoader` 为 Worker 加载内置模板与用户覆写，并持久化 `.profile-bases.json`。已鉴权的角色 API 提供版本信息。V3 [偏好设置移除角色版本面板](tasks/evo-04-retire-profile-version-panel.md)。 | `test/v25-scheduling-and-evolution.test.ts`、`test/v23-always-on-and-security.test.ts`、`test/architecture-guard.test.ts` | — |
