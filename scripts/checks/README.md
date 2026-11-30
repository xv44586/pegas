# Pegas Ratchets（工程棘轮门禁）

`scripts/checks/ratchets.mjs` 是零外部依赖的纯 Node 静态棘轮检查引擎，自动接入 `test/architecture-guard.test.ts` 与 `pnpm check`：

- **新文件零容忍**：未登记在 `.baseline.json` 中的文件默认上限为 `0`，只要出现违规即直接拦截 `pnpm check`。
- **历史文件只降不升**：历史存量按文件维度冻结在 `scripts/checks/ratchets/<rule>.baseline.json`，清理后通过 `--tighten` 单调收紧，绝不允许回退。

## 常用命令

```bash
# 校验当前工作区所有棘轮规则（只读，pnpm check 已自动包含）
pnpm ratchets:check

# 收紧所有规则基线（降低计数、移除归零或已删除文件；若存在超出基线文件会直接报错拒绝抬升）
pnpm ratchets:tighten

# 仅收紧单条规则
node scripts/checks/ratchets.mjs --tighten no-silent-catch

# 仅针对新增规则首次冻结基线（零存量规则不生成空基线文件）
node scripts/checks/ratchets.mjs --freeze <rule-name>
```

## 新增规则

在 `scripts/checks/ratchets/` 下新建 `<rule-name>.mjs`，默认导出规则对象：

```js
export default {
  name: 'my-rule',
  include: ['server/src/**/*.ts'],
  exclude: ['server/src/generated/**'], // 可选
  message: '清晰的修复指引，告诉开发者应该改写成什么。',
  // 二选一：直接提供正则 pattern，或提供自定义 count(text, relPath)
  pattern: /\bfoo\b/g,
  // count(text, relPath) { return { count: 0, lines: [] }; },
};
```

随后运行 `node scripts/checks/ratchets.mjs --freeze my-rule`：
- 若全仓库存量为 `0`，不会生成 `.baseline.json`，规则立即全仓零容忍生效；
- 若存在历史存量，会按相对路径排序生成稳定格式的 `my-rule.baseline.json`。

## 基线评审纪律（`AGENTS.md §4.4`）

- 严禁通过手改 `.baseline.json` 或对已有规则重跑 `--freeze` 来抬高计数、绕过门禁。
- PR 评审时如发现 `.baseline.json` 出现新增条目或数值上升，**默认拒绝**；唯一例外是文件重命名或拆分导致的存量转移，且必须在 PR 说明中证明转移后总违规数未增加。
- 清理历史代码后，请在同一 PR 中顺手执行 `pnpm ratchets:tighten` 锁定战果。
