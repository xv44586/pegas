# UI-11 交付本地图片与安全 SVG 预览

基线 `681aa47`（分支 `feat/ui-11-delivery-image-preview`）。在 `UI-11` 交付文件预览与 `UI-12` 单事聚焦对话交付卡片中，支持安全渲染与放大预览本次交付明确引用的本地图片（PNG、JPEG、WebP、GIF 与三层防 XSS 加固的 SVG），同时打通「实时现场」及主对话交付卡片中本地文本/图片链接的点击预览。

## 目标与验收条件

- **Feature ID**：`UI-11`（并接入 `UI-12` 单事聚焦交付与主对话交付卡片）。
- **验收条件**：
  - [x] 交付 Markdown 中的本地位图（`.png` / `.jpg` / `.jpeg` / `.webp` / `.gif`）和 `.svg` 语法（`![alt](path)` 与引用式 `![alt][id]`）可在「实时现场」（`FocusTurnCard`）、主对话交付卡（`DeliveryVersionCard`）和交付详情面板（`InboxDeliveryContent`）中通过带鉴权的接口内联渲染，并支持点击放大（Lightbox）。
  - [x] 本地图片与文本链接（`[label](path)`、引用链接、`file:///...`、行内代码 `` `path` ``）在「实时现场」与交付详情中均可点击打开对应预览弹窗。
  - [x] 远程 `http(s)://`、`data:`、`javascript:` 等图片继续被前端严格拦截，不发出任何外链请求，也不渲染 `<img>`。
  - [x] `.svg` 具备三层防 XSS 纵深防护：后端严格校验 UTF-8 SVG 内容并拦截危险标签/事件/脚本 URI/外部 URL/`<!DOCTYPE>`/`<!ENTITY>`；接口响应头带 `Content-Security-Policy: sandbox; default-src 'none'`、`Content-Disposition: attachment` 与 `X-Content-Type-Options: nosniff`；前端禁止对 SVG 创建同源 `blob:` URL，强制转为 `data:image/svg+xml;base64,...` 放进隔离 `<img>`。
  - [x] 后端继续保持仅认证请求、仅限当前生效 Run 受管目录、必须在交付 Markdown 中明确引用、防隐藏文件与越界软链的访问边界；位图上限 10 MiB、SVG 上限 2 MiB、文本上限 1 MiB。

## 验证证据

- `pnpm --filter @pegas/contracts build`：通过。
- `pnpm --filter @pegas/web build`：通过（Vite 生产构建）。
- `pnpm --filter @pegas/server build`：通过。
- `pnpm --filter '!@pegas/desktop' -r typecheck`：通过（`contracts`、`web`、`server`）。
- `pnpm ratchets:check`：通过（4 项规则、860 次文件检查，含 `web/src` 单文件 `<= 400` 行、`no-silent-catch`、`no-explicit-any` 与 `no-ts-suppress`）。
- `pnpm test`：105 个测试文件通过（752 个用例通过，35 个用例按环境门控跳过；含 `test/inbox-delivery-file.test.ts` 4/4、`test/inbox-markdown.test.ts` 4/4、`test/architecture-guard.test.ts`、`test/lesson-guard.test.ts`）；3 个桌面端测试文件（`test/dsk-04-setup-doctor.test.ts`、`test/dsk-04-desktop-hardening.test.ts`、`test/dsk-04-desktop-package.test.ts`）因遵循 `AGENTS.md` §2.5 未在非桌面端 worktree 安装 `desktop/` 依赖而失败，需在合入主干或 CI 阶段补齐桌面端全量门禁，且尚未进行真实 Chromium 浏览器交互式手工冒烟验证。

## 非目标

- 不提供通用磁盘文件浏览器或读取未在交付正文中引用的工作区图片。
- 不支持自动加载远程 `http(s)://` 图片。
- 不涉及 SQLite schema 变更或权限模型扩张。

## 数据、权限与架构边界

- 只读预览路径：`GET /v1/deliveries/:eventId/file?path=...` 仍受 Bearer Token 鉴权与 V3 `activeRunId` 当前 Run 门控约束。
- 契约层在 `packages/contracts/src/delivery-file.ts` 统一识别文本与图片路径，保持 `deliveryTextPath` 向后兼容。
- 桌面端 CSP（`img-src 'self' data: blob:`）已兼容位图 `blob:` 与 SVG `data:image/svg+xml;base64,...`。

## 失败恢复与回滚

- 纯只读扩展，无数据库迁移、无持久化状态写入、无外部副作用；加载失败时展示非阻塞降级提示。
- 回滚方式：撤销本分支提交并重新构建 `@pegas/contracts` 与 `@pegas/web` 即可恢复原只读文本预览行为。
