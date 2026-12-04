# Pegas 文档导航

| 你想了解什么 | 入口 |
| :--- | :--- |
| 2.8.0 交付了什么，哪些场景已验证 | [2.8.0 发布说明](release-notes-v2-8-0.md) |
| 如何使用对话、事项聚焦和收件箱 | [V5 统一对话与单事聚焦](ui-ux-v5-unified-thread-architecture.md) · [V5 静态原型](assets/ui-ux-v5-prototype.html) |
| 系统边界、数据归属和恢复规则 | [总体架构](architecture.md) · [Feature Map](feature-map.md) |
| 如何运行桌面端，或升级服务与处理失败 | [桌面运行指南](desktop-client-guide.md) · [升级与回滚](upgrade-and-rollback.md) |
| 如何协作和查验交付 | [仓库规则](../AGENTS.md) · [任务单](tasks/) · [工程待办](engineering-todo.md) · [工程教训](../LESSONS.md) |

## 专题设计

- [路由与记忆](router-memory-design.md)记录 Router、记忆来源和模型网关的演进设计。
- [Always-On 原语](always-on-primitives.md)记录事件队列、调度和风控的设计背景。
- [书桌](desk-mechanism-design.md)和 [Worker Profile 与 MCP](worker-profile-mcp.md)记录各自专题的设计边界。
- [V4 交互设计](ui-ux-design.md)及其[静态原型](assets/ui-ux-v4-prototype.html)保留早期 Task-First 设计与视觉交互参考。现行页面分工以 V5 文档为准。

专题和原型保留设计过程。查当前行为时，优先使用总体架构、Feature Map、仓库代码和测试。
