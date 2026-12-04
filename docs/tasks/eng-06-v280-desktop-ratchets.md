# ENG-06 桌面源码棘轮覆盖

- 来源为 Pegas 2.8.0 压缩包。提取范围以本草稿的 Feature ID 为准。
- 验收证据包括 `test/eng-06-desktop-ratchets.test.ts` 及仓库全量门禁。
- 数据和恢复边界。合入后可撤销本 Feature 的提交。现有数据按原 schema 读取。

## PR #16 复审

- 验收：桌面主进程和 preload 的 TypeScript 源码进入棘轮。语法节点中的显式 any 会报错，名称为 any 的变量、字符串与注释保持可用。
- 证据：用临时桌面源码验证两条规则在实际扫描路径上报错，并覆盖元组、复合类型和泛型默认值。沿用冻结基线和现有 TypeScript 依赖。
