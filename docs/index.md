# Pegas 文档导航

| 你想了解什么 | 入口 |
| :--- | :--- |
| 2.8.0 交付了什么，哪些场景已验证 | [2.8.0 发布说明](release-notes-v2-8-0.md) |
| V3 计划怎样实施与验收 | [V3 精简架构与实施顺序](v3-slim-architecture.md) · [V3 验收清单](v3-acceptance-checklist.md) |
| 如何使用对话、事项聚焦和收件箱 | [V5 统一对话与单事聚焦](ui-ux-v5-unified-thread-architecture.md) · [V5 静态原型](assets/ui-ux-v5-prototype.html) |
| V6.0 / V6.1 UI/UX 规格（V6.0 前端收敛与 Yakul 形象已于 v2.9.0 落地，V6.1 后端增量已落地） | [V6 交互与信息架构规格](ui-ux-v6-design-spec.md) · [V6 可交互原型](assets/ui-ux-v6-prototype.html) |
| V7 三态建模、纯净主对话、Codex 式 Session 与 Harness 定稿规格（待分期实施） | [V7 交互与 Harness 规格](ui-ux-v7-design-spec.md) · [V7 可交互原型](assets/ui-ux-v7-prototype.html) |
| 系统边界、数据归属和恢复规则 | [总体架构](architecture.md) · [Feature Map](feature-map.md) |
| 如何运行桌面端，或升级服务与处理失败 | [桌面运行指南](desktop-client-guide.md) · [升级与回滚](upgrade-and-rollback.md) |
| 如何协作和查验交付 | [仓库规则](../AGENTS.md) · [任务单](tasks/) · [工程待办](engineering-todo.md) · [工程教训](../LESSONS.md) |

## 专题设计

- [路由与记忆](router-memory-design.md)记录 Router、记忆来源和模型网关的演进设计。
- [Always-On 原语](always-on-primitives.md)记录事件队列、调度和风控的设计背景。
- [Worker Profile 与 MCP](worker-profile-mcp.md)记录工具与角色边界。[旧书桌](desk-mechanism-design.md)保留 V2 设计，退役范围见 [DSK-01](tasks/dsk-01-retire-desk.md)。
- [V4 交互设计](ui-ux-design.md)及其[静态原型](assets/ui-ux-v4-prototype.html)保留早期 Task-First 设计与视觉交互参考。现行页面分工以 V5 文档为准。

专题和原型保留设计过程。查当前行为时，优先使用总体架构、Feature Map、仓库代码和测试。

- [浏览器有头 / CDP 热接管评估](browser-cdp-handoff-eval.md)记录 V6.1 浏览器交互模型评估结论。
