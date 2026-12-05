# GW-06 · V3 Playwright 网页能力

基线 `1f503bc`。目标是让 Worker 经当前 Run 的 Local Bridge 打开公开网页，随后复用用户在 Pegas 独立浏览器内建立的登录态。用户应能继续日常浏览，任务结束或急停后 Pegas 应能确认自己的浏览器已退出。

## 验收

- 普通开发任务和目录检索均不启动浏览器。浏览器由 Pegas 托管，下载和初始化分别记录。已安装时，首次调用按 AC-3.1 限时启动。安装缺失或浏览器不可用时，其他能力继续工作。
- 未登录任务使用独立临时上下文。验证两个真实 Run 的状态互不可见，页面跳转不能扩大网页访问范围，成功读入网页在交给 Worker 前记录事项污点。网页内容引出的文件写入沿用现有审批。
- 具备登录态的浏览器由桌面本地用户打开，和 Worker 共用排他租约。真实网页登录、跨重启复用、进程退出后交棒、密码和浏览器凭据不进入模型上下文均属于 AC-3.2。
- 失联、取消、空闲和急停均需确认实际浏览器已退出。未确认退出时保留资源占用。验证 Chromium 的进程组与 MCP 进程组分离时仍可回收。

## 权限与恢复

沿用 Local Bridge 鉴权、SQLite 当前 Run、外部内容污点和写入审批。浏览器访问目标必须由服务端授权。通用脚本求值、任意文件读写、登录表单操作和 CDP 不进入 Worker 工具目录。读网页须限制实际出站目的地，Chromium 的源站匹配选项仅作为辅助配置。

安装目录按版本隔离。安装或资源回收出错时报告可执行的下一步，由本地用户决定重试。回滚由上一候选继续服务，避免改动已有用户浏览器和 V2 数据。本次改动不包含原生桌面操控或 Telegram。

### 受审批的浏览器提交

基线 `dfd29c9`。用户在浏览器登记中提供同源的 HTTPS 表单页面、POST 动作、业务字段、可选防伪字段和成功条件。Worker 只能向登记表单提交受限文本值。申请时用当前 Pegas 登录资料验证页面结构和登录会话，审批卡显示确切页面、目标和业务字段。默认档和自动档均需批准，只读档不能申请。

批准后以原审批票据在同一份持久化登录资料上重新取得排他租约。重新核对实时登记、登录会话和表单关键结构，验证 Chromium 生成的一次原生 POST 后通过固定地址的 TLS 连接派发。浏览器仍采用禁网的 Worker 环境。防伪值和 Cookie 仅在这次请求的服务端内存中使用。已认领但未确认接受的操作进入待核对。确认由服务器保存回执与污点。联测使用合成表单和隔离资料，覆盖会话切换、配置与表单漂移、结果不明、急停和重启。

当前闭环针对可验证的普通 HTML 表单。站点脚本、登录凭据录入、文件上传和自定义请求保持禁用。回退时结束受管浏览器，并从事项核对已派发的动作。

Chromium 退出时可能先移除资料锁，其进程组稍后才退出。若资料锁已失去身份绑定，服务在有限窗口内等待进程组自行消失。确认进程组退出才释放 SQLite 租约。

验证候选 `1a0428c`。真实 Pi 1.7.0 与 Chromium 通过现有 HTTP 审批及 SQLite 票据联测。批准前零 POST，并发批准只创建一轮续跑，批准后精确发送一次。只读档、撤权、桌面重开、账号或表单变化均未发出 POST。远端断线与急停留下待核对记录。本轮继续申请第二次提交时再次挂起。删除隔离 Session 并切换模型后，第二次批准继续使用原字段，事项污点保留，模型夹具只收到三个 Worker 请求。

本地及独立全量均通过 95 个文件、586 项测试，跳过 1 项 Windows 打包测试。独立联测使用实际 TLS 连接到隔离站点，验证证书域名、完整表单字节、一次接受回执与一次断线待核对。Chromium 退出回归在资料锁移除后仍保持租约，确认 850ms 后退出才释放。V3 源码与编译冒烟、4 条规则的 826 项检查通过。Chromium 使用隔离测试凭据存储，真实站点和系统钥匙串按 AC-3.2 另行验收。

在用户持有的 `registry.yaml` 中登记表单。账号标签出现在审批卡。表单页面上的账号标记必须与 `accountMarkerText` 精确匹配。将 `authCookies` 设为该服务实际用于表单提交认证的 Cookie 名称。Pegas 同时校验登录资料的桌面代次、有密钥的会话摘要和表单结构。打开桌面登录窗口会让待审批表单重新申请。普通偏好 Cookie 不参与业务字段的凭据文本检查。服务端协议字段仅支持显式登记的防伪字段。选择能区分接受与失败的 HTTP 201、204 或确切的同源 303 回执地址，Pegas 不跟随跳转。

```yaml
version: 3
playwright:
  forms:
    create_note:
      page: https://portal.example.com/notes/new
      action: https://portal.example.com/notes
      formId: note-form
      accountMarkerId: current-account
      accountMarkerText: Personal workspace
      accountLabel: 个人工作区
      authCookies: [session]
      fields: [title, body]
      csrfField: _csrf
      accepted:
        status: 303
        location: https://portal.example.com/notes/received
profiles:
  general:
    mcp: [pegas-browser-profile]
```

