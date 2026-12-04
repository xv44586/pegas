# EVO-03 按运行隔离工作区与 Diff

## 用户结果

开发事项在配置项目的独立 worktree 中运行。重开事项可以审核当前工作区相对创建基线的代码改动。并行事项、主仓和其他 worktree 的改动各归所属事项。失败时保留本轮可审阅改动。

## 验收

- [x] 候选模式从项目当前已提交的基线创建 worktree，覆盖非 main 项目、普通目录和独立事项。配置目录失效或移除时提示选择工作区。
- [x] 临时 Git 夹具验证创建过程不会触发自动 bootstrap、checkout hook 或外部过滤器。使用项目约定的检查通过受控入口另行验收。
- [x] 暂停恢复校验原事项与项目工作区归属。回归覆盖无效或过期的工作区。
- [x] 并行 worktree 只发布本轮拥有的 Diff。失败后保留对应改动。现有 V2 Diff 用例和全量门禁通过。

## 验收证据

- `test/git-diff-artifacts.test.ts` 通过真实 HTTP、SQLite 和 Git 模拟两个并行事项、项目初始化、派发中改绑、审批恢复、已中止事项重开、历史提交、完整撤销和大 Diff 预览。`test/evo-03-worker-resources.test.ts` 覆盖独立事项、显式目录和原有资源释放。`test/turn-aggregator.test.ts` 验证详情汇总按工作区取最新快照。
- 真实 Pi 1.7.0 在临时 `trunk` 项目中通过候选 HTTP 入口启动，确认创建独立 worktree、完成一次 SQLite 交付与用量入账，并发布无改动的工作区快照。项目主目录无未提交改动。
- `pnpm check` 通过 68 个测试文件和 304 个用例，1 个 Windows 专用用例跳过。`pnpm smoke` 和 `pnpm ratchets:check` 通过。
- 受控检查与桌面 Diff 打开路径仍由 Phase 1 的真实项目验收。全局急停接入时需测量大仓库 Git 元数据和 Diff 读取对控制事件循环的影响。

## 边界与回退

基线 `479433f`。复用 WorktreeManager、现有 SQLite Run 归属和 Diff artifact。候选开关保留 V2 的运行路径。撤销提交可回退。失败时保留已产生改动，清理只处理确认无改动的受管工作区。
