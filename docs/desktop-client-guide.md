# Pegas 桌面客户端运行指南与选型记录

## 2.8.0 运行指南

桌面外壳复用 Pegas Web 界面。默认由 Electron 拉起打包的 Node 后端子进程，通过回环地址访问 HTTP 和 SSE。后端持有 SQLite，关闭窗口可保留托盘和后台运行。空闲约 60 秒后可销毁窗口，唤起时重新创建。

本机启动收到后端就绪信号后打开窗口并开始审批订阅。服务启动失败或 30 秒内未就绪时，桌面停止这次拉起的子进程并给出本地日志位置。

- **本机开发**。先准备 Electron 运行时和服务编译产物。使用 `pnpm build`，再用 `pnpm dev:desktop` 启动。若使用正在运行的 Vite 开发页面，从启动 Electron 的环境设置 `PEGAS_DESKTOP_DEV_URL`。本机模式应由桌面外壳或外部进程管理器至多有一方启动同一数据目录的服务。
- **远程连接**。在启动桌面端的环境设置 `PEGAS_REMOTE_URL` 和与服务一致的 `PEGAS_API_TOKEN`。桌面端使用远程 HTTP/SSE 端点，服务继续由部署侧管理。
- **打包**。使用 `pnpm --filter @pegas/desktop pack` 生成本平台解包应用。macOS 和 Windows 的安装包命令为 `pnpm --filter @pegas/desktop dist:mac` 及 `pnpm --filter @pegas/desktop dist:win`。构建产物位于 `desktop/release/`，包含 Web、后端 bundle 和 SQLite 迁移。
- **macOS 与 Windows V3 候选**。解包应用自带 Pi 1.7.0，并复用 Electron 45.6.1 内置的 Node 24 运行本地服务和 Pi。应用每次本地启动都从包内绝对路径校验并启动 Pi。验证候选时使用独立的 `PEGAS_HOME`。远程连接模式继续使用部署端的运行时。打包从锁定清单安装依赖，用户启动时可离线。
- **本机急停与恢复**。macOS 和 Windows 的托盘可以停止派发，并在应用核对执行端已经退出后恢复队列。远程连接时，恢复操作在运行服务的本机桌面执行。
- **macOS 审批通知实测**。将签名候选放到「应用程序」或用户的 `~/Applications`，用 Finder 或系统 `open` 启动。在 macOS 系统提示里允许通知。关闭窗口后触发新的审批，确认通知到达时原应用保留焦点，再从通知中心打开事项。使用隔离数据目录可验证旧审批深链。实测记录见 [DSK-04](tasks/dsk-04-v3-notification-deep-link.md#权限恢复和旧审批直达)。
- **菜单栏状态**。打开 Pegas 托盘菜单可同时查看运行中事项数、待审批数与桌面操控占用。关闭窗口后仍可查看。连接远端时菜单标出状态归属。出现「状态未知」时可从原菜单继续打开 Pegas。
- **桌面操控权限**。收到缺权限提示时，从当前事项点击「检查桌面操控权限」。macOS 安装包已携带签名 CuaDriver。也可在本地桌面的「偏好设置 → 通道与安全」查看状态。首次使用缺少权限时，「打开授权引导」会发起一项系统授权，由用户在系统设置批准。回到 Pegas 会复查。可继续设置屏幕录制权限，或关闭设置并从原事项重试观察。源码开发和独立服务沿用官方独立驱动。
- **数据与调试**。安装包资源与 `PEGAS_HOME` 数据目录分离。日志位于 `$PEGAS_HOME/logs/desktop.log`。本机后端绑定回环地址，渲染端通过受限 preload 获得连接配置。Windows 使用按数据目录派生的命名管道，macOS 和 Linux 使用 Unix socket。长数据目录通过用户私有的临时别名访问同一 socket。清理临时文件前应先停止使用该目录的 Pegas，重启时会重建缺失的别名。
- **验证范围**。macOS 未签名包验证了渲染、鉴权 REST/SSE 和重启后状态保留。Windows CI 验证未签名包的后端启动、鉴权与重复启动保护。签名、公证和完整安装体验仍待核验。 [发布说明](release-notes-v2-8-0.md)

## 历史选型记录

以下保留早期选型调研。2.8.0 实际采用 Electron 外壳加独立 Node 后端子进程，Web 实时连接使用 SSE。


调研日期：2026 年 11 月 29 日

**核心结论：** 截至 2026 年 11 月，主流桌面客户端架构已分化为**内置浏览器（Electron）**、**系统 WebView（Tauri v2 / Wails v3）与直连 GPU / 原生自绘（GPUI / MyGo / Flutter / Qt 6 / SwiftUI）三大阵营。系统 WebView 省下的是安装包体积与空闲基线，但重载 DOM 下内存仍可能反超 Electron；真正做到"体感极轻"的典范（如 [yetone/magpie](https://github.com/yetone/magpie)）靠的是激进的 WebView 生命周期管理与底层内存优化。落到个人 AI Agent 项目 `pegas-v2`（TypeScript \+ Zod 契约、单进程单用户、SQLite 单一事实源、已有 Web UI，主攻 macOS、后期兼顾 Windows），最稳妥的起步路线是以 Electron 主进程直载 TS Server（或 Tauri v2 薄壳 \+ 独立 TS Daemon）**，并严守"桌面壳与核心服务通过本地 HTTP/WS 协议解耦"的边界，为未来扩展 Windows 与智能设备入口留出零返工的平滑路径。

# **一、主流桌面客户端架构全景对比**

## **1\. 八大主流路线横向对比**

下表综合 2026 年公开基准实测数据（[Kanopy Labs 2026 对比](https://kanopylabs.com/blog/tauri-vs-electron-vs-flutter-desktop-apps)、[mizugeek 15 框架内存基准](https://zenn.dev/mizugeeks/articles/1019cf2353d343?locale=en)、[mygo.run 官方数据](https://mygo.run/) 与 [GPUI 架构调研](https://github.com/intendednull/buiy/blob/main/docs/prior-art/gpui/README.md)）：

| 框架 / 路线 | 渲染内核 | 典型安装包 | 空载 / 重载内存 | 核心优势 | 主要短板与风险 | 最佳适用场景 |
| :---- | :---- | :---- | :---- | :---- | :---- | :---- |
| **Electron** | 内置 Chromium \+ Node.js | \~106–165 MB | 90–180 MB / 512 MB | Web 生态天花板，三端渲染 100% 一致，调试、打包与自动更新极成熟 | 包体大、冷启动慢（1.5–3.0 s），多进程基线内存高，GC 与 DOM 重排易掉帧 | 复杂 IDE（VS Code）、重交互 AI/协作客户端（Claude Desktop、Codex）、强 Web 复用团队 |
| **Tauri v2** | Rust \+ OS WebView | \~1.1–3.8 MB | 25–40 MB / 739 MB | 体积极小、冷启动快（0.3–0.8 s），默认能力权限隔离，支持移动端扩展 | 跨平台 WebView 差异（WKWebView / WebView2 / WebKitGTK）；重 DOM 下内存不省 | 轻量工具、系统代理、安全敏感客户端、具备 Rust 能力的 Web 团队 |
| **Wails v3** | Go \+ OS WebView | \~5–15 MB | 30–50 MB / 684 MB | Go 单二进制易分发，并发网络与代理能力强，学习曲线低于 Rust（[2026-10 发布稳定版](https://finance.biggo.com/news/5cb7c3a9-8295-4aa7-bf62-aeff5d7643d5)） | 共享 OS WebView 兼容与长驻内存膨胀短板；macOS/Linux 需 CGo 链接系统库 | 本地网关 / CLI 伴侣应用（如 magpie）、运维面板、Go 后端主导团队 |
| [**MyGo**](https://github.com/egoist/mygo) | 纯 Go GPU 自绘（Metal/D3D/OpenGL）+ 系统 WebView 双模 | \~7–22 MB | \~44–70 MB（原生 UI） | **纯 Go 零 CGo** 跨平台编译；支持 GPU 原生 UI 与 WebView 混用；自带组件库与读屏无障碍，支持 iOS/Android（[mygo.run](https://mygo.run/)） | 2026 年 9 月刚发布（v0.10.0），高频迭代中，大型商用项目长期验证不足；Go 带 GC | Go 团队/独立开发者打造轻量工具、播放器、Markdown 编辑器（如 [ArcMD](https://github.com/Ciao1019/ArcMD)、[pinky](https://github.com/DIYgod/pinky)） |
| [**GPUI**](https://azukiazusa.dev/en/blog/gpui-todo-app/) **(Rust)** | Metal / DX11 / wgpu（迁移中） | \~15–40 MB | 极低–中（Discord 早期双账号演示约 290 MB） | 混合即时/保留模式 \+ GPU 着色器直绘，120 FPS 丝滑响应；[Discord 已选型重写 Electron 客户端](https://www.infoq.com/news/2026/11/discord-rust-rewrite-gpui-zed/) | Pre-1.0 频繁破坏性变更，重心绑定 Zed 内部（需靠 [gpui-kit](https://github.com/longbridge/gpui-kit) 或 [GPUI-CE](https://gpui-ce.github.io/)）；无内置组件；**缺 AccessKit 读屏无障碍** | 下一代代码编辑器（Zed）、高频输入终端、高帧率即时通讯与专业工作台 |
| **Flutter Desktop** | Dart \+ Impeller / Skia | \~18 MB | 45–70 MB / 364 MB | 自绘引擎三端完全一致，热重载效率高，重载内存显著优于 WebView 与 Electron | 非系统原生控件质感；多窗口与桌面级文本编辑需依赖第三方插件 | 移动 \+ 桌面五端同构产品、强视觉定制的中重度跨端应用 |
| **Qt 6 / Slint** | C++ / Rust 原生自绘 | \~10–40 MB | 20–50 MB / 133–174 MB | 重载工作台物理内存最低（Slint 133 MB，Qt 6 174 MB），工业级稳定性 | Qt 商业授权需合规评估；Slint 组件生态仍在成长，前端转岗门槛高 | 工业/音视频专业软件、嵌入式联动桌面端、极致内存受限场景 |
| **原生（SwiftUI / AppKit / WinUI）** | OS 原生图形栈 | \< 5 MB | 15–35 MB / 183–210 MB | 启动、动效、耗电、无障碍与系统集成（菜单栏、Spotlight）均为天花板 | 无法跨平台复用 UI 代码，双端维护人力翻倍 | Apple 生态独占精品软件、系统级效率工具 |

## **2\. 打破"系统 WebView 永远省内存"的迷思**

根据 [mizugeek 于 2026 年 8 月在 Mac mini M1（16 GB）上的 15 框架实测](https://zenn.dev/mizugeeks/articles/1019cf2353d343?locale=en)（同时运行 100 缩略图画廊、5,000 行 JSON 编辑器、10,000 行实时表格与 500 控件表单的四分屏重载场景 `soak_full_workbench`，含 WebKit/Chromium 子进程总物理内存）：

* **第一梯队（原生与 Rust 自绘，133–210 MB）**：Slint 133.0 MB（GC 后 114.1 MB）、iced 154.6 MB（103.8 MB）、Qt 6 174.0 MB（150.7 MB）、SwiftUI 183.1 MB（149.1 MB）、AppKit 210.2 MB（136.8 MB）。  
* **第二梯队（跨端自绘，\~360 MB）**：Avalonia 361.3 MB（289.3 MB）、Flutter 363.8 MB（231.6 MB）。  
* **第三梯队（Web 渲染与 JVM，512–739 MB）**：Electron 511.8 MB（471.1 MB）、Compose Multiplatform 652.6 MB（563.4 MB）、Wails 683.7 MB（579.9 MB）、Tauri 739.0 MB（616.2 MB）。

**核心启示**：系统 WebView 省下的是分发体积（3.8 MB vs 165 MB）和空闲基线，而不是重度 DOM 渲染时的内存上限。

## **3\. GPUI 与 MyGo 两个新兴热点的关键判断**

* **GPUI 的真实边界**：2026 年 11 月 Discord CTO 宣布启动 Project Phoenix 用 Rust \+ GPUI 重写 Electron 桌面端，演示冷启动约 1 秒、双账号约 290 MB，但嵌入式视频与 Activities 仍需保留系统 WebView（[WindowsForum 报道](https://windowsforum.com/news/discord-phoenix-rust-and-gpui-replace-electron-on-windows-but-290mb-ram-claims-need-testing.450993/)）。同时 Zed 团队于 2026 年 2 月明确将重心回归 Zed 内部，`crates.io` 的 `gpui 0.2.2` 滞后于主干，且长期缺乏 AccessKit 无障碍支持（[Buiy Prior-Art 调研](https://github.com/intendednull/buiy/blob/main/docs/prior-art/gpui/README.md)），普通业务团队直接押注风险较高。  
* **MyGo 的定位**：[egoist/mygo](https://github.com/egoist/mygo) 由 Go 编写且完全无 CGo，截至 2026 年 11 月下旬社区已收录超 440 个生态项目（[awesome-mygo-apps](https://github.com/echoVic/awesome-mygo-apps)）。它同时补齐了 GPUI 缺内置组件/读屏支持和 Wails 依赖 CGo/纯 WebView 的痛点，非常适合 Go 技术栈团队，但发布仅 2–3 个月，API 仍在高速演进期。

# **二、深度剖析 yetone/magpie：Go \+ Wails v3 如何做到极致轻量？**

[yetone/magpie](https://github.com/yetone/magpie)（GitHub 43k+ Stars）是一个本地 AI Agent 统一网关与订阅池管理工具（监听 `127.0.0.1:3425`，支持 Claude Code、Codex、Gemini CLI、Cursor 等数十款 Agent）。通过源码 [go.mod](https://github.com/yetone/magpie/blob/main/go.mod) 与 [Makefile](https://github.com/yetone/magpie/blob/main/Makefile) 可确认，其核心架构是 **Go 1.26.8 \+ Wails v3（`v3.0.0-beta.24`）+ 系统 WebView \+ 多形态单二进制**（同时内置桌面窗口、菜单栏面板、`bubbletea` TUI、Web UI 与 CLI）。

## **做到极致轻量的五层工程手段**

1. **复用系统 WebView \+ 零重型运行时捆绑**：macOS 用 WKWebView、Windows 用 WebView2（`CGO_ENABLED=0` 纯静态交叉编译 amd64/arm64）、Linux 锁定兼容面更广的 GTK 3 \+ WebKitGTK 4.1；SQLite 用纯 Go 的 `modernc.org/sqlite`，脚本引擎用纯 Go 的 `goja`；重型插件运行时 **Bun** 和 1.6 GB 本地隐私脱敏模型均改为**首次使用时按需下载**（[go.mod](https://github.com/yetone/magpie/blob/main/go.mod)、[README](https://github.com/yetone/magpie)）。  
2. **编译期单 Zip 压缩内嵌前端资产（体积缩至 1/4）**：[Makefile](https://github.com/yetone/magpie/blob/main/Makefile) 中的 `assets-pack` 将 `internal/gui/assets` 里的脚本、样式与 SVG 压成单个 `assets.zip`，以 `-tags packedassets` 嵌入二进制，使前端资产体积降至原来的 **1/4**，再配合 `-trimpath -ldflags="-s -w"` 去除符号与调试信息。  
3. **轻量模式（Lightweight Mode）闲置 30–60 秒主动销毁 WebView**：在 `internal/gui/lightweight.go` 中，主窗口与托盘面板全部关闭并空闲 **30–60 秒**后，后台 `lighten()` 定时协程主动销毁 WebView 实例（`h.main = nil`），令操作系统彻底退出浏览器/WebContent 子进程，后台只保留极轻的纯 Go 网关与托盘常驻（[Issue \#5940](https://github.com/yetone/magpie/issues/5940)、[Issue \#5716](https://github.com/yetone/magpie/issues/5716)）。  
4. **托盘面板懒加载（`panelOnFirstOpen`）**：macOS 版（v0.1.3916，`internal/gui/lightweight_rule.go`）启动时不预建隐藏的菜单栏快捷面板，首次点击才创建，直接省下约 **\~65 MB** 的隐藏 `WebContent` 进程常驻内存（[Issue \#6340](https://github.com/yetone/magpie/issues/6340)）。  
5. **macOS Go 运行时物理内存页归还补丁（`footprint-overlay.sh`）**：由于 Go 标准运行时归还给系统的堆内存页在 macOS 27 活动监视器中仍会被计入物理内存（Memory Footprint），magpie 构建时通过 Go `-overlay` 替换了 Darwin 专属的内存释放实现，让回收的堆页真正从活动监视器中降下来（[Makefile](https://github.com/yetone/magpie/blob/main/Makefile)）。

## **真实工程代价与暗礁**

* **销毁重建的竞态死锁与白屏**：Windows 下 WebView2 热备极快，二次重建时同步消息泵可能在事件监听挂载前提前触发 `NavigationCompleted`，引发窗口无法弹出死锁或白屏（[Issue \#5716](https://github.com/yetone/magpie/issues/5716)、[Issue \#6106](https://github.com/yetone/magpie/issues/6106)）。  
* **WebView2 长驻内存膨胀**：关闭轻量模式时，Windows WebView2 冷启动进程组约 **\~200 MB**，长期常驻可能因运行时侧泄漏涨至 GB 级，且 Chromium 启动参数无法限制工作集（[Issue \#5940](https://github.com/yetone/magpie/issues/5940)）。  
* **跨内核测试负担**：同一套前端需同时用 Playwright 跑 Chromium 与 WebKit 回归，WebKit 在滚动与失焦时序上与 Chromium 存在明显差异（[Issue \#6794](https://github.com/yetone/magpie/issues/6794)）。

# **三、行业标杆参考：Codex 与 Claude Code 桌面端架构**

* **OpenAI Codex 桌面端（Electron 外壳 \+ Rust `codex app-server` 子进程）**：OpenAI 将核心 Agent 循环抽离为开源 Rust 二进制 `codex app-server`，通过双向 stdio JSON-RPC 暴露统一的 `Thread / Turn / Item` 流式事件与审批原语（[OpenAI 官方解析](https://openai.com/index/unlocking-the-codex-harness/)）。[macOS / Windows 桌面端](https://openai.com/index/introducing-the-codex-app/)与 VS Code 插件均作为客户端连接它，确保页面关闭或断连后后台任务不丢失、重连即续接。  
* **Anthropic Claude Desktop / Claude Code（Electron 外壳 \+ 本地子进程 / 隔离 Linux VM）**：[Claude Desktop](https://nothans.com/claude-code-and-agent-skills-for-electron-app-development-your-desktop-app-just-got-a-cheat-code) 基于 Electron。运行 Claude Code 支持双模式：Direct 模式直接 `spawn` 本机 `claude` CLI 子进程（[Issue \#42350](https://github.com/anthropics/claude-code/issues/42350)）；Cowork 自治模式则拉起隔离的轻量 Linux 虚拟机运行 Agent，兼顾文件系统沙箱与手机端远程 Dispatch 操控（[架构拆解](https://telkins.com/blog/a-teardown-of-the-claude-desktop-app)、[安全分析](https://pluto.security/blog/inside-claude-cowork-how-anthropics-autonomous-agent-actually-works/)）。

# **四、pegas-v2 桌面客户端选型与多入口演进设计**

结合 `pegas-v2` 的项目约束（**TypeScript \+ Zod 契约、单进程单用户、SQLite WAL \+ FTS5 单一事实源、已有 Web UI 与本地 MCP Server、坚持 `Subtract Before You Add`、先 macOS 后 Windows**）：

## **1\. 为什么排除 GPUI / MyGo / Flutter？**

引入 Rust、Go 或 Dart 都会迫使你放弃现有 Web UI 并重写流式 Markdown、Delivery Cards 与 Memory 候选确认页，或为包装 TS Server 引入无意义的跨语言 Sidecar，直接违背 Subtract Before You Add。

## **2\. 业务单进程（Electron）vs 壳+Sidecar 多进程（Tauri v2）**

说明：浏览器框架底层的渲染进程与 GPU 进程是内核自带的多进程机制；此处讨论的是**桌面壳进程**与 **`pegas-v2 核心服务（TS Server + SQLite + MCP）`**是否合并在同一进程内运行。

| 维度 | 方案 A：Electron 主进程直载 TS Server（业务单进程） | 方案 B：Tauri v2 薄壳 \+ TS Server（Sidecar 多进程） |
| :---- | :---- | :---- |
| **工程复杂度** | **纯 TypeScript 一栈到底**，直接共享 `packages/contracts` 的 Zod 类型 | 需维护约 200–400 行 Rust 胶水代码 \+ 子进程拉起、健康检查与清理 |
| **生命周期与孤儿进程** | App 退出或强杀时端口、SQLite、定时器一起干净结束 | 需手写防孤儿进程清理（尤其是 Windows 进程树与下层 Claude/Codex 子进程） |
| **打包体积总账** | 内置 Node.js，总包体约 110–165 MB | Tauri 壳约 5 MB，但无环境 Windows 需打包 Bun/Node 运行时（+50–90 MB），体积优势大幅缩水 |
| **SQLite 与内存态** | 单进程天然单一写连接池与内存态共享，零跨进程写锁冲突 | 严守"壳不碰 SQLite，全走 TS 接口"也可保证安全 |
| **故障隔离与独立常驻** | 同步重任务需拆 Worker Thread 防卡托盘；主进程崩则全崩 | 后台 TS Daemon 可脱离桌面壳独立常驻给 Telegram 与 MCP 服务 |
| **macOS → Windows 迁移** | **几乎零渲染兼容成本** | 后期需适配 WebView2 渲染差异与销毁重建竞态 |

**推荐结论**：

* 零客户端经验、希望最快跑通且后期无缝上 Windows → **首选 Electron 业务单进程**，并借鉴 `magpie` 思路：**关窗空闲后直接 `destroy()` 掉 `BrowserWindow`**，仅保留轻量 Node 主进程与托盘常驻。  
* 如果打算把 `pegas-v2` 当作系统级常驻 Daemon（`launchd` / Windows 服务），桌面端只是偶尔打开的控制台 → 选 **独立 TS Daemon \+ Tauri v2 薄壳**。

## **3\. 未来接入智能设备的平滑演进（单进程完全不冲突）**

能否扩展手机、手表、智能音箱、ESP32 语音硬件等新入口，取决于**协议是否解耦**，而不是单进程还是多进程：

* **统一入口契约**：桌面壳保持"哑终端"，所有前端交互统一走 `pegas-v2` 本地 HTTP/WS API（不把核心业务逻辑写死在 Electron 私有 IPC 里）。  
* **两阶段零返工演进**：  
  1. **阶段一（本地一体）**：Electron 主进程直接托管单进程 `server`，桌面窗口连 `127.0.0.1`。  
  2. **阶段二（24×7 智能设备接入）**：智能设备的真正约束是笔记本合盖休眠导致不在线；届时只需将**同一份单进程 `server`**部署到常开设备（Mac mini / NAS / 云主机 \+ Tailscale 组网），智能设备直接连它，桌面端将 `baseUrl` 改为远程地址即可平滑切换，核心代码零重写。

# **五、零客户端经验避坑清单与 P0 / P1 / P2 分级落地路线**

## **必须提前规避的核心客户端暗坑**

1. **macOS `PATH` 环境变量丢失**：从 Finder 双击启动的 `.app` 不加载 `~/.zshrc`，导致调用 `claude`、`codex`、`node`、`npx` 全部报错（连 Claude Desktop 都踩过坑，见 [Issue \#42350](https://github.com/anthropics/claude-code/issues/42350)）。启动时需读取一次登录 Shell `PATH` 注入环境。  
2. **原生模块 ABI 冲突**：Electron 内置 Node ABI 与本机 Node 常不一致，使用 `better-sqlite3` 需配 `@electron/rebuild` 重编（或采用新版 Node 内置 `node:sqlite`）。  
3. **单实例锁（Single Instance Lock）**：防止用户双击两次图标导致双进程抢端口、锁 SQLite；二次启动时唤醒已有窗口并退出新进程。  
4. **本地端口安全**：仅绑定 `127.0.0.1`（绝不默认 `0.0.0.0`），并加本地随机 Token / 严格 `Origin` 校验，防止浏览器恶意网页跨站操控本地 Agent。  
5. **数据目录与安装目录分离**：`pegas.db`、`manual.md`、`pinned.md` 必须放在用户目录（如 `~/.pegas/`），绝不放安装包内（升级会覆盖，Windows `Program Files` 只读）。  
6. **无控制台日志落盘**：双击启动无终端输出，必须将 `uncaughtException` 与运行日志写入 `~/.pegas/logs/`。  
7. **不上 Mac App Store 沙箱**：AI Agent 需要自由读写项目目录与调用外部 CLI，应走官网/本地直发 DMG，避开 App Sandbox 限制。  
8. **桌面原生交互细节**：显式注册 macOS 默认 `Edit` 菜单（否则 `Cmd+C/V` 失效）；拦截外部链接转交系统默认浏览器（`shell.openExternal`）；监听系统休眠/唤醒事件自动重连 WS/Telegram/MCP；外接屏拔掉时校验窗口坐标防越界。

## **P0 / P1 / P2 分级落地路线**

| 优先级 | 阶段目标 | 具体落地事项 |
| :---- | :---- | :---- |
| **P0（首版必做）** | 能稳跑、不丢数据、不踩硬坑 | 单实例锁；独立数据目录（`~/.pegas/`）；SQLite ABI 适配；macOS 登录 Shell `PATH` 继承；仅绑定 `127.0.0.1` \+ Token 校验；macOS 默认 `Edit` 菜单；外链交系统浏览器打开；错误日志落盘 |
| **P1（自用提效）** | 日常顺手、低内存占用 | 菜单栏托盘常驻 \+ 全局唤起快捷键；关窗空闲销毁渲染进程回收内存（借鉴 `magpie`）；合盖唤醒自动重连 WS / MCP / Telegram；窗口尺寸记忆与越界校验；API Key 迁入系统 Keychain |
| **P2（分发与扩展）** | 迁 Windows / 对外分发 / 接智能设备 | 适配 Windows 路径与 `.cmd` 子进程调用；支持配置远程 `baseUrl`（配合 Tailscale 接常开主机与智能设备）；开机自启；macOS 签名公证（\$99/年）与 Windows 签名；自动更新链路 |

# **六、参考来源**

* [yetone/magpie — GitHub Repository](https://github.com/yetone/magpie) / [go.mod](https://github.com/yetone/magpie/blob/main/go.mod) / [Makefile](https://github.com/yetone/magpie/blob/main/Makefile)  
* yetone/magpie 轻量化相关议题：[Issue \#5940（Lightweight Mode 与 WebView2 内存）](https://github.com/yetone/magpie/issues/5940)、[Issue \#6340（macOS panelOnFirstOpen）](https://github.com/yetone/magpie/issues/6340)、[Issue \#5716（重建死锁）](https://github.com/yetone/magpie/issues/5716)、[Issue \#6106（白屏）](https://github.com/yetone/magpie/issues/6106)、[Issue \#6794（WebKit 测试差异）](https://github.com/yetone/magpie/issues/6794)  
* [mizugeek — Memory Usage Benchmark of 15 Desktop UI Frameworks (Zenn, 2026-08-15)](https://zenn.dev/mizugeeks/articles/1019cf2353d343?locale=en)  
* [Kanopy Labs — Tauri vs Electron vs Flutter Desktop Compared (2026-05-02)](https://kanopylabs.com/blog/tauri-vs-electron-vs-flutter-desktop-apps)  
* [egoist/mygo — GitHub Repository](https://github.com/egoist/mygo) / [mygo.run](https://mygo.run/) / [awesome-mygo-apps](https://github.com/echoVic/awesome-mygo-apps) / [DIYgod/pinky](https://github.com/DIYgod/pinky) / [Ciao1019/ArcMD](https://github.com/Ciao1019/ArcMD)  
* [InfoQ — Discord Rewrites Desktop and Mobile Clients in Rust Using Zed's GPUI (2026-11-19)](https://www.infoq.com/news/2026/11/discord-rust-rewrite-gpui-zed/) / [WindowsForum — Discord Phoenix](https://windowsforum.com/news/discord-phoenix-rust-and-gpui-replace-electron-on-windows-but-290mb-ram-claims-need-testing.450993/) / [azukiazusa.dev — GPUI Tutorial](https://azukiazusa.dev/en/blog/gpui-todo-app/) / [Buiy Prior-Art: GPUI Architecture Review](https://github.com/intendednull/buiy/blob/main/docs/prior-art/gpui/README.md) / [longbridge/gpui-kit](https://github.com/longbridge/gpui-kit) / [GPUI-CE](https://gpui-ce.github.io/)  
* [BigGo — Go desktop framework Wails v3 hits stable release (2026-10-28)](https://finance.biggo.com/news/5cb7c3a9-8295-4aa7-bf62-aeff5d7643d5)  
* [OpenAI — Unlocking the Codex harness: how we built the App Server (2026-02-04)](https://openai.com/index/unlocking-the-codex-harness/) / [Introducing the Codex app](https://openai.com/index/introducing-the-codex-app/)  
* [Claude Code Issue \#42350](https://github.com/anthropics/claude-code/issues/42350) / [Trevor Elkins — A teardown of the Claude desktop app](https://telkins.com/blog/a-teardown-of-the-claude-desktop-app) / [Pluto Security — Inside Claude Cowork](https://pluto.security/blog/inside-claude-cowork-how-anthropics-autonomous-agent-actually-works/) / [nothans.com — Claude Desktop Electron](https://nothans.com/claude-code-and-agent-skills-for-electron-app-development-your-desktop-app-just-got-a-cheat-code)

