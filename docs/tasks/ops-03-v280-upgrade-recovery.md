# OPS-03 升级切换与回滚

- 来源为 Pegas 2.8.0 压缩包。提取范围以本草稿的 Feature ID 为准。
- 验收证据包括 `test/ops-03-upgrade-recovery.test.ts`、`test/ops-03-drain.test.ts` 及仓库全量门禁。
- 数据和恢复边界。发布前保存 SQLite 备份。回滚代码后按迁移后写入情况决定是否恢复备份。
