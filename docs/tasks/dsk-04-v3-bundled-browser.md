# DSK-04 · V3 桌面浏览器分发与恢复

基线 `73cdb8e`。验证 AC-5.4 的 macOS 解包候选在隔离环境使用内置 Node、Pi 与 Playwright 启动。用户通过设置只看到运行时实际接受的 CuaDriver 版本，并可下载对应的官方 macOS 应用。

## 验收条件

- 全新私有浏览器目录使用包内安装入口下载锁定 Chromium。安装结束后，Chromium 可在没有全局 Node 或 Pi 的环境由应用包实际启动并读取测试页面。
- 浏览器解压中断后，可执行文件单独存在不足以报告就绪。复用 Playwright 的安装完成凭证，从同一隔离目录重试安装并启动。
- 本地 Setup Doctor 的缺失、版本不匹配和签名无法确认状态提供同一精确版下载。只有用户主动引导后才申请系统权限。
- 独立复审与完整测试门禁。真实 TCC 状态仍需使用已安装的独立 CuaDriver 授权验收。

## 数据与回退

安装与恢复验证使用临时 Pegas 目录和无凭据内容。包内命令延续 Playwright 的安装和进程管理。应用回退前正常退出候选，独立的数据目录可保留供复验。数据库无需迁移。

## 候选证据

2026-12-05 分别构建基线和 `1cc5f97` macOS arm64 解包候选。用 `PATH=/usr/bin:/bin` 和独立 `HOME` 验证无全局 Node 与 Pi。包内 Electron 45.6.1 提供 Node 24.23.0，包内 Pi 报 1.7.0。安装命令从空目录下载 Chromium 1255，Chromium 159.0.8154.6 可用。基线在仅放置零字节可执行文件时错误返回就绪。修复候选从同一临时目录重试，写出 Playwright 的 `INSTALLATION_COMPLETE`，安装真正的浏览器并读取本地测试页面。

从同一解包候选启动生产服务，在无 CuaDriver 的环境提交网页事项。通过当前 Run 的进程组核对实际执行文件来自 Pegas 应用包。真实 Pi 经本轮扩展发现并调用浏览器，受管 Chromium 读取公开测试页面并交付一次。运行结束后服务正常退出。通过真实 Chromium 复验设置卡的缺失、版本不匹配和签名未确认状态，三种状态指向同一 [官方锁定版本](https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.67.0)。独立核对通用 macOS 归档的官方 SHA256 及应用签名。

默认 `pnpm check` 通过 605 项、跳过 7 项。独立同提交启用真实 Pi、Chromium、签名 CuaDriver 和隔离容器，`pnpm check` 通过 98 个文件、624 项用例。Windows 打包及已单独验证的十分钟回收在该轮跳过。源码和编译版 smoke、832 项静态检查与差异检查通过，复审无剩余 P1 或 P2。

真实 macOS TCC 授权变化与已授权后的应用交互仍由 AC-5.4、AC-3.3 和 AC-4.4 验收。
