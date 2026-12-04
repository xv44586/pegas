# EX-02 验证 Pi RPC 并解开 dsh 模型绑定依赖

## 用户结果

用可复跑的协议探针确定 Pegas V3 可以使用的 Pi 版本和首批模型配置。V2 适配器继续使用同一套模型协议映射，Pi 的绑定代码可在后续删除 dsh 时独立保留。

## 验收

- [x] `python3 scripts/verify-pi-rpc-protocol.py` 的 4 项检查使用真实 Pi 和本地模型响应，覆盖串行工具、插话应用、挂起边界、退出顺序与会话恢复。
- [x] `pnpm exec tsx scripts/probe-pi-rpc.ts` 验证当前日常模型与用量。测试过程使用临时数据和会话目录。
- [x] `pnpm check` 通过。68 个文件，283 项通过，1 项跳过。Smoke 和 ratchets 通过。
- [x] 独立审查发现全缓存输入统计和两个模型客户端的网关路径偏差。修复后使用 Pi 和本地服务复测标准、自定义端点及全缓存输入，复审通过。

## 边界与回退

本任务交付 Phase 0 证据及协议映射提取。Phase 1 接入 RunManager、SQLite 审批状态、UI 与实际续跑。Phase 2 执行旧链路删除与重置。

撤销本分支提交可回退。临时探针状态可在退出后移除。
