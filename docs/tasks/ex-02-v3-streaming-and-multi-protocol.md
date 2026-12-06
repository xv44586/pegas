# EX-02 Pi RPC 空闲心跳超时、实时流式输出与多协议解绑

## 用户结果

长时间运行的编码、网页抓取或桌面任务不再在 120 秒被强杀；用户能在对话流与任务详情页实时看到模型流式输出（`text_delta`）和当前正在执行的工具（`tool_start`）；同时支持 `openai-chat`、`openai-responses`、`anthropic`、`gemini` 多协议与经安全校验的自定义请求头透传。

## 验收条件

- [x] `server/src/executor/adapters/pi-rpc-adapter.ts` 将一次性 120s 墙钟定时器改为可重置的空闲心跳超时（收到任意 RPC 事件时重置，另设 15 分钟总时长上限），并有回归测试验证活跃流式输出跨过单步窗口不被误杀、真正卡死的进程会被及时终止。
- [x] `pi-rpc-adapter.ts` 实时转发 `message_update`（`text_delta`）事件，流式缓冲边界保护单 token 凭证、多 token `Bearer`/`Basic` 鉴权头与多行 PEM `PRIVATE KEY` 块不被跨 chunk 切裂泄漏，并在 `tool_execution_start` 到达时即时 yield `tool_start`，在 `tool_execution_end` 时 yield `tool_end`。
- [x] `pi-rpc-adapter.ts` 与 `pi-model.ts` 解绑 `openai-chat` 唯一限制，支持 `openai-chat`、`openai-responses`、`anthropic`、`gemini` 与对应协议的 `authMode` 校验（拒绝不匹配的 `authMode`），并对 `customHeaders` 强制拦截 CRLF/控制字符、hop-by-hop 头及 `Authorization`/`Host`/`Content-Length` 等覆写头。
- [x] `healthCheck` 支持 Pi `>= 1.7.0`（1.x）并在版本不兼容时返回 `V3 Pi RPC requires Pi >= 1.7.0 (1.x).`。
- [x] 全仓 `pnpm check` 与 `pnpm ratchets:check` 全绿。

## 非目标

- 不改变 `LESSON-09` 最终交付只取助手正文与工具回执的投影契约。
- 不改变带图任务的视觉模型授权检查与权限边界。

## 数据、权限与架构边界

- 所有透传给前端的 `text_delta` 必须经过 `PrivacyMasker` 脱敏，且仅取 `text_delta`（不泄漏思考块与原始工具参数）。
- `customHeaders` 拒绝任何注入控制字符、传输层 hop-by-hop 头和鉴权/主机覆写头。
- `pi-rpc-adapter.ts` 严格控制在 500 行架构红线以内。

## 失败恢复与回滚方式

回退本任务提交即可恢复旧超时与协议限制；无数据库 Schema 变更。

## 验证证据（2026-12-06，macOS 本机）

- `pnpm typecheck`（`@pegas/contracts` / `desktop` / `server` / `web`）全绿。
- `pnpm ratchets:check`：4 条规则 / 788 文件检查全部通过（`OK`）；`pi-rpc-adapter.ts` 共 490 行（`<= 500` 行架构红线）。
- 全仓 Vitest 回归（94 非跳过测试文件 / 105 总文件）：685 passed / 35 skipped / 0 failed（含 `test/pi-rpc-adapter.test.ts` 16/16 覆盖 `Bearer`/`Basic` + 多行 PEM 流式脱敏、空闲心跳超时重置与卡死终止、即时 `tool_start`、多协议 `startPiRpcRun`、`authMode` 与 `customHeaders` 校验、`healthCheck` `>= 1.7.0 (1.x)`，以及 `architecture-guard`、`lesson-guard`、`ops-03-upgrade-recovery`）。

