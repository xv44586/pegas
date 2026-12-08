# Pegas 产品规格与运行架构（2.8.0）

本文记录 2.8.0 的领域与运行边界。能力状态见 [Feature Map](feature-map.md)，用户路径见 [V5 统一对话与单事聚焦](ui-ux-v5-unified-thread-architecture.md)，运行切换见[升级与回滚](upgrade-and-rollback.md)，专题入口见[文档导航](index.md)。下文标注为设计目标的内容用于保留演进方向。

设计参考包括 [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents)、[How we built Claude Code auto mode](https://www.anthropic.com/research/claude-code-auto-mode) 与 [yetone/magpie](https://github.com/yetone/magpie)。

# **1\. 产品定位、北极星与边界**

## **1.1 核心定位**

Pegas v2 是一个极简、克制的单用户常驻 Personal Agent（MVP 稳定自用后再向产品化演进）。用户通过统一对话入口表达意图，无需手动切换工作目录或管理 session；Pegas 通过事件驱动的休眠-唤醒循环（Event Inbox → Worker → Outbox），负责绑定项目与工作区、后台异步执行、按可配置权限与可逆性边界无人值守推进或挂起审批、交付可视觉检查的产物，并在必要时主动通知。

## **1.2 唯一真实检验标尺（北极星）**

所有里程碑以真实使用结果验收，不以 mock 测试数量作为完成标准：

1. **主力开发实战**：用 Pegas 端到端协助完成「智能玩具产品服务端」开发（支持并行任务、独立分支隔离、多仓只读联调、测试与 UI/接口视觉验收）。  
2. **日常个人事务**：稳定跑通高频个人事务——发视频链接下载整理入目录、发文章链接翻译分析写入指定目录、按需修改 Office 文档、粘贴报错截图排查，以及 Todo 提醒/定时触发/自主跟进。  
3. **自我迭代闭环**：将 Pegas 自身仓库登记为普通 Project，通过 Pegas 提出需求并完成开发验收，再经外部轻量升级脚本安全切换上线。

## **1.3 明确不做的事（Non-Goals）**

在北极星闭环跑通前，严格禁止引入以下复杂度：

* 普通事项通过单 Router 和隔离 Worker 执行。团队模式随 Phase 2 退役。
* 不做内嵌于主服务的复杂自修改发布平台与独立 Recovery HTTP API。  
* 不做 7 进程拆分（API/SSE、Inbox Worker、Outbox Dispatcher、Worker Pool、MCP Hub、Credential Proxy、Scheduler、Telegram Bot 全部收口进单一模块化主进程）。  
* 不做原生 iOS App、邮件双向网关、多 IM 并行适配（手机端首发只做 Telegram）。  
* 不做向量数据库、不做后台静默记忆蒸馏（不引入全自动 Dreaming，以每日简报整理卡 \+ 人工确认替代）。  
* 不做通用 HTTPS MITM 自签证书代理、不做重型第三方图形化插件商店与 1.6GB 本地 NLP 隐私打码模型（前端统一 Tailwind \+ Radix 基础组件，出站脱敏仅用微秒级正则）。

## **1.4 工程红线（吸取 v1 教训）**

* **单文件软上限**：业务代码单文件不超过 500 行，禁止再长出万行存储类或四千行页面组件。  
* **单一真相契约**：前后端共享 `packages/contracts`（Zod Schema），禁止手工拷贝类型与裸 `as T` 强转。  
* **事件订阅与状态恢复**。客户端订阅一条 SSE 流，按 Task 和事件类型更新前端。断线后通过服务端分页和详情接口回补。
* **零后端泄漏**：核心层与契约层仅使用泛化 `ExecutorId`（`string`），禁止出现具体执行器名称、协议常量或内部工具前缀；具体实现只在 Adapter 注册表声明。

# **2\. 核心领域模型与状态机**

## **2.1 两层核心抽象：Project \+ Task**

* **Project（长期主题容器）**：无"最终完成态"，仅手动归档。挂接物理工作目录（主仓 \+ 可选只读副仓）、分支合并策略、Worktree 初始化脚本、允许访问的外部连接清单、项目级权限策略覆盖与项目级隔离记忆。V3 项目保存与读取统一使用 Pi 执行器标识，旧客户端可继续提交原字段。
* **Task（一次可交付委托）**：一定有明确交付终点（哪怕跨越多天）。挂在某个 Project 下或作为独立杂务（`projectId = null`）。不存在"永不结束的长期 Task"。

## **2.2 核心领域契约**

[domain.ts](../packages/contracts/src/domain.ts)定义 API 和存储层共用的 Zod 契约，SQLite 迁移决定持久字段和兼容逻辑。

| 对象 | 职责 |
| :--- | :--- |
| `Project` | 可复用的工作区、执行器和项目配置。一条事项可以没有项目归属。 |
| `Task` | 一件可多轮协作的事。`activeRunId` 指向当前执行，`status` 表示执行或等待状态，`mergedAt` 记录验收标记。 |
| `Run` | 一次实际执行。保留执行器、工作目录、进程、状态和结果；`parentRunId` 和 `triggerKind` 描述谱系，`turnId` 供聚焦界面归组。 |
| `TimelineEvent` | 用户指令、路由、过程、审批和交付的持久记录，包含来源通道与可空的 Task、Run、Turn 归属。 |
| `ApprovalRequest` / `OutboxMessage` | 分别记录待决策操作和待处理通知。Outbox 的逐条已读与审批状态及 Task 执行状态独立。 |

`Task.status` 包含 `clarifying`、`queued`、`running`、`waiting_approval`、`waiting_continue`、`completed`、`failed` 和 `cancelled`。UI 归档单独持久化在 `ui_archived_at`，客户端迁移旧偏好时尊重已保存的显式恢复。

## **2.3 Run 状态、续跑与交付**

- 生产入口将 RunManager 的依赖按存储、执行、工作区和控制四组具名接入。测试夹具共用同一构造契约。
- Run 有独立的排队、运行、等待审批与终止状态。SQLite 条件更新认领新轮次，旧 Run 的晚到事件不能发布当前交付。普通失败保留失败记录，用户可以在对应轮次重试。
- 阻塞动作挂起前保存断点与会话信息，释放 Worker 槽位。审批和预算决策支持续跑时，写入新的 `resume_child` Run 和持久参数。只有当前挂起轮次能接受相应的决策。
- 重试、返工和审批续跑通过 Run 谱系区分。已发送消息保持只读，已有历史版本仍可回查。已验收事项从新指令派生关联事项。`mergedAt` 是应用验收标记，核验 Git 合并需要真实仓库信息。
- V3 的重名和目标冲突进入来源绑定的路由澄清。只读意图随原消息持久化，在确认归属后读取现有事项。显式执行仍以当前 Run 为准。聊天中的验收确认只读本轮交付，返回完成状态与摘要。历史客户端仍可通过原验收接口确认交付。
- 项目归属纠偏复用现有路由和项目改绑。运行中变更物理工作区的完整用户路径仍待验证，见 [UI-12](ui-ux-v5-unified-thread-architecture.md)。
- V3 候选的验收绑定事项详情所显示的成功交付 Run。SQLite 同一事务确认当前轮次、交付事件和待执行跟进，再保存首次 `mergedAt`。验收独立于 Git 合并。验收后原事项保留供回查，新执行要求创建关联的后续事项。
- V3 候选的 `/v1/messages` 将确定性命令与模型的聊天、新建、继续三种决策分开。状态和产物查询从事项回读。原消息、Task 和排队 Run 与稳定回执一起提交，生产入口重启后认领原 Run。澄清回复按原卡和已认证来源匹配，原文、上传引用、回复与任务归属在同一事务内确认。
- V3 插话先记为当前 Run 已接收。只有受信 Pi 扩展观察到该指令进入模型请求并得到有效模型回复，才按事件 ID 在 SQLite 记录应用。空白、纯思考或空流均不构成应用证据。退出后缺少证据的插话保留待确认。经 Pi 确认仍在队列且未向模型请求的指令转为追加。当前执行轮交付后，同轮追加与后续 Run 在同一事务中绑定，重启可恢复。仅重试失败原指令时，未执行的同轮追加随重试转移。明确换方向后，旧轮追加保留供用户处置。放弃跟进后，原插话的未知送达状态仍保留。

- V3 审批挂起时发送纠偏会保存与原指令、当前 Run 和来源绑定的确认卡。确认前原申请仍待审批。明确选择按新指令继续时，SQLite 原子作废原审批并创建同一事项的续跑。已确认目标和该轮附件引用可随后续审批恢复；可读次目录必须同时满足原 Run 绑定和当前项目配置。新方向的操作按策略重新申请。详见 [RT-09 验收](tasks/rt-09-v3-approval-redirect.md)。

- V3 Worker 澄清从已鉴权的 Local Bridge 进入。SQLite 同时落下当前 Run 的问题、原因、进展摘要和待发通知，将事项置为 `clarifying`。旧进程退出后才释放槽位。主对话、详情和原 Telegram 通知共用问题标识。Telegram 通知发送前保存账号与回执，发送响应丢失时从原私聊通知恢复关联。答复在同一事务写入原问题下的用户消息与唯一续跑。详见 [RT-10 验收](tasks/rt-10-v3-worker-clarification.md)。

- Worker 使用同一个定时工具申请一次提醒或关联后台跟进。跟进批准绑定原事项、项目工作区、指令与时间。到期创建独立关联事项，派发前复验原目录和权限，源交付的外部污点随上下文保留。不同 Telegram 账户无法查看或取消已绑定事项。待触发计划在 `/waiting` 可查询和取消。[延迟跟进](tasks/ao-01-worker-scheduled-followup.md)

### V7 交付操作与会话窗口

- V3 受管 Git Run 派发前保存工作区身份、基线提交与已有改动，成功收尾后固定每个改动的前后镜像。审批续跑继承同源基线。文件内容、Git 类型与普通文件权限用于比对。SQLite 保存按 Run 与清单摘要绑定的恢复日志，独立的工作区锁覆盖本机撤销与发布。在途撤销重试先核对现场并补偿，无法确认的文件留给人工复核。历史 Diff 继续从原补丁读取。
- 草稿 PR 通过本机已登录的 gh 访问 GitHub origin。确认页列出目标和路径；服务端核验远端基线中对应文件，上传确认过的镜像，创建交付分支与草稿 PR。回执保存远端提交与 PR URL，超时后按原分支查询。工作区和源分支的 Git 引用保持独立。
- Context 压缩将摘要写入事项的 `progress.md`，冻结检查点及时间边界。活跃 Pi 在下一次构造模型消息时保留任务指令、当前工具交换与受管插话，旧轮续跑从检查点打开新会话。SQLite 时间线和 Pi 的原会话历史继续可查。诊断按指定 Run 读取已冻结的 Prompt、工具审计和失败原因，返回前统一脱敏。
- 方案请求与新事项在同一事务登记只读约束。每次派发按服务端约束配置 Bridge、Pi 工具和项目检查；外部 MCP 在方案阶段关闭。结构化方案随交付保存摘要。显式实施重新检查当前权限、交付及摘要，事务性认领一个持久队列 Run，并记录来源。详见 [V7 交付任务单](tasks/ui-16-v7-harness.md)。

## **2.4 统一事件流、双向附件与产物**

用户消息、进度、失败与交付类型由 [TimelineEventKindSchema](../packages/contracts/src/domain.ts) 定义。审批动作、附件方向和产物类型使用同一文件的 Zod 契约。文件和产物载荷留在受管目录，时间线保存归属与展示所需的引用。

* **项目引用（`project`）**：Pi Worker 在交付正文末附上 `pegas-project-artifacts` JSON 数组。RunManager 只核验本轮工作目录或显式授权目录内的真实 Git 根目录，并在成功交付事务中登记。任务完成后，认证用户可经 `POST /v1/tasks/:id/artifacts/project` 补登记本机 Git 根目录。卡片显示目录和登记时核验的分支、提交及来源。历史登记的提交按补登记时点记录。项目引用只读取 Git 元数据，与自动 Diff、工作区绑定和写权限独立。SQLite 用可空 `project_json` 保存元数据，原有记录仍可读。

* **交付文件与本地图片预览（UI-11）**：通过认证 API 读取成功 Run 的交付正文明确引用的受管本地文本与图片文件（`.png` / `.jpg` / `.jpeg` / `.webp` / `.gif` 与 `.svg`）。可预览的路径限于 Run 工作目录，经真实路径再次校验；Pegas 数据根仅允许传统的顶层文件（不含 `.json`）和当前 Run 的受管 worktree 内文件。文本限 1 MiB（`text/plain; charset=utf-8`）、位图限 10 MiB（魔数校验）、SVG 限 2 MiB（内容校验拦截 `<!DOCTYPE>`/`<!ENTITY>`、脚本/事件/危险 URI 与外链 URL，并附带 `Content-Security-Policy: sandbox; default-src 'none'` 与 `Content-Disposition: attachment`），禁止读取隐藏文件、越界链接及非普通文件。前端 Markdown 使用 GFM，表格可横向滚动，关闭原始 HTML，继续禁止远程外链与 `data:`/`javascript:` 图片，仅对当前交付绑定的本地图片通过认证请求渲染（位图使用即时释放的 `blob:` URL，SVG 强制转为 `data:image/svg+xml;base64,...` 放进隔离 `<img>`，并支持 Lightbox 放大查看）。

# **3\. 跨进程 ExecutorAdapter 与 Local Bridge 协议**

Pegas 服务进程只使用独立 Pi RPC 子进程执行事项。Worker 工具请求经 Local Bridge 鉴权，传输使用 Unix socket 或 Windows 命名管道。已登记的外部 MCP 服务支持 stdio 与 Streamable HTTP 出站连接。

## **3.1 跨进程边界协议**

Local Bridge 的项目读取按签发范围授权，纠偏和写操作只接受 SQLite 中仍持有事项的运行轮次。切换轮次时保留未消费的纠偏。Worker 可从当前轮已确认送达的用户插话引用发起退回。主对话显示来源事项及重新发送指引，用户下一次发送时决定指令归属。

1. **Local Bridge 与单实例占用**。macOS 和 Linux 在数据目录内使用 `run-bridge.sock`。路径超过 Unix 地址字节上限时，通过当前用户私有临时目录内的短别名到达同一文件。验证目录所有者、权限及别名目标后才使用。Windows 使用数据目录真实路径派生的命名管道。服务和升级器使用相同的地址解析。服务必须先取得该端点再打开 SQLite、清理历史 Run 或安排后台工作。已有所有者时启动失败。Unix 仅会清理已确认无监听者的旧 socket。桌面主进程从自己启动的子进程就绪消息接收控制地址，用于已鉴权的浏览器和急停操作。
   - `POST /bridge/search-memory`、`POST /bridge/search-tasks` 按能力凭据的项目范围读取。
   - `POST /bridge/workspace` 为候选 Git worktree 提供有界的目录列表、读取和按版本编辑。服务端在工具发生前核对当前 Run、持久工作区归属、权限预设和预算。工具仅接受相对路径。编辑要求当前 Run 已读取该版本，并在原子替换前再次检查文件和授权。
   - V3 接收事项或排队指令时持久化权限上限。启动时与当前预设取更严格的一档，原指令重试和审批续跑继承原轮上限。设置接口拒绝未知档位，历史无效值按只读处理。输入框等待服务端确认档位后才允许发送。
   - V3 在创建 worktree 前校验主目录与 Git 公共目录实际归属。主目录和附加目录共用系统、凭据和 Pegas 数据目录边界。禁止选用与服务端数据目录重叠的项目源。服务端签发的受管 worktree 继续由当前 Run 持有。文件工具与 EX-08 检查副本共同过滤受保护路径，包含 macOS `Library/Keychains`。
   - `POST /bridge/handback` 校验当前 Run、原用户消息及可信插话送达记录。按原消息在同一事务写回执和审计，原投递与附件归属保留。回执仅供用户在主对话选择下一步。审批入口由执行器事件和服务端审批 API 承接。见 [EVO-02](tasks/evo-02-worker-handback.md)。
2. **凭据边界**。Run 使用范围有限的 Bridge 凭据，Run 结束时撤销。Pi RPC 按本轮模型绑定注入 provider 凭据，参见第 7.3 节。
3. **Pi RPC 执行契约**。生产服务仅注册 Pi。运行设置的默认执行器固定为 Pi，旧客户端仍可保存其它设置字段。偏好设置在模型渠道配置旁单独显示只读的 Pi 可用性和诊断，输入框的快捷设置只调整权限档位。RunManager 在派发前检查健康状态，无法启动时记录失败，供用户处理后重试。Run 的原始会话只有在归属仍匹配时才能继续。长事项的已完成项、剩余工作、决定和阻塞保存在事项的 `progress.md`，供无原会话时读取。待运行任务、定时派发与重启恢复沿用同一个 V3 权威入口。
4. **Profile、Run 与工作区边界**。Worker Run 是独立实例。普通事项使用单一角色标识，技能按当前 Run 授权加载。Pi 工具注册表由当前 Run 的 Local Bridge 能力生成。Worker 提示与 Context 快照使用同一工具清单。Pi 提示在用户手册之后接收当前角色的 Markdown 指引，并明确手册优先、工具须遵守当前授权。Pi 可用性检查失败时，记录本轮失败以供用户处理。历史角色定义已保存的内容继续可读。

DSH、Claude Code、Codex、旧 Pi JSON 及其共享 CLI 启动器已退役。Pi RPC 继续使用受管的启动 PATH、私有会话和任务提示构建。见 [EX-06](tasks/ex-06-retire-cli-adapters.md)。

角色文件位于 `~/.pegas/profiles/<角色 ID>.md`，可直接编辑。使用 API Token 鉴权后，`GET /v1/profiles` 可查看版本与行级差异，`PUT /v1/profiles/:id` 可保存覆写，`POST /v1/profiles/:id/resolve-default` 可提交 `keep_user` 或 `adopt_default`。旧数据目录中的 `adapters.yaml` 按原文件保留。

## **3.2 Team 模式退役**

Web 和 Telegram 识别作为首个词的 `/team`，并提示团队模式已退役。HTTP 入口返回 `team_command_retired`，在写入消息或派发工作前终止。团队总线和 Web 命令提示已删除。现有 Task 和 Run 保留历史模式以兼容旧库和详情读取。新建事项和 Run 使用普通模式。见 [EX-07](tasks/ex-07-retire-team.md)。

# **4\. Memory 物理读写隔离、Context 透视、Token 账本与大模型周边**

## **4.1 `~/.pegas/` 隔离目录布局（绝不污染用户物理目录）**

```
~/.pegas/
├── pegas.sqlite                  # 权威状态库（V3 初始 schema、WAL、FTS5）
├── run-bridge.sock               # macOS / Linux Local Bridge（Windows 使用命名管道）
├── chat-workspace/               # 独立聊天工作目录
├── memory/
│   ├── manual.md                 # L1 人写、系统只读（硬偏好/铁律，冲突时优先级最高）
│   └── pinned.md                 # L1 SQLite 单向生成、人只读（带容量水位头，原子 rename）
├── projects/<project-id>/
│   ├── manual.md                 # L2 项目级人写规则（系统只读）
│   └── pinned.md                 # L2 项目级库生热索引（单向重渲染）
├── profiles/                     # 静态 Role Profile（YAML Frontmatter + Markdown，含 general.md / lead.md）
├── skills/<name>/SKILL.md        # 用户维护或逐次审批保存的可复用工作方式
├── tools/                        # 受管本地工具隔离环境（venv / bin / MCP）
├── inbox-files/<event-id>/       # 入站附件（图片 / PDF / Office / 语音）
├── artifacts/<task-id>/
│   ├── progress.md               # 跨 Run / 跨执行器通用断点进度文件
│   └── <run-id>/                 # 出站产物、context-snapshot.json、team/ 临时态
├── worktrees/<task-id>-<run-id>/ # 隔离 git worktree
├── backups/                      # VACUUM INTO 在线单文件备份
└── runtime/                      # .upgrade.lock / current / previous / releases/
```

## **4.2 防竞态、防漂移、Tombstone 与 Past Messages 防重复播报**

Pi 通过 Local Bridge 按需搜寻已生效、未过期的个人及当前项目记忆。已完成的同项目事项只返回脱敏的交付摘要。Telegram 来源的 Run 按已核验的当前账号筛选事项，再计入返回条数。召回外部观察或历史交付前，服务端记录事项污点。新提议经 MemoryService 保存为候选，用户可在「记忆与项目」按范围核对来源和正文，再通过鉴权 API 确认。候选不参与检索或 pinned.md 渲染。确认后的外部观察仅按需检索，保持来源标记，检索时记录污点。

1. **物理读写隔离**：`manual.md` 人写系统只读、`pinned.md` SQLite 单向全量重渲染 \+ `fs.rename` 原子替换；Worker 启动一次性冻结快照（Frozen Snapshot）保 KV-Cache，候选经记忆管理入口确认。
2. **来源分级与防污染**：`memories` 表记录 `source_type`（`user_explicit` / `external_obs` / `model_inferred`）与 `source_event_ids`（防 Recall Feedback Loop）；`external_obs` 绝不自动升格为偏好或指令；入库前经确定性安全扫描拦截注入文本与密钥片段。  
3. **Tombstone 墓碑防复活**：删除记忆同步写 `status='deleted'`、`content='[DELETED]'`、`deleted_at` 并清除 FTS5、重渲染 `pinned.md`；任何异步 `candidate` 落库前在同事务内校验 `content_hash` / `source_event_ids` 未命中 Tombstone。  
4. **Past Messages 防重复播报（v2.3 新增）**：定时任务或 `follow_up` 唤醒的 Run 启动时，从 `outbox_messages` 拉取最近 `status = 'sent'` 的 `summary_text` 摘要列表（`PastMessageDigestSchema`）注入上下文，避免后台巡检反复提醒已经告知过用户的事项。  
5. **时效记忆与过期自动归档（`MEM-05` 规格增补）**：`memories` 表在 V3 初始 schema 中有可空列 `expires_at` / `archived_at`（默认 `NULL` 永不过期），记忆 API 支持可选 `until`（`YYYY-MM-DD` 或 ISO-8601）；到达截止时间后由 `SingleProcessScheduler` 与启动自检原子转入 `status = 'archived'`、移出 `memories_fts` 并原子重渲染受影响 `pinned.md`（同时查询链路叠加 `expires_at` 双重过滤），**不写 Tombstone** 保留原文可读且不阻断后续重建（详单见 `docs/tasks/mem-05-memory-until-auto-archive.md`）。

## **4.3 大模型四协议接入、Context Inspector、Token 账本与正则脱敏（吸收 yetone/magpie）**

预算判定以最近 24 小时的精确费用为准。SQLite 复用预编译语句，每次按实际时间边界及当前事务状态求和。

Worker 的内存上下文和冻结快照共用出站脱敏，覆盖任务、项目、历史与前序交付。降级上下文也使用同一脱敏器。

* **路由模型绑定**：渠道池保存时选定路由渠道，Stage 1 使用该渠道的默认模型。`PUT /v1/settings` 可同时显式提供 `routerModel` 覆盖默认值。只更新其他设置时保留覆盖值，继承渠道默认值的路由模型随该默认值更新。
* **四协议统一接入（`openai-chat` / `openai-responses` / `anthropic` / `gemini`）**：支持一键接入本机 [Magpie](https://github.com/yetone/magpie) 网关（`127.0.0.1:3425`）、自动 URL 归一化、实时拉取 `/models`、草稿直测连通性、`models.dev` 元数据快照、**5 分钟前缀缓存粘性**与按错误类型分级冷却；**严禁凭本地估算把 502/超时改写成 `context_length_exceeded`**。  
* **Context Inspector 五段拆解**：`context-snapshot.json` 展示 `systemPrompt / manualAndPinned / toolsAndMcp / taskAndHistory / toolResults` 五段占用、`fillRatio`、`cacheHitRatio`，严格标注 `counted` vs `estimated`，且解耦模型真实窗口与 `compactAtTokens`。  
* **生产级 Token 与成本账本**：`usage_records` 增量拆分 `uncached_input / output / reasoning / cache_read / cache_write_5m / cache_write_1h`，记录 `asked_model / served_model`、`ttft_ms / duration_ms`、`is_estimated`；支持长上下文阶梯定价，**无单价记 `NULL` 并标注"含 N 次未定价调用"，绝不伪装成 `$0.00`**。  
* **出站脱敏（`PrivacyMasker` 与 `SessionPrivacyRedactor`）**。Worker 组装和降级上下文、冻结快照、实际 CLI 初始提示、实时插话、审批备注、模型调用与 Telegram 出站各自在边界应用脱敏。主对话的 Router 摘要和模型历史先脱敏再按长度裁剪。模型失败以 Pegas 自有提示写入回执。交付沿用本地权威记录，面向通知的摘要和正文按通道处理。占位符保留在调用所需的上下文，出站文本不会依赖自动还原。相关实现与限制见 [Feature Map 的 GW-03](feature-map.md)。

* **工具步数预算与费用熔断**。Worker 默认每轮可发起 200 次真实工具调用，达到 90% 时请求汇报。触顶时保存已观察到的结果，停止进程并释放槽位，Task 转为 `waiting_continue`。Web 决策支持接受部分结果、缩小范围和追加 1–100 次工具调用，续跑复用上轮工作目录。既有单轮与每日费用阈值继续生效。

# **5. 受管 MCP 工具、能力目录与附件**

- Local Bridge 按当前 Run 的能力凭据提供记忆、同项目事项查询和已登记的外部工具发现与调用。Web 能力列表仍由认证 API `GET /v1/capabilities` 返回。旧入站 `/mcp/hub/:runId` 已退役。见 [GW-04 路由退役](tasks/gw-04-retire-http-mcp-hub.md)。
- Web 上传入口校验附件并存入受管数据目录。Telegram 通道按配置接收入站内容，语音转写接口见 [asr.ts](../server/src/domain/asr.ts)。文本预览受成功 Run、已引用路径、真实目录和响应大小约束。
- V3 上传收据保存文件与目录身份及正文摘要。Local Bridge 按当前 Run 和项目校验 `read_attachment` 请求，重新核对规范路径、只读描述符与摘要，按页返回最多 1 MiB 的 UTF-8 附件，或向已开启读图的当前模型提供 PNG 与 JPEG。审批、预算、改方向和澄清的续跑继承已授权附件。独立返工以本轮输入为准。历史上传缺少正文证明时请重新上传。详细边界与验证见 [RT-06](tasks/rt-06-v3-worker-attachment-read.md) 与 [GW-05](tasks/gw-05-v3-image-attachments.md)。
- V3 通用 MCP 写入通过 Local Bridge 提出审批，绑定当前事项、工具、完整参数和服务登记。在受管续跑中复核权限并认领票据后派发一次。回执与污点同一事务保存。结果不明时从事项详情核对，期间拦截该事项的后续外部写入。见 [GW-04](tasks/gw-04-v3-external-mcp.md#一次性外部写审批)。
- V3 工具发现只读取本地登记，启动时限覆盖传输建立和完整 MCP 握手。普通外部连接默认空闲 600 秒回收。新调用在建立连接的时限内等待当前端点的清理。清理完成后复验 Run、工具授权和全局暂停状态，再共享替代连接。每条等待请求使用自己的启动时限，单个等待者取消时其他请求可继续。退出仍未确认时继续保留旧连接供复核。状态型 HTTP 在空闲回收时尝试结束登记端点的当前会话，响应迟滞时仍关闭本地连接。见 [GW-04 生命周期](tasks/gw-04-v3-bridge-lifecycle.md)。
- 已登记的 HTML 表单沿用同一审批和回执链路。提交绑定同源 HTTPS 地址、全部业务字段和 Pegas 独立浏览器登录资料。Chromium 使用隔离资料租约生成表单请求，受控出口校验正文并经固定 IP 的 TLS 连接派发，浏览器本身保持断网。见 [GW-06](tasks/gw-06-v3-playwright-browser.md#受审批的浏览器提交)。
- V3 在 SQLite 按事项持久化外部来源。重启、换模型、丢失 Pi Session 和单次批准均沿用这份状态。受污点影响时，项目额外检查即使已有预授权仍需精确审批。无网络容器中的必需检查只读使用真实工作区的快照。见 [AO-05](tasks/ao-05-v3-taint-recovery.md)。
- Pi 提示词和 Pegas 上下文快照使用附件 ID、名称和类型。正文仅交给受管模型工具结果，Pi 私有 Session 可以保存该内容。自动审计回执、SSE 工具轨迹和预算观察只保留元数据。
- 模型和 Telegram 渠道由 `SettingsService` 保存及管理。真实凭据属于本机受保护数据，当前实现边界见第 7.3 节。

# **6. SQLite 存储与迁移**

`TransactionManager` 在启用 WAL 之前校验数据库谱系。[V3 初始 schema](../server/src/storage/migrations/001_v3_initial.sql)定义事项与 Run、时间线、审批、交付与已读、常驻调度、记忆及用量账本。三张 FTS5 虚表分别索引记忆、时间线与任务产物。

V3 以明确的应用标识区分两代都使用过的 schema 版本 1。普通启动拒绝旧库并提示显式重置。操作者停止服务后可在同一路径执行重置，Local Bridge 和 SQLite 独占保护旧文件处理。V3 首次启动从新库刷新派生的 `pinned.md`，后续启动保留已写入的事项与用量。回归证据见 [SQLite 边界](../test/eng-01-v3-clean-schema.test.ts)和[运行手册](upgrade-and-rollback.md)。

## **6.1 常驻原语核心表摘要（完整 DDL 见 `001_v3_initial.sql`）**

* **`event_inbox`**：`id`、`source_channel`、`event_type`（`user_message | approval_reply | timer_fired | webhook_event | system_event`）、`dedupe_key UNIQUE`、`batch_key`（合批键）、`task_id`、`payload_json`、`status`（`pending | processing | done | failed | dead_letter`）、`batch_id`、`available_at`（支持 Telegram \+1500ms 防抖合批与退避重试）、`lease_owner / lease_expires_at`（单消费者租约与崩溃回收）、`attempt_count / max_attempts`。  
* **`outbox_messages`**：`id`、`target_channel`（`web | telegram | all`）、`priority`（`urgent | normal | digest | silent`）、`kind`、`task_id / run_id / timeline_event_id`、`dedupe_key UNIQUE`、`summary_text`（兼作 Past Messages 防重复播报摘要）、`payload_json`、`status`（`pending | deferred_dnd | sending | sent | suppressed | failed | dead_letter`）、`suppress_reason`（`read_on_other_channel | silent_run | rate_limited | merged_into_digest | task_cancelled`）、`deliver_after`、`external_message_id`（Telegram `message_id` 回绑）。  
* **`schedules`（增强版）**：`id`、`kind`（`schedule | follow_up`）、`created_by`（`user | agent | system`）、`title`、`prompt_or_action`、`project_id / task_id / source_run_id`、`cron_expr`（`schedule` 必填）、`timezone`、`next_fire_at`、`fire_count / max_fires`（`follow_up` 默认 1）、`quiet_if_no_change`（默认 1，无变化静默结束）、`status`、`metadata_json`（含 `cancelOnUserReply`）。

# **7\. Always-On 运行时闭环、安全风控与自迭代升级**

## **7.1 Always-On 事件驱动闭环（Inbox → Router/Worker → Outbox）**

常驻入箱逐条确认。异步消息在同一事务保存事项、待运行记录和来源时间线，重启会恢复尚未领取 Worker 槽位的记录。同步路由的入箱回执直接记为已处理。Telegram 确认送达后标记发件成功，失败按退避重试，超过上限进入死信。正在投递的旧结果不得覆盖用户取消状态。迁移 012 增加跟进索引和按实际到期时间检索的调度索引，已有计划保留原始时间文本以维持发生键。

1. **入站分流与逐条确认**。Web 与 Telegram 交互经消息路由，定时和异步执行使用持久 Inbox。租约超期可以回收并按稳定身份重试。接收、执行与外部投递的去重分别依赖对应数据记录。
2. **Scheduler 单事务原子推进**。Scheduler 启动即扫描，此后定时检查已启用的 `auto` 计划。读到期行、按 `timer:<scheduleId>:<scheduledFor>` 去重写 Inbox 或简报 Outbox、推进计划或关闭一次性计划共用 SQLite 事务。提交后主动唤醒 AlwaysOnRuntime，周期轮询负责兜底。cron 可指定 IANA 时区，默认 UTC。错过多个周期时最多补发一次，下次按当前时间后的首个 cron 发生点计算。一次性跟进保留来源 Task 和 Project，生成关联的独立后台任务。已投递、尚未创建事项的事件在消费时再次检查 `auto`。未显式开启的普通计划默认关闭，旧 `observe` 行也按关闭读取。观察日志的接口和运行时读写已退役。

   V3 的一次提醒通过当前 Run 提案、L1 参数锁和续跑票据保存。相对时间在提案时换算为绝对时间，绝对时间须带时区。获批的同一份提醒由 SQLite 同事务创建计划、消费票据和保存审计。到期时关闭计划与登记原文 Outbox 共用发生键和事务，不派发 Worker。提示送达应用收件箱，选定 Telegram 时提案锁定收件人，预览、批准和投递均核对原账号。配置切换后仍可从应用收件箱查看。
3. **Pure Router 与 Worker**：
   * **Pure Router（Stage 0 规则直连 \+ Stage 1 定长 ≤ 4,000t 分类器）**：永不直接执行工具，输出 `route_to_chat / direct_reply / create_task / continue_task / manage_meta`。Web 与 Telegram 统一进入 `/v1/messages`；明确 `taskId`/回复目标在 Stage 0 零 Token 直连。`manage_meta` 由 API 显式执行 `/tasks`、`/stop` 等任务管理动作，低置信或两次 JSON/schema 解析失败时向用户展示确认提示且不派发 Worker。审批与预算挂起任务只能通过各自决策卡恢复，普通消息不会创建新 Run。
   * **即时问答**。由消息入口使用 Chat 模型生成回复，读取受限对话历史。V3 在模型调用前持久认领带稳定标识的闲聊请求。Web 主对话通过请求级 SSE 接收脱敏后的增量，到达终态后回读持久反馈。回复与已知用量和对话事件同事务提交。对话渲染用 `replyToEventId` 排正已加载、同毫秒且倒置的问答；时间线分页仍按创建时间与 ID。同标识的重发等待当前结果或回读已提交回执。服务重启后若仅有认领记录，同标识回报中断。Telegram 继续使用终态 JSON，报出中断后继续轮询。
   * **Work Worker**：并行 git worktree 经 **Port Allocator** 分配专属端口；并发 Worker 上限默认 3 \+1 人类优先预留槽（当 3 个常规槽位被后台或定时任务占满时，人类追问、纠偏或状态查询直接启用应急槽位并优先抢占下一个空闲槽位，防止交互被饿死）；发起审批或标记完成前检查未消费 steer 屏障。
4. **持久化发件箱**由 `AlwaysOnRuntime` 读取待投递记录和更新结果。`AlwaysOnRepository` 管理可投递状态、去重、失败退避和终止。Telegram 投递以通道成功回执为准。发送请求的响应丢失时交由上层恢复，传输层仅发起一次发送。Web 的逐条已读属于独立状态，通道跨端对账仍是扩展范围。
5. **对话交付（`publishWorkerDelivery`）**：首次执行、跟进新建与重跑共用完成入口。对话服务仅接受 Task 当前运行中的 Run，以 `runId` 去重，在同一 SQLite 事务内保存完整正文、任务状态、交付卡及 Outbox。卡片关联任务的发起消息，提交后才通过 SSE 告知客户端。完成事件已有 Task 与 Run 归属，可直接发布。Pi 从结构化 RPC 消息提取助手正文，工具轨迹使用 Pegas 回执。
6. **V5 对话读取与实时订阅（UI-12）**。全局时间线和 `GET /v1/tasks/:id/events` 以 `before` 与 `beforeId` 续页。前端按任务订阅实时输出，重连时用分页回补此前已知位置之后的事件。Migration 011 在 `runs` 与 `timeline_events` 上新增可空 `turn_id` 供聚焦视图归组，旧数据兼容空值。任务归档通过 `POST /v1/tasks/:id/archive` 写入独立的 `ui_archived_at` 字段，执行状态、审批与 Outbox 各自保持原有生命周期。

## **7.2 崩溃恢复、防休眠与 Telegram 移动体验**

Worker 端口成对申请，失败撤销已占用端口。Git 工作区隔离初始化失败时停止执行，只有确认工作区未产生内容且 HEAD 未移动时才回滚。已经运行的工作区保留给历史交付读取与续跑。

V3 Pi RPC 候选为绑定 Git 项目的新事项从项目已提交的 HEAD 创建受管 worktree。明确指定基线的 Git 事项沿用指定基线。工作区初始化禁用 Git hooks、过滤器和项目 bootstrap，项目检查由受控工具入口发起。SQLite 记录工作区、项目、创建基线及执行器关闭确认。审批续跑核验这些归属与磁盘上的目录和分支。事项改绑或原工作区失效时，普通重开从当前项目重新分配，历史工作区保留。候选 Diff 只采集这个 worktree，成功或失败都可审阅。当工作区后续恢复到初始提交时，详情汇总更新为无改动。

macOS 上，主工作区和已登记次目录都不能与 `/Library`、`~/Library` 或其真实路径重叠。候选创建、运行中授权复查及审批续跑共用这条 L0 校验。[macOS 工作区边界](tasks/ao-05-v3-macos-library-boundary.md)

用户可在 `$PEGAS_HOME/v3-project-checks.json` 的 `projects` 下以项目 ID 登记 `name`、本地镜像 ID `image`（`sha256:` 加 64 位十六进制）、`command`（容器内绝对可执行路径和参数数组）及可选的 `timeoutSeconds`（默认 120 秒）。候选进程通过 `PEGAS_V3_CHECKS_SOCKET` 和 `PEGAS_V3_CHECKS_DOCKER_BIN` 连接明确信任的本机 Docker 环境。镜像须提前准备好依赖、`/bin/sh` 与 `/bin/cp`。项目源码来自受管 worktree 的普通文件副本，过滤 Git 元数据、受保护路径、软硬链接和未跟踪的忽略文件。Linux 容器只读挂载这份副本，在无网络和只读根文件系统下以非 root 用户将项目文件复制到容量上限为 512 MiB 的可写临时盘，`/tmp` 上限为 256 MiB。检查产物随容器清理。

项目也可登记最多五条有序的 `additionalChecks`。每条额外检查需要项目内唯一的 `id`，沿用相同镜像和命令字段。配置 `preauthorize: true` 时，有效权限和实时权限都为 `workspace_auto` 且事项无外部污点，Pegas 才可自动运行该检查。候选的自动路径复用 EX-08 容器与租约，在创建容器、启动和发布结果之前校验配置和权限。交付中的各项检查对应同一份源摘要。默认档、缺少预授权或受外部污点影响时，Pegas 将整组检查与源码摘要提交审批。批准在同一事务登记一次性续跑，复用原轮输出，不重新请求模型。附理由拒绝和改方向由 Pi 处理当前新指令，当前逻辑轮只保留必需检查。已认领且中断的票据等待人工核对。见 [项目命令任务单](tasks/ex-08-v3-project-commands.md)。

AO-11 支持在 Web 审批时记住同一受管 Git 工作区的隔离项目检查。所有额外检查必须是登记的 `/usr/bin/pnpm test` 或 `/usr/local/bin/pnpm test`。服务端按项目、仓库和工作目录身份、分支与整组有序检查配置生成摘要，并将保存规则、批准和续跑登记放在同一 SQLite 事务。规则使用独立授权 ID，撤销后重新授权会生成新的 ID。实际运行时核对权限、外部污点、工作区归属和当前配置，容器派发前再次核对同一授权。每轮使用自己的源码快照，命中规则的检查在审计中记录授权 ID。[审批规则任务单](tasks/ao-11-project-check-rules.md)

可写轮的项目检查在 Pi 执行结束后、Run 交付前运行。项目配置了检查时，有效权限为只读的轮次仅在受管工作区与基线一致时直接交付分析结果。继承的未检查改动保留在 Diff 中，当前轮不发布可验收交付。可写轮在检查前和结果提交前校验当前权限。结果记录镜像、源码摘要和退出状态，成功写入交付结论，失败和超时保留本轮 Diff。失败时可在该轮查看脱敏的检查输出。取消等待容器停止确认，SQLite 记录容器清理所需的身份。候选服务重启后向同一引擎核对、回收，恢复未确认时在后台继续重试。更详细的验证范围见 [EX-08 任务单](tasks/ex-08-v3-isolated-project-checks.md)。

* **启动崩溃自愈**。定时 Inbox 消费先事务写入当前 occurrence 的稳定 Task、queued Run 及来源事件。租约回收后重放使用同一身份。启动恢复可重派尚未启动的定时 queued Run。调度器分配后台槽位后，在调用 Adapter 前事务认领 queued Run 并切为 running。V3 重启时检查运行中及尚未确认退出的挂起 Worker。记录的进程组仍存在时暂停派发。桌面核实退出后结算中断的运行轮次，保留已提交的审批、澄清和续跑，再由用户恢复队列。启动探测只检查进程组是否存在。
* **审批和预算续跑恢复**。审批提交在同一 SQLite 事务中保存结论、排队的 `resume_child` Run 和该 Run 的续跑参数。参数包含原 Run、工作目录来源、会话及对应的目录授权或追加步数。启动按原 Run ID 重派，缺少续跑参数的记录标记为失败。事项切轮通过 SQLite 的当前 Run 条件更新认领。 审批操作绑定当前暂停轮次。未领取 Worker 槽位的续跑保留参数并可在重启后恢复；认领与移除持久化参数同事务提交。停机停止向等待队列分配槽位。
* **macOS 防休眠**：存在活跃 running 任务时自动挂载 `caffeinate -i -s`（绑定 error 事件），任务清空即释放。  
* **Telegram 通道**。长轮询消息通过统一入口路由，入站和回执各自保存身份。任务和简报按通道设置投递。V3 的文件和 Skill 审批绑定当前 Bot 帐户、所有者私聊、消息和原轮次。用户先获取安全的完整预览，再调用桌面共用的审批事务。服务端按 SQLite 状态持久化投影按钮，重启或同账号热重载后补齐投影，隐私受限的审批仍在桌面核对。

## **7.3 当前凭据边界与后续隔离目标**

2.8.0 将 Bridge 能力凭据限制到项目和 Run，模型渠道的配置及令牌在服务端管理。外部执行器通过受管适配器启动，按绑定配置建立模型调用环境，并接收独立工作目录与必要授权。WorktreeManager 负责工作区创建、取消和失败后的安全回滚。部分执行器及工具仍在宿主进程权限范围内运行。V3 Pi RPC 候选要求 Bridge 凭据匹配当前事项、项目及 SQLite 内正在运行的 Run，结束或挂起的轮次不再读取记忆和历史事项。

V3 候选中的按版本编辑会为项目已登记的次工作目录及工作区内的 `SKILL.md` 请求审批。桥接服务在同一事务保存修改内容、目标和身份摘要、原 Run 挂起状态及 Outbox，提交后停止该执行器，进程退出后归还槽位。审批卡显示目标和前后内容，批准需提交该卡的摘要。旧进程仍活跃时，用户决定和续跑票据已持久化，续跑在队列中等待退出确认。服务器认领一次性票据，核对当前项目、文件版本与目标身份，执行后保存结果，再向 Pi 交付结果。附理由拒绝沿用断点并保持原权限。会话或进度文件缺失时，续跑从 SQLite 重建摘要。已认领且结果未知的操作等待人工核对。

个人 Skill 使用同一个审批票据。每轮将有效的 `skills/<name>/SKILL.md` 复制到只属于当前 Pi 的目录，由 Pi 原生投影简介。读取正文只能经 Bridge 访问当前快照的精确位置。个人事项可起草全局 Skill。批准和执行复查当前项目归属、权限和目标身份。项目事项可读取当前快照中的全局 Skill。Skill 目录发生变化时，同事项续跑从 SQLite 重建上下文，避免恢复旧 Pi Session 中的 Skill 正文。

具名凭证代理、外部 MCP OAuth 凭据经托管转发、统一收口所有远程 Git 操作与 OS 强沙箱是设计方向。2.8.0 的文档和产品界面不将它们当作当前安全保证。参见 [Always-On 历史设计](always-on-primitives.md)与[工程待办](engineering-todo.md)。

## **7.4 V3 权限预设与批准**

事项创建时保存权限上限。Run 启动、工具派发和审批续跑分别核对该上限、当前预设和当前事项的工作区。Local Bridge 同时核对可信工具登记、目标路径以及需要确认的外部调用。读入外部观察时，先持久化事项级来源状态，再把结果交给 Worker。受污点影响的敏感操作使用绑定目标和参数的一次性批准。

审批放行时校验持久化摘要和当前挂起轮次。启动时在同一事务让无法核验的当前审批过期，将事项和 Run 标为可重试失败，并抑制陈旧通知。有效审批和预算等待继续由各自流程处理。V2 的工具分类器和内存污点追踪已退役。[AO-05 退役验收](tasks/ao-05-retire-v2-guard.md)

## **7.5 候选发布与 `pegas-upgrade.mjs` 安全升级**

升级器先构建独立候选、安装冻结的生产依赖，再暂停旧服务。排空状态包含正在启动及排队的 Worker、已进入的 HTTP 写入和后台工作。排空中断且旧进程仍存活时，恢复同一实例的读写。

服务端和合约包先编译到各自的暂存目录，成功后再替换 `server/dist` 与 `packages/contracts/dist`。重复构建因此清除退役代码、合约声明、源码映射及旧 SQL。升级器在排空前核对编译产物与当前源码中的迁移文件名和内容，包括使用 `--skip-build` 时。CI 则在隔离数据目录分别启动源码和编译产物，核对实际 SQLite schema 版本。

* **停机与备份**：由部署方配置 `PEGAS_STOP_CMD` 与 `PEGAS_RESTART_CMD`。启动或回退命令通过 `PEGAS_RELEASE_DIR` 获得目标目录。确认旧实例和 HTTP 监听均已退出后，升级器短暂占用该数据目录的 Bridge 端点，再做 SQLite 备份和切换。服务必须在打开 SQLite 之前持有同一端点。
* **候选验证**：候选由编译产物旁的发布 ID 标识。验证期间关闭写入和后台调度。就绪后更新 `previous` 并按进程身份开放候选写入。
* **失败恢复**：只在确认候选已停止且处于验证期间时替换数据库。保留失败候选的 SQLite 与 WAL，保留原备份。无法确定数据库所有权或激活结果时保留恢复状态和升级锁。旧版服务可用 `--skip-drain` 显式走停机路径，同样执行停机确认。通过独立方式启动的旧服务需要配置 `PEGAS_ROLLBACK_CMD` 恢复原实例。
* **操作步骤与失败分支**见[升级与回滚](upgrade-and-rollback.md)。

# **8. 目录结构与历史里程碑**

```text
pegas/
├── packages/contracts/   # 领域、路由、队列、SSE 与权限的 Zod 契约
├── server/src/
│   ├── api/               # HTTP、SSE、上传、审批与升级控制
│   ├── bridge/            # Local Bridge 与数据目录单实例识别
│   ├── channels/          # Telegram 长轮询与消息投递
│   ├── domain/            # Router、记忆、任务巡检和风控
│   ├── executor/          # Run 管理、资源隔离和各执行器适配器
│   ├── llm/               # 脱敏和用量账本
│   ├── mcp/               # 外部 MCP 工具、连接与回执
│   ├── scheduler/         # 计划、定时和异步消息的持久执行
│   └── storage/           # SQLite 事务、迁移与 Repository
├── web/src/               # React 工作台、事件订阅和 V5 视图
├── desktop/               # Electron 外壳、预加载与打包后端
└── scripts/              # 候选升级、冒烟与工程棘轮
```

下表保留早期 M1–M4 的设计目标。已实现范围与验证证据见 [Feature Map](feature-map.md)。

| 阶段 | 核心交付 | 真实可验收闭环（Prove It Works） |
| :---- | :---- | :---- |
| **M1：核心闭环与 Always-On 底座** | `packages/contracts`（含 `always-on.ts`、`security.ts`）+ SQLite 14 表 \+ `InboxWorker`（合批/租约）+ `OutboxDispatcher` \+ 四协议 `ModelClient` \+ `builtin` 执行器 \+ Pure Router \+ Chat Worker \+ 5 段 Context 快照 \+ 用量账本 \+ Web 实时流 | Web 填好 Key 草稿直测通过 → 输入开发需求经 Inbox 建任务并在独立 worktree/端口执行 → SSE 看工具轨迹、Context 五段构成与真实费用 → 强制 Park-and-Resume 审批/交付卡/退回修改/急停闭环。 |
| **M2：安全边界、MCP Hub 与 Telegram** | `credential-proxy.ts` \+ 主进程 Git 推送/合并锁 \+ `auto-guard.ts`（L0–L3 与 `auto_allow_and_notify` 次日简报）+ `registry.yaml` \+ `mcp-hub.ts` \+ 内置只读 Memory MCP \+ 纯正则 `PrivacyMasker` \+ Telegram 富交付与免打扰汇总 \+ Playwright 截图 \+ `caffeinate` | 挂 15+ 外部 MCP 不撑爆上下文且子进程零真密钥；夜间装包/特性分支自动推进并汇总进次日简报；出门 Telegram 连发多条语音/图片自动合批并手机审批。 |
| **M3：隔离记忆闭环、Follow-up 与异构多核** | `manual.md` \+ `pinned.md` 物理隔离 \+ `trigram` FTS5 \+ `source_type`/Tombstone 防复活 \+ `schedule_followup` \+ Past Messages 防重复播报 \+ `progress.md` 跨核断点 \+ `Cmd+K` 全局检索 \+ 接入 `claude_code` / `codex` 适配器 | 个人记忆长期运行不竞态不漂移、删掉不复活；Worker 自主设跟进定时器查 CI、无变化静默结束；同一 Project 无缝切换 `builtin` / `claude_code` / `codex` 并凭 `progress.md` 续跑。 |
| **M4：按需异构 TeamWorker 与自迭代** | `team-worker.ts` \+ Team Bus MCP \+ `escalate_to_team` 审批 \+ Watchdog 轮次/Token 熔断 \+ `pegas-upgrade.mjs` 含库回滚 | 复杂任务按需拉起 Codex \+ Claude Code 跨模型互审；用 Pegas 推进「智能玩具服务端」开发，并用 Pegas 安全迭代升级 Pegas 自身。 |

# **9. V5 对话、事项聚焦与交付**

完整交互设计见 [V5 统一对话与单事聚焦](ui-ux-v5-unified-thread-architecture.md)。全局按时间读，事项详情按工作轮次看因果，收件箱与审批入口承接用户需要处理的异步事项。前端通过共同的任务、时间线和收件箱接口读取权威记录。

## **9.1 运行态与结构化工具结果**

实时事件保留 Run 归属。正在推进的轮次可查看最近执行过程，完成后优先展示交付。工具类别用于图标、结果与逐级披露。文字和结果承担状态辨识，阶段汇报与工具轨迹卡使用中性边框。原始工具输出仅在展开时呈现。

交付自检与脱敏用量回执由服务端生成，随交付时间线保存。未通过的自检另写入 Run 审计。人工评分接口及界面已退役。每日简报从事项、项目、用量和待确认记忆读取摘要，无需旧评分表。

## **9.2 单事历史与累计改动**

聚焦视图按明确的 `turnId` 聚合 Run，旧数据用父 Run 谱系兼容。事项中保留轻量现状、完整档案与累计改动入口。累计改动汇集已登记的历史产物，不宣称工作区已经合并。全局与聚焦的回读使用同一复合游标约定。

任务档案库从列表筛选并进入事项。完整档案提供历程、产物与审计，核对工作按当前事项和轮次展开。

Web 和 Electron 在当前渲染地址用 `?task=<id>` 直达同一事项。应用内进入事项保留来源页，并支持浏览器前进和后退。事项处于分页首屏之外时，按 ID 从同一个受鉴权的详情接口读取，列表和收件箱仍使用各自的结果。无效或暂时不可用的链接在事项页显示对应状态。AC-5.3 单独验收由系统通知打开同一地址。

V3 主对话的交付回执附带 `delivery=<eventId>`。详情通过 `GET /v1/tasks/:taskId/deliveries/:eventId` 直接读取原报告，核对事件类型、事项和 Run 归属。所选历史结果排在当前决策之后，产物通过该交付的 Run 标识定位。工作区文件预览要求成功的当前 Run，并在异步读取前后核对其仍归当前事项；旧交付仍可读取存档正文和冻结的 Diff。

普通事项深链通过详情定位当前交付或最近一份历史交付。已完成事项的部分结果也按当前 Run 和实际事件 ID 定位。交付定位独立于时间线分页，原报告在打开时读取。首屏从当前 Run 读取轮次及进展，暂无进展时显示本轮指令。项目检查失败时同时展示一段已脱敏的当前输出和本轮 Diff 入口。

V3 详情首次渲染当前轮和最近八轮，较早的轮次按批展开。指令分页独立，长轮次也能继续回读。实时刷新保留用户已打开的历史范围。完整档案、原报告和冻结 Diff 仍按原有入口读取。

V3 聚焦详情使用 `GET /v1/tasks/:id?view=focus`，其中 Diff 为按事项和产物绑定的引用。打开本轮或历史补丁时，`/v1/tasks/:id/diffs/:artifactId` 校验归属并读取冻结预览。累计改动按需从 `/v1/tasks/:id/changes` 读取文件摘要。完整档案继续读取常规详情及其中的捕获内容。

当前文件审批内联展示时，决策卡承载完整的目标和审批原因，状态栏显示当前轮次。原审批折叠或存在待核对外部操作时，状态栏保留对应的原因。

V3 主对话按审批申请时间内联当前审批。同一 Run 的告警与终态共用原位置。发送时浏览器记住未收到回执的原请求，重开后可按原标识、附件引用及目标 Run 重试。服务端在权威用户事件记录标识，客户端据此核销请求。主对话与事项指令共用回车发送校验，组合输入与长按不会派发。事项指令的迟到回执按编辑代次清除已发送的草稿。用户已编辑下一条时，返回的新事项通过回执旁的入口打开。审批操作标识从锁定操作投影，急停状态从服务端当前暂停状态和桌面操控租约读取。

## **9.3 产物范围**

[ArtifactKindSchema](../packages/contracts/src/domain.ts)列出可登记的产物类型，具体展示由支持该类型的卡片或阅读器提供。项目引用可回查登记的目录、分支和提交。收件箱交付文件预览受认证、成功 Run 归属与真实路径边界保护。

# **10\. Electron 桌面端**

V3 已移除书桌目录轮询、文件监听、任务升格和页面，旧浏览记录回到主对话。旧库迁移沿用发布历史，书桌配置与快照表在分阶段切换期间留存，服务启动和审批处理已不读取这些表。定时任务、提醒与事项巡检沿用各自的入口。见[书桌退役任务单](tasks/dsk-01-retire-desk.md)与[桌面运行指南](desktop-client-guide.md)。

* **Electron 桌面端（`desktop/`）**：与 `server` 通过本地 HTTP/SSE 契约解耦；支持单实例锁、macOS 登录 Shell `PATH` 继承、系统托盘 + `CmdOrCtrl+Shift+P` 全局唤起、60s 闲置销毁 `BrowserWindow` 轻量模式、休眠唤醒重连及 `PEGAS_REMOTE_URL` 远程连接模式。

Electron 桌面窗口启用沙箱，主进程以允许的页面来源校验导航与 IPC，preload 通过受控配置接口提供连接信息。主进程构建时内联共享契约，安装后的入口可独立于工作区加载。安装包内 Web 资源由绑定 127.0.0.1 的持久化渲染端口提供，IPC 仅对该渲染器的主窗口主 frame 开放。后端运行包与 SQLite 迁移随安装资源分发。桌面 workspace 的类型检查纳入构建门禁。

本机桌面通过子进程专用 IPC 等待 HTTP 监听和启动恢复完成，再创建窗口与订阅审批。启动失败或超时只回收本次启动的子进程，错误提示提供本地日志位置。远程连接由渲染器连接部署侧服务。

升级控制接口只接受带有效凭据的回环连接。候选校验自己的激活证明后才开放写入和后台调度。暂存期间急停状态只读。

正式打包从新目录生成后端和当前迁移，再替换 `desktop/dist/server-runtime`。调用方显式指定暂存目录时，迁移子目录完整替换，目录里的其他调用方文件可继续使用。

macOS 与 Windows 安装候选使用 Electron 内置 Node 24。构建阶段校验 Pi 发布清单、依赖与许可证，并将 Pi 暂存进 `resources/runtime/pi/`。本地 V3 候选启动前校验 Node 和 Pi 版本。服务使用同一个 Electron 可执行文件以 Node 模式运行包内 Pi CLI，扩展由既有 Pi RPC 适配器按 Run 生成。开发启动可显式指定 Pi，远程桌面从部署端执行。

Setup Doctor 由本机 macOS Electron 主进程执行。macOS 打包在构建时通过摘要、官方签名和版本校验，将 CuaDriver 放入 `Pegas.app/Contents/Helpers` 并保留其签名与许可证。桌面主进程将同一包内路径交给本地后端。检查和执行都核验该路径、签名、版本和权限归属。开发桌面与独立服务沿用官方独立驱动。授权由受信且在前台的桌面主窗口明确发起。包内驱动由 LaunchServices 按精确路径打开一次性权限辅助进程，读取时禁用提示。授权时仅请求当前所缺的一项权限，并指向对应的系统设置。手动检查、窗口重新获得焦点和引导命令结束都会独立读取权限。CuaDriver 关闭面板后可以继续检查，Pegas 设置无需等待该命令。经注册的受管窗口观察收到身份已核验的缺权限报告时，当前事项记录该轮诊断，并提供直达原设置的入口。读取事项或点击入口时复查原角色和应用的实时登记。同轮观察成功后清除诊断，旧轮或已撤权的诊断隐藏。远程桌面与 Web 不提供本机授权接口。

V3 外部 MCP 由同一服务端经当前 Run 的 Local Bridge 执行。本地登记目录的 profile 显式授予服务和只读工具名，目录查询只读配置。专用 MCP 排在 Playwright 和原生桌面工具之前，同类沿用 profile 的登记顺序。Pi 的工具说明同步提示如何选择，调用时仍复验权限。按 Run 建立 stdio 或 Streamable HTTP 连接，取消和退出时回收受管进程。stdio 使用临时 HOME 和工作路径启动由用户配置的程序，系统调用和文件访问隔离另由执行环境保证。外部结果进入模型前，服务端将来源写入事项的持久污点，当前及后续轮次的文件编辑进入既有审批事务。

macOS 内置 `pegas-cua` 另有显式应用授权。服务端用 AppKit 查询已打开应用的精确 bundle ID 和 PID，并启动经过签名和版本核验的专用 CuaDriver daemon。驱动通过独立 manifest 再核验窗口归属。应用未打开、有多个实例或没有可读窗口时返回提示，只有实际进入模型的窗口观察和已派发的操作才登记来源。单 Run 绑定一个应用，系统计算器的后台按键需要单独开启且受当前 Run 权限约束。驱动和代理使用独立进程组。每组只在 SQLite 登记成功后启动，旧服务退出后可核验同一批组号。其他 Run 的首次观察按请求顺序等待。确认两组退出并释放旧租约后，队首复验当前权限，再打开自己的窗口观察。全局急停关闭新派发并取消这些正在等待的请求。未确认退出前保留独占租约。升级时可按原签名、可执行路径和清单验证旧独立驱动的租约后回收。部署配置和验收边界见 [GW-07](tasks/gw-07-v3-cua-driver.md)。

V3 匿名网页通过同一工具目录调用。Pegas 控制 Chromium 进程和授权 HTTPS 出站，每次导航只获取对应的文档响应，按需启用的独立浏览器提供可访问性快照。登录资料与原生桌面资源的运行边界见 [V3 外部能力](v3-slim-architecture.md#53-playwright-mcp网页浏览首选)。

V3 本地桌面用独立的 Local Bridge 凭据安装、打开和关闭登录浏览器。SQLite 的资料租约在手动窗口与已授权的当前 Run 之间互斥，并以实际 Chromium 进程组确认退出。真实登录资料只保存在 Pegas 专属浏览器目录。认证读取逐跳校验同源完整 URL，按 Cookie 作用范围出站，并在输出页面快照时移除已发送 Cookie 的回显。

持久化 Chromium 资料沿用浏览器原生会话恢复。macOS 由系统解析账号和原生钥匙串，Chromium 用户数据目录仍由 Pegas 独立管理。Worker 从断网的不透明空白页启动，避免恢复桌面登录留下的缓存页面。模型只接收已授权 HTTPS 文档的快照。

V3 全局急停同步关闭 Worker 派发和 Local Bridge 工具访问，之后持久记录暂停。已认领的 Run 和受管浏览器须核验进程组退出，已入队的 Run 保持等待。重启只恢复暂停状态。桌面复核可从同一受影响 Run 补齐迟到的进程组记录。旧 CuaDriver 仍活动时，启动阶段暂停派发，桌面复核在核对私有 socket、manifest 和原进程组后，向该 daemon 请求退出。外部工具身份仍未知时保持暂停。本机桌面可在执行端静止且服务结束维护后恢复队列。

Electron 的审批通知由主进程经受鉴权 SSE 触发，建立连接和系统唤醒时查询当前待办并按审批 ID 去重。系统明确报告显示失败时，重新查询待办并补发一次。系统唤醒或 macOS 应用重新进入前台时，可再尝试投递仍待处理且已耗尽重试次数的通知。窗口销毁后由托盘保持主进程存活。点击通知打开受信地址中的事项和原审批。后台窗口等目标加载成功再显示，用户在加载期间关闭窗口时取消这次显示。已有窗口的目标加载失败时重试可信首页，隐藏的失败窗口可经托盘重建。当前 Run 决定可操作的审批。原决定已处理时，首屏从当前事项的审批历史读取原决定和所属轮次，较早的轮次仍按页显示。

Electron 主进程通过受鉴权的 `GET /v1/ops/desktop-activity` 更新托盘。服务端返回 SQLite 中正在运行的事项数、当前挂起轮次的审批数和 CUA 独占状态。托盘状态独立于窗口和审批通知。服务不可用时菜单保留操作并显示状态未知，唤醒时刷新，远程连接标明状态归属。

# **11\. 工程棘轮门禁增补（`ENG-06` 规格）**

在不替换现有零容忍架构红线（`test/architecture-guard.test.ts` 中 `server/src` ≤ 500 行、零执行器泄漏、禁裸 `BEGIN IMMEDIATE`）的前提下，引入 Node **棘轮基线（Ratchets）** 系统（`scripts/checks/ratchets.mjs` + `scripts/checks/ratchets/*.mjs` + `.baseline.json`），与 `pnpm check` 并行作为 CI 门禁，由 `pnpm ratchets:check` 单独运行。

* **新文件零容忍、旧文件只降不升**：未登记在基线中的新文件默认上限为 `0`；历史存量文件通过 `--freeze <rule>` 冻结基线，清理后通过 `--tighten [rule]` 只降不升收紧并自动移除归零条目。
* **首批落地规则**：`no-explicit-any`、`no-ts-suppress`、`no-silent-catch`、`web-file-lines`（将 `web/src` 400 行前端单文件软上限纳入棘轮）；桌面主进程与 preload 纳入 `no-explicit-any` 和 `no-ts-suppress`，复用仓库的 TypeScript 解析器区分类型关键字与同名值。详单见 `docs/tasks/eng-06-ratchets-governance.md`。
