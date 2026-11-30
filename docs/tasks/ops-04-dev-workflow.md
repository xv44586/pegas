# Task Brief: `OPS-04` 开发流程规范与仓库文档治理

- **Feature ID**: `OPS-04`
- **分支**: `feat/ops-04-dev-workflow`
- **基线 Commit**: `be519a5`
- **变更分级**: `Standard`
- **创建日期**: `2026-11-30`

## 目标用户结果

建立可执行、与当前 Pegas 仓库实际结构完全对齐的工程开发流程规范（`AGENTS.md`），消除根目录与 `docs/` 的重复文档分裂，外置本地调研资料到同级单容器 `../pegas-workspace/`，并将关键文档/路径约定固化到自动化守卫测试中，使后续人机与多 Agent 协作能够直接按同一套规则稳定运转。

## 验收条件

1. 仓库根目录新增 `AGENTS.md`，完整定义单容器外部目录（`../pegas-workspace/worktrees/` 与 `../pegas-workspace/research/`）、变更分级、分支内任务单（`docs/tasks/`）、Worktree 隔离与生命周期、主链路接线验证、文档/调研治理、三态交付报告与分层 Learning 机制。
2. 消除根目录与 `docs/` 的双份主文档重复：删除根目录重复文件 `FEATUREMAP.md`、`PEGAS-V2-ARCHITECTURE.md`、`PEGAS-V2-ROUTER-MEMORY-DESIGN.md`、`PEGAS-V2-UI-UX-DESIGN.md`，以 `docs/` 下对应文档作为唯一事实来源，并更新 `README.md` 与 `docs/FEATUREMAP.md` 内链接引用。
3. 升级 `docs/FEATUREMAP.md`：
   - 统一为 `Scaffold` / `Partial` / `Usable` / `Hardened` 四档状态图例；
   - 为全部能力补齐稳定 `Feature ID`、权威实现、自动化证据与下一缺口；
   - 将当前明显存在阻塞闭环或缺少交互入口的项如实修正为 `Partial`，不再虚标为完成；
   - 登记 `OPS-04` 及其验收证据。
4. 补齐 `docs/engineering-todo.md` 候选规则入口。
5. 将历史调研文档 `docs/OPENHANAKO-DESK-RESEARCH.md` 与 `docs/SUPER-AGENT-ARCHITECTURE-RESEARCH.md` 移至 `../pegas-workspace/research/`，并从主仓库 `docs/` 中移除。
6. 更新 `test/lesson-guard.test.ts`：校验规范主文档入口存在（`AGENTS.md`、`LESSONS.md`、`docs/ARCHITECTURE.md`、`docs/ROUTER-MEMORY-DESIGN.md`、`docs/FEATUREMAP.md`、`docs/engineering-todo.md`），并防回归地禁止根目录重复主文档与 `docs/*-RESEARCH.md` 再次出现。
7. 在独立 worktree 内执行完整 `pnpm check` 全部通过，改动位于独立可审查的提交中。

## 非目标

- 不修改任何运行时业务代码（`packages/contracts`、`server`、`web`、`desktop`）。
- 不新增 `pnpm smoke` 脚本、ESLint/Knip 工具链或 GitHub Actions CI 配置（留在后续专项或 `docs/engineering-todo.md` 跟进）。
- 不修改现有 `docs/ARCHITECTURE.md` 中的业务架构设计正文（仅将其作为架构约束唯一事实源引用）。

## 数据、权限与架构边界

- **数据边界**：不涉及 SQLite Schema 或 `~/.pegas` 运行时数据变更。
- **权限边界**：首次初始化 `../pegas-workspace/` 同级目录需访问主仓库外部路径；所有代码与文档修改严格限定在独立 worktree `../pegas-workspace/worktrees/ops-04-dev-workflow` 内，不改动主工作区。
- **架构边界**：`AGENTS.md` 只保留工程流程与指向 `docs/ARCHITECTURE.md` / `test/architecture-guard.test.ts` 的指针，不复制具体业务架构细节。

## 失败恢复与回滚方式

- 本次变更为纯文档、规则与测试守卫调整，无迁移或持久化状态副作用。
- 若合入后需要回滚，直接 `git revert` 对应提交即可完整恢复原有文档与测试；外置至 `../pegas-workspace/research/` 的两份调研文件在本地仍保留完整副本。
