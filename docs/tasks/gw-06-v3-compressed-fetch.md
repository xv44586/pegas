# GW-06：Playwright 网页读取支持压缩响应与解压容量防线

## 1. Feature ID 与目标用户结果

- **Feature ID**：`GW-06`
- **目标用户结果**：受管 Playwright 网页读取（`fetchPlaywrightPage`）在向已授权公开 HTTPS 站点发起请求时，声明 `Accept-Encoding: gzip, deflate, br` 并透明解压 `gzip` / `deflate` / `br` / `identity` 响应，避免因站点默认返回压缩正文而读取失败；同时在解压器层与数据流层双重限制解压后体积不超过 `1 MiB`，防止单块 zip-bomb 内存放大。

## 2. 验收条件

1. `fetchPlaywrightPage` 请求头包含 `accept-encoding: gzip, deflate, br`。
2. 正确解压 `gzip`、`deflate`、`br` 与 `identity` 的 `text/html` / `text/plain` 响应并返回原始字节。
3. 拒绝未知或叠加编码（如 `zstd`、`gzip, br`）并销毁上游响应流。
4. 为 `createGunzip` / `createInflate` / `createBrotliDecompress` 显式传入 `{ maxOutputLength: maxResponseBytes + 1 }`，对超过 `1 MiB` 的压缩 zip-bomb 或未压缩响应立即销毁上游流并拒绝（统一抛出 `Page exceeded the size limit.`）。
5. `test/gw-06-v3-playwright-browser.test.ts` 覆盖上述所有路径，`pnpm check` 与 `pnpm ratchets:check` 全绿。

## 3. 非目标

- 不放宽既有 HTTPS 精确 URL 授权、公网 IP 校验、同源 Cookie 重定向限制或 `text/html` / `text/plain` MIME 校验。
- 不支持多段叠加 `Content-Encoding` 或非标准压缩算法。
- 不修改表单提交（`postPlaywrightForm`）或浏览器进程管理。

## 4. 数据、权限与架构边界

- 仅修改 `server/src/mcp/playwright-page-policy.ts` 下载解码路径，不涉及 SQLite schema、权限策略或外部副作用扩展。
- 解压流出错或触发 `ERR_BUFFER_TOO_LARGE` / 超限时，立即同时销毁上游 `response` 与解压流，避免句柄与内存泄漏。

## 5. 验证证据

- `test/gw-06-v3-playwright-browser.test.ts`：26/26 通过（新增 `gzip`、`deflate`、`br`、`identity` 解压、未知/叠加编码拒绝、三种压缩算法 4 MiB zip-bomb 拒绝与上游销毁校验、未压缩 1 MiB+1 拒绝共 10 条用例）。
- 完整门禁（`pnpm check` + `pnpm ratchets:check`）：
  - `pnpm typecheck`（`contracts` / `desktop` / `server` / `web`）：4/4 通过。
  - `vitest run`：94 个测试文件通过、11 个环境条件跳过、0 失败（共 691 条通过、35 条跳过、0 失败；含 `architecture-guard`、`lesson-guard` 与 26/26 `gw-06-v3-playwright-browser.test.ts`）。
  - `pnpm ratchets:check`：通过（4 rules, 788 file checks）。
