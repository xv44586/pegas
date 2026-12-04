# AO-01 常驻入箱、发件箱可靠性与索引

- 来源为 Pegas 2.8.0 压缩包。提取范围以本草稿的 Feature ID 为准。
- 验收证据包括 `test/ao-01-always-on-delivery.test.ts`、`test/storage-and-migrations.test.ts` 及仓库全量门禁。
- 数据和恢复边界。发布前保存 SQLite 备份。回滚代码后按迁移后写入情况决定是否恢复备份。
