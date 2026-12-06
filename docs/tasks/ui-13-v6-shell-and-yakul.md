# UI-13 V6.0 前端信息架构收敛与 Yakul 形象替换

- **Feature ID**：`UI-13`
- **基线规格**：`docs/ui-ux-v6-design-spec.md`（V6.0 纯前端阶段）与 `pegas-yakul-icons.zip`
- **目标用户结果**：消灭多入口心智分裂，主对话常驻居中；左侧收敛为 `任务 | 定时` 正交分栏，右侧为单组件任务现场抽屉（支持 `实时现场` / `产出与 Diff` / `Context 与详情` 与一键展开聚焦）；Web 与桌面端统一切换为 Yakul 品牌形象并同步版本号至 `2.9.0`。

## 验收条件

1. **三栏主对话常驻与减法清理**：物理移除独立 `InboxPage`、`TasksPage`、`BriefingPage`、`InboxDetailPane` 与 `inbox-model`；主对话常驻中间主区，早报（`DailyBriefingCard`）与未读到期提醒（`OutboxRemindersCard`）内嵌主对话流，「全部已读」仅标记当前可见条数，不静默清理第 7 条及之后未展示提醒。
2. **左侧正交分栏与防重提交**：`StudioLeftRail`（`244px` 对齐无溢出）提供 `任务 | 定时` 分段 Tab；`任务` 覆盖全部 8 种 `Task.status` + `mergedAt` 分组（「待我拍板」「进行中」与近 7 天倒序回顾）；`定时` 表单（`RailSchedulesTab`）通过同步 ref 锁 + 禁用按钮阻止双击或回车重复提交。
3. **右侧单组件抽屉**：默认收起，点击任务卡/左侧条目/交付链接统一右侧滑出，支持 `展开聚焦 / 回到分栏` 与 `Esc` 逐层收起；「产出与 Diff」直接渲染指定交付报告；「Context 与详情」按 `activeRunId` 变更按需加载完整 `GET /v1/tasks/:id` 快照。
4. **主对话控制与顶栏降噪**：`ComposerProjectPill` 支持 `@project` 锁定且不污染 `/` 控制命令（如 `/stop`）；`DynamicCapsule` 常规态保持中性并提供单任务停止与底部全局急停，仅在桌面 CUA 活跃时高亮红色；底部 28px `LiveLogTicker` 默认隐藏，可在左下角状态灯或偏好设置用量页切换。
5. **Yakul 全端形象替换**：Web `favicon` / `apple-touch-icon` / 浅暗自适应 `PegasAvatar` 与桌面端应用图标、按平台区分的托盘图标（macOS 模板图 / Windows 与 Linux 彩色图标）全部就位并随构建产物输出。

## 非目标

- 不更改 V3 后端 API 契约或 SQLite Schema（V6.1 后端 5 项增量另由独立 PR #37 / `UI-14` 承接）。
- 不修改内置 Role Profile 正文（保留 `BUILTIN_PROFILES_VERSION = '2.8.0'`）。

## 数据、权限与架构边界

- 严格复用既有 V3 `/v1/tasks`、`/v1/inbox`、`/v1/schedules`、`/v1/followups`、`/v1/ops/*` 与 SSE 通道，零后端破坏性变更。
- 遵守单文件 `<= 400` 行（`web/src`）与 `<= 500` 行（`server/src`）架构红线及全部工程 Ratchets。

## 回滚方式

- 纯前端与静态图标资产变更，无数据库迁移；回退本 PR 并重新执行 `pnpm build` 即可完整恢复至 V5 界面。

## 验证证据

- 自动化：`pnpm ratchets:check`、`pnpm typecheck`、`pnpm build`、`test/ui-13-v6-shell-and-yakul.test.ts`、`test/inbox-and-tasks-alignment.test.ts`、`test/ui-12-delivery-receipts.test.ts` 及 GitHub Actions CI（Linux + Windows Desktop Backend）全绿。
- 浏览器复测：Chromium `1440×900` 实测确认 Yakul 资产 200 加载、244px 侧栏无遮挡、双击/Enter 提交定时表单仅发 1 次请求、锁定项目后 `/stop` 原样发送、到期提醒可见且仅标记当前可见项、右侧抽屉三标签页与 `Esc` 逐层收起正常。
