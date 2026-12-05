# Pegas 服务升级与回滚

适用于由外部进程管理器启动的 Pegas 后端。升级器位于 [scripts/pegas-upgrade.mjs](../scripts/pegas-upgrade.mjs)。桌面包的构建与验证见[桌面运行指南](desktop-client-guide.md)。

## 从 V2 测试数据切到 V3

退出桌面应用并停止服务及其自动重启。确认目标 `PEGAS_HOME` 后，在 V3 源码目录执行 `PEGAS_HOME=/path/to/data pnpm reset-v2 --confirm`。该操作需要独占 Local Bridge 和 SQLite，只接受已识别的 V2 数据库，成功后丢弃 V2 的事项、提醒、调度、记忆和设置。若需以后取回测试数据，操作前将停机后的 V2 数据库备份到其他位置。

已安装的 macOS 应用可以用随包运行时执行同一个命令。替换应用路径和数据目录后执行。

```bash
ELECTRON_RUN_AS_NODE=1 PEGAS_HOME=/path/to/data \
  /Applications/Pegas.app/Contents/MacOS/Pegas \
  /Applications/Pegas.app/Contents/Resources/server/dist/index.mjs reset-v2 --confirm
```

Windows 在停止应用后可从 PowerShell 调用安装目录的同一入口。

```powershell
$install = 'C:\Path\To\Pegas'
$env:PEGAS_HOME = 'C:\Path\To\Data'
$env:ELECTRON_RUN_AS_NODE = '1'
& "$install\Pegas.exe" "$install\resources\server\dist\index.mjs" reset-v2 --confirm
Remove-Item Env:ELECTRON_RUN_AS_NODE
```

成功后正常启动 V3，再配置模型和通道。手写 `manual.md`、技能、工具、`registry.yaml` 和项目文件保留。V3 会从新 SQLite 刷新派生的固定记忆。遇到未知数据库、占用或恢复标记时，先根据错误处理原文件和服务归属。后续 V3 版本沿用下述备份升级流程。

## 升级前

- 在拟发布的代码目录使用仓库支持的 Node.js 与 pnpm。确认启动配置与现有服务共用正确的 `PEGAS_HOME`，并在升级器的环境中提供该实例的 `PEGAS_API_TOKEN`。升级器使用进程环境中的令牌。
- `PEGAS_BASE_URL` 默认是 `http://127.0.0.1:4310`。按实际本机监听地址调整。升级控制接口要求回环地址和有效令牌。
- 配置 `PEGAS_STOP_CMD` 和 `PEGAS_RESTART_CMD`，或传入 `--stop-cmd` 与 `--restart-cmd`。由进程管理器按 `PEGAS_RELEASE_DIR` 启动对应目录下的 `server/dist/index.js`。首次接管仍在运行的非受管服务时，额外配置 `PEGAS_ROLLBACK_CMD`，让它能重启原服务。
- 在拟发布的源码目录运行 `pnpm upgrade`。升级器通常先完成构建，然后把编译产物与冻结的生产依赖安装到独立候选目录。`--skip-build` 使用已有编译产物。两种方式均在排空服务前核对 SQL 迁移文件名和内容，报出差异时在该目录重新构建。

## 切换如何确认

1. 旧服务进入排空，拒绝新写入。默认等待正在运行或排队的 Run、已进入的 HTTP 写入和活跃后台工作归零。
2. 停止旧服务，验证可识别的旧 PID 和 HTTP 监听已退出，并短暂取得同一数据目录的 Local Bridge 端点。此时通过 `VACUUM INTO` 写入 `$PEGAS_HOME/backups/pegas-<release-id>.sqlite`。
3. 写入 `runtime/.staged-release`，将 `runtime/current` 指向 `runtime/releases/` 下的候选，再由进程管理器启动。候选健康时仍处于排空状态，保留排队任务。暂存期间急停状态只读。活动旧实例正常排空时仍可急停。
4. 以 `/healthz` 和回环地址上的认证升级接口核验发布 ID、进程实例与版本。候选在接管前后均须报告 V3，旧实例的执行模式用于验证回滚结果。服务在开放写入和恢复队列前，先持久确认当前进程持有的激活证明。成功日志包含 `promoted` 及发布 ID。

旧实例缺乏可恢复的排空接口时，可以显式使用 `--skip-drain` 走验证停机路径。确认旧实例退出后仍须取得 Bridge 才能备份和切换。`--force` 会跳过等待排空，停机校验和进程身份验证仍生效。

## 失败时先判断数据库归属

| 观察到的状态 | 处理边界 |
| :--- | :--- |
| 切换前失败，旧实例仍在 | 升级器尝试恢复原实例。确认其健康且 `draining=false`。 |
| 候选启动或验证失败，尚未发起激活 | 升级器先停止候选并确认独占数据目录。需要恢复时，将失败候选的数据库和 WAL 保留在 `backups/failed-<release-id>/`，恢复备份和原发布指针，再验证旧实例存活。 |
| 激活结果未知、无法确认候选已停机，或自动恢复中止 | 保留 `runtime/.upgrade.lock`、阶段标记、当前指针和数据库副本。先核对当前发布与进程身份、写入是否已经开放、备份之后是否有待保留的写入。确认归属前不要覆盖数据库或删除锁。 |
| 新版已确认激活并接收写入 | 代码回退与数据库回退需要分别评估。历史备份只覆盖创建时点，恢复前应保全新写入并核验旧版对当前 schema 的读取兼容性。 |

恢复后的最低验证是健康检查、认证 API、SSE 连接、历史记录可读及待运行队列按预期推进。测试证据见[真实进程升级与失败恢复](../test/ops-03-upgrade-recovery.test.ts)及[排空接口](../test/ops-03-drain.test.ts)。
