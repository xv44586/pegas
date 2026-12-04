# Pegas 2.8.0 发布说明

2.8.0 将对话、事项与常驻运行统一到同一条可回读的链路。此说明对应 2026-12-04 已合入的[代码基线](https://github.com/xv44586/pegas/commit/480d263b33d8830110569d8d630c2c3354fabea2)。[对应 CI](https://github.com/xv44586/pegas/actions/runs/47261394833)

## 用户可见变化

- **从对话读懂事项**。全局时间线承接发起和交付，进入事项后可按轮次查看指令、执行、结果和产物。完成的事项离开活动条，历史仍从交付卡和任务库进入。归档只影响展示。 [V5 交互设计](ui-ux-v5-unified-thread-architecture.md) · [对话 #3](https://github.com/xv44586/pegas/pull/3) · [反馈 #14](https://github.com/xv44586/pegas/pull/14) · [界面层级 #20](https://github.com/xv44586/pegas/pull/20)
- **后台工作可恢复**。持久队列重启后恢复待运行事项。审批和预算继续操作校验当前轮次，安全地处理已失效的审批。 [调度 #4](https://github.com/xv44586/pegas/pull/4) · [审批 #13](https://github.com/xv44586/pegas/pull/13)
- **收紧执行和数据边界**。Bridge 请求按项目与 Run 授权，失败工作区保留用户已有内容。出站上下文、实时指令与 Telegram 文本经过脱敏。模型提议的记忆进入候选，用户确认后才生效。 [Bridge #5](https://github.com/xv44586/pegas/pull/5) · [工作区 #6](https://github.com/xv44586/pegas/pull/6) · [脱敏 #17](https://github.com/xv44586/pegas/pull/17) · [记忆 #18](https://github.com/xv44586/pegas/pull/18)
- **打包与切换可核验**。桌面包自带 Web、后端与迁移。服务升级先验证隔离候选和进程身份，确认旧服务退出后备份 SQLite。激活前失败可按条件回滚。 [桌面 #11](https://github.com/xv44586/pegas/pull/11) · [升级 #15](https://github.com/xv44586/pegas/pull/15) · [Windows #19](https://github.com/xv44586/pegas/pull/19)

## 兼容与验证

- SQLite 011 新增可空轮次和 UI 归档字段。012 为计划到期查询增加索引，原调度发生键保持兼容。已有数据的读取、归档迁移和重启恢复有回归测试。使用部署方提供的进程管理命令前，参阅[升级与回滚](upgrade-and-rollback.md)。
- 主分支通过类型检查、构建、棘轮和冒烟。浏览器实测覆盖对话到事项的多轮回读。真实进程测试覆盖同版本切换、候选失败及 SQLite 回滚。桌面验证包含 macOS 未签名应用的渲染、鉴权与重启，及 Windows 未签名包的后端启动和单实例保护。
- 仍待实测的范围包括真实 Telegram 及执行器跨端并发、长历史性能指标和签名安装包。更多实施状态见 [Feature Map](feature-map.md)。
