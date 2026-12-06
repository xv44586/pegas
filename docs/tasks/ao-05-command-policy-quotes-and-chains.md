# AO-05：修复受控命令分类对引号、分号/逻辑链与 stderr 重定向的误判

- **Feature ID**：`AO-05`
- **分支 / Worktree**：`fix/ao-05-command-policy-quotes-and-chains` / `../worktrees/ao-05-command-policy-quotes-and-chains`
- **基线 Commit**：`64c46d9`

## 1. 目标用户结果

当用户处于受管 Git 项目工作区且权限为 `workspace_auto`（或任意权限下执行只读命令）时：
- 模型常用的安全组合只读查询（如 `find ...; find ...`、`grep -nE 'a|b' ... || true`、`find ... 2>/dev/null`、`grep '<button>' file`）以及带 `2>&1` 管道的本地检查命令（如 `pnpm check 2>&1 | tail -n 30`）不再被误判为 `approval_required` 弹出无谓的审批卡。
- 所有真正的风险语法（命令替换 `` ` `` / `$(...)`、文件读写重定向 `>` / `>>` / `<` / `2> file`、后台执行 `&`、多行脚本、L0 受保护路径、任意段包含高风险命令如 `git push` / `rm -rf` / `find -exec`）仍严格保持拦截或审批门禁。

## 2. 验收条件（可验证）

1. 引号感知扫描：单引号内字面量（如 `<button>`、`a || b`、`a; b`）不触发危险语法拦截；双引号内仅拦截未转义命令替换（`` ` `` 与 `$(`）。
2. 安全复合链分段：`&&`、`||`、`;`、`|` 均按引号外分段并逐段取最高风险等级；`true` 及常见纯管道只读工具（`sort`/`uniq`/`cut`/`tr`/`nl`/`basename`/`dirname`/`realpath`/`stat`/`file`/`tree`/`echo`/`printf`）归入 `read_only`，同时收紧 `find` 禁止 `-ok`/`-okdir`/`-fprint`/`-fprintf`/`-fls`。
3. 仅放行不落盘的 stderr 重定向 `2>/dev/null` 与 `2>&1`；其他任意 `<`/`>` 重定向仍要求审批。
4. 在 `test/ao-05-run-command-approval.test.ts` 补齐正反例回归测试并通过完整 `pnpm check`。

## 3. 非目标

- 不放宽 L0 路径/密钥拦截规则。
- 不放宽非 Git 目录或外部污点事项的写/本地命令审批边界。
