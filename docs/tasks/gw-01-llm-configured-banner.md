# GW-01：修复已配置无密钥/本地网关渠道时仍提示“尚未配置大模型渠道”的气泡

- **Feature ID**: `GW-01`
- **分支**: `fix/gw-01-llm-configured-banner`
- **基线 Commit**: `64c46d9`
- **目标用户结果**: 当用户已配置可正常对话和执行任务的大模型渠道（含本机/局域网网关如 Magpie `127.0.0.1:3425`、`authMode: 'none'` 本地模型如 Ollama，或通过自定义请求头鉴权的渠道）时，主对话顶部的「尚未配置大模型渠道」提示气泡自动消失；仅在当前主用渠道确实未配置凭据且不是无鉴权/本地网关时展示该引导。

## 验收条件

1. `SettingsService.getPublic()` 返回 `llmConfigured: boolean`（同时保持 `hasApiKey` 语义不变，仅反映是否已存 API Key 字符串）：
   - 存在非空 `apiKey` 且 `baseUrl` / `model` 非空 -> `llmConfigured: true`
   - `authMode === 'none'` 且 `baseUrl` / `model` 非空 -> `llmConfigured: true`
   - `baseUrl` 指向本机回环或私网网关（`localhost`、`127.0.0.0/8`、`::1`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`*.local`）且 `model` 非空 -> `llmConfigured: true`
   - `customHeaders` 含非空头且 `baseUrl` / `model` 非空 -> `llmConfigured: true`
   - 默认全新安装态（`https://api.openai.com/v1`，空 `apiKey`，非 `none`，无 `customHeaders`）或公网端点空 `apiKey` -> `llmConfigured: false`
2. Web 端 `useWorkspaceData` 与 `ConversationPage` 依据 `llmConfigured`（向后兼容旧响应回退 `hasApiKey`）决定是否显示「尚未配置大模型渠道」卡片；当 `llmConfigured === true` 且 `hasApiKey === false` 时不渲染该气泡，当 `llmConfigured === false` 时正常渲染。
3. `ProviderPoolPanel` 在 `authMode === 'none'` 且未填 Key 时显示「（无鉴权，可留空）」而非琥珀色「（未配置）」。
4. 自动化测试覆盖上述服务端 SQLite/HTTP `/v1/settings` 回归与前端渲染回归，`pnpm check` 全绿。

## 非目标

- 不改变 `hasApiKey` 字段的既有语义（仍准确表示是否已存储 API Key，避免破坏 `ProviderPoolPanel` 掩码显示与既有调用方）。
- 不修改 Pi RPC 执行器的 `authMode` 协议校验逻辑。
- 不引入新的数据库表或 Migration。

## 数据、权限与架构边界

- 仅扩展 `PublicRuntimeSettings` 响应只读派生字段 `llmConfigured`，不改动 SQLite schema 与 `settings.runtime.v2` 存储结构。
- 主用渠道就绪判定收口在服务端权威实现 `server/src/domain/settings-service.ts`，前端仅消费服务端结论（保留 `?? r.settings.hasApiKey` 兼容旧 mock）。