### 登录资料实施基线 `b162381`

桌面主进程经 Local Bridge 发起用户手动登录。后台认证读取只接受显式登记的全文 URL，不把登录页的操控权交给 Worker。手动浏览和读取占用同一个资料目录的排他租约。状态变更先写磁盘，重启只回收实际浏览器进程组已消失的租约。测试覆盖启动中断、两个拥有者并发、手动关闭、跑完释放以及重启后持久 Cookie。首次开发验证使用隔离网站夹具和测试资料。真实账号、系统钥匙串弹窗由用户掌控。

## 候选使用

在隔离候选的 `PEGAS_HOME` 中创建或合并以下 `registry.yaml` 配置，限制为当前用户读写。随后用同一数据目录运行 `pnpm --filter @pegas/server browser:install`，再启动 V3 候选。

```yaml
version: 3
playwright:
  pages:
    - https://example.com/
profiles:
  general:
    mcp:
      - pegas-playwright
```

匿名和认证读取均支持已登记的服务端 HTML 和纯文本。即使是 GET，也只登记明确知道用于读取的页面。查询字符串和 HTTP 跳转目标各自需要与登记 URL 一致。认证页面在 `playwright.signedInPages` 登记完整地址，并把 `pegas-browser-profile` 加进对应 profile 的 `mcp`。在本地桌面菜单选择「浏览器 → 打开登录窗口」，登录后选择「完成登录并关闭」。若前一个服务在识别 PID 前中断，这个关闭操作还会检查系统进程和浏览器的独占标记，核验安全后恢复交接。

SQLite 的 `browser.profile.lease` 记录当前租约令牌、服务 PID 和已核验的 Chromium PID。取得、发布和释放均使用同一个事务边界。关闭后切回上一候选可回退功能，独立浏览器资料仍保存在数据目录内。

## 候选证据

- macOS arm64 在隔离目录用官方安装器下载 Chromium 1255 和 FFmpeg 1013，共约 30 秒。启用沙箱的浏览器实测冷启动 421–498 毫秒。日常浏览器和 V2 数据均未参与。
- 用两个真实 MCP stdio 连接并行读取公开 HTTPS 页面，两个 Run 各自使用一个 Chromium 进程组。正文和事项污点均返回，目录检索、未登记路径和未登记查询参数均未启动浏览器。
- 并发复测发现 macOS 进程组探测在退出期间可能短暂返回 `EPERM`。回收保持该进程组未确认的状态，重新验证直至取得退出证据。补充故障注入回归，并在修复后重复三个双 Run 场景，确认六个 Chromium 进程组均退出。
- 桌面 staging 产物使用 Electron 45.6.1 自带 Node 运行安装检查和真实 MCP runner，限定 PATH 为系统路径，读到网页正文并确认浏览器退出。此项覆盖运行时路径。桌面界面和独立登录资料仍按 AC-3.2 实测。
- 独立复审用正式 staging 目录启动服务，分别以 Node 和 Electron 内置 Node 驱动真实 Pi 1.7.0。模型响应由本地 OpenAI Chat SSE 协议 fixture 提供，网页正文来自真实 HTTPS 页面。两次均验证目录检索未启动浏览器，工具调用把正文送回 Pi，浏览器退出。复查两份 SQLite 均保存了对应完成事项唯一的 `pegas-playwright/read_page` 污点。
- SDK 初始化超时时也会发起关闭。回归覆盖 SDK 的初始化超时与底层关闭拒绝同时发生，服务端继续存活，底层未确认退出的信息留给进程管理器。
- 实际 stdio runner 和 Chromium 使用受控 HTML 复验自动跳转。页面触发的第二地址没有发出 HTTPS 请求，切到错误页的快照返回错误。随后显式请求已授权的第二地址，成功读到正文。
- `pnpm check` 84 个文件通过，411 项通过、1 项 Windows 用例跳过。`pnpm smoke`、`pnpm smoke --dist`、`pnpm ratchets:check` 和 diff 检查通过。

## 登录资料验收证据

公开站点、桌面重启、登出及凭据审计的最新实测见 [GW-06 会话交接](gw-06-v3-session-cookie-handoff.md#候选证据)。

- 实际 Chromium 通过合成登录表单获取持久 HttpOnly Cookie。手动窗口拥有登录资料时，当前 Run 读取被拒绝，未产生认证请求。关闭并确认进程组退出后，重开 SQLite 和 Chromium，再读已登记的认证正文。仅一次授权请求使用 Cookie，正文中回显的合成凭据已脱敏。手动和后台各自进程组均确认退出。
- 独立复审用 staged 服务、真实 Pi 和 Chromium 访问本地 TLS 夹具。复验服务重启后 SQLite 持久记录的事项污点、两个浏览器进程组退出、错误凭据无法恢复未知租约、授权桌面可以恢复。回归覆盖两个 SQLite 连接争用同一个旧租约、只允许拥有者停止、取消未开始的安装、同源跳转和 Cookie 作用范围。完整门禁 85 个文件通过，417 项通过、1 项 Windows 用例跳过。源码、编译产物冒烟和棘轮通过。
- 生产代码使用浏览器的系统凭据存储，合成登录验证使用隔离的测试存储。真实站点登录及系统钥匙串由用户在桌面完成。全局急停按 AC-4.4 独立复验。
