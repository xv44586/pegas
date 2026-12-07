# UI-13：主对话与顶栏降噪（移出干扰卡片、静默前台通知、收敛急停入口）

- **Feature ID**: `UI-13`（同步收敛 `UI-02`、退役 `UI-04`）
- **分支**: `fix/ui-13-extract-chat-top-cards`
- **目标用户结果**:
  1. 主对话页恢复纯粹的对话流，不再出现顶部常驻卡片（`DailyBriefingCard` / `OutboxRemindersCard`）、跨线程的权限审批大卡、`LiveActionTray`、后台任务提问表单（`WorkerClarificationCard`）以及 Watchdog 告警卡片（`WatchdogNoticeCard`）。
  2. 闲聊回复底部的「误判？转为后台任务执行」改为悬停/聚焦时渐显，减少日常对话视觉噪声。
  3. 顶栏右侧铃铛图标（`NotificationsBell`）统一聚合待处理审批、待澄清任务与未读通知角标，点击打开 `NotificationsModal` 查看详情、直达对应任务抽屉或批量已读，并内嵌每日早报。
  4. 客户端系统/浏览器通知仅在页面处于后台（`document.hidden`）时触发，前台操作零弹窗打断。
  5. 物理移除顶栏中央 `DynamicCapsule` 与输入框内重复且每秒轮询的 `ComposerEmergencyStatus`，统一由顶栏「连接恢复中」离线徽标与按需显示的 `EmergencyStopButton` 承接。

## 验收条件

1. `ConversationPage` 与 `ConversationFeedItem` 不渲染 `DailyBriefingCard`、`OutboxRemindersCard`、`LiveActionTray`、权限审批卡片、`WorkerClarificationCard` 与 `WatchdogNoticeCard`；闲聊回复「误判？转为后台任务执行」默认隐藏、仅 `group-hover` / `focus-visible` 显示。
2. `NotificationsModal` 在有待审批或待澄清任务时渲染「待你处理」区域支持一键跳转，`NotificationsBell` 角标统计待处理 + 未读总数。
3. `dispatchClientNotification` 在页面可见（`isPageHidden: false`）时返回 `'skipped'`，仅后台时推送。
4. 物理移除 `DynamicCapsule.tsx` 与 `ComposerEmergencyStatus.tsx`；`EmergencyStopButton` 空闲不渲染、仅在有运行中任务 / CUA 活跃 / 已急停 / 未确认时显示且无空闲定时轮询。
5. `pnpm ratchets:check`、类型检查、`@pegas/web build` 与全部相关测试通过。

## 非目标

- 不重构任务详情右侧抽屉内部交互（留待后续独立重构）。
- 不恢复已退役的独立 `InboxPage` / `BriefingPage`。
- 不修改后端 `/v1/briefing`、`/v1/inbox`、`/v1/ops/emergency` 或数据库表结构。
