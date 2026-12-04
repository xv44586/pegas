# DSK-04 桌面端 Windows 启动

- 目标用户结果。Windows 桌面包启动后能连接本机 Pegas，同一数据目录只有一个 Bridge 所有者。
- 验收。真实 Windows runner 启动打包后的服务，验证 HTTP 健康检查、授权和重复启动保护。macOS 和 Linux 继续使用既有 socket 路径。
- 数据和权限边界。Windows 管道名称由数据目录身份派生，Bridge 请求沿用现有 Run capability。升级器的数据库占用检查使用同一端点计算。修改兼容现有 SQLite。
- 非目标。Windows 安装包签名和外部 CLI 的 Windows 支持不在本任务范围。
- 回滚。撤销本 Feature 的提交并重新打包。SQLite schema 无变化，已有数据无需转换。
