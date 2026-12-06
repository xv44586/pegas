# OPS-01 Telegram 测试消息反馈

目标：测试消息在有限时间内返回可操作的结果，配置加载失败不以空代理设置发起发送。

验收：配置加载失败显示错误并禁用保存/测试；测试请求 20 秒超时并提示核对是否送达；服务端单次发送不隐式重试、不跟随重定向；失败提示不包含 Token、代理凭据或底层命令；回归单测通过。

边界：复用 SettingsService 和现有测试 API；不改变通知投递、数据库或运行中的应用。不读取真实凭据，不主动向真实 Telegram 发送消息。

失败恢复：响应丢失提示先核对 Telegram，不能承诺未送达或自动重发。兼容既有草稿及已保存 Token；回滚撤销本任务文件修改，无迁移。

验证结果：已在 Node v24.22.1 环境下完成完整 `pnpm check`：`@pegas/contracts` 构建及 `contracts`/`server`/`web`/`desktop` 全包 `tsc --noEmit` 通过；Vitest 全量 104 个测试文件通过（11 个依赖实机/浏览器的文件按条件跳过），共 744/744 执行用例通过（含 `test/telegram-test-feedback.test.ts` 11/11、`test/telegram-test-client.test.ts` 4/4、架构守卫与 lesson guard）。测试请求使用模拟传输与 SSR 组件断言，未发送真实 Telegram 消息。

状态：DONE。已在独立 worktree 完成复审优化（调整 `client.ts` import 位置、补齐 `404`/`500`/`200+error_code` 与按钮禁用态单测、规范 `feature-map.md` 证据列）并基于最新 `main` 通过完整门禁。真实网络、Bot Token 与收件人配置仍需实机验证。
