# Pegas Repository Rules (`AGENTS.md`)

本文件定义 Pegas 仓库的工程协作流程与交付门禁。
**架构不变量不在此重复维护**：涉及路由、会话权威状态、执行器隔离与风控边界前，先阅读 `docs/architecture.md` 对应章节；静态架构红线由 `test/architecture-guard.test.ts` 强制校验。

---

## 0. 目录约定与变更分级

### 统一工作区容器（`pegas-workspace/`）
推荐将 `pegas-workspace/` 作为 IDE 与 Agent 的顶层打开目录（根目录通过软链 `AGENTS.md -> pegas/AGENTS.md` 自动加载本规则），避免跨目录访问触发沙箱权限弹窗。主仓库 `pegas/` 仅用于集成与运行稳定版本，不作为多任务共享开发目录：
- `pegas/`：主仓库（相对路径为当前仓库根）
- `../worktrees/<feature-id>-<slug>/`：各任务独立 Git worktree（位于 `pegas-workspace/worktrees/`）
- `../research/<topic>/`：调研、竞品与开源项目分析资料（位于 `pegas-workspace/research/`，不入主仓 Git，全 worktree 共享）

### 变更分级
- **轻量变更（Trivial）**：纯文档、文案、样式、局部单测补充，不涉及数据模型、权限、外部接口或运行时逻辑。必须保持分支/worktree 隔离并通过 `pnpm check`，可跳过任务单与 Feature Map 更新。
- **标准变更（Standard）**：所有 Feature、Bug 修复与结构性重构。执行以下完整 1–8 流程。
- **高风险变更（High-Risk）**：涉及 SQLite Migration、外部副作用、权限/安全策略、恢复链路或自修改机制。在标准流程基础上，必须显式提供幂等、兼容、失败恢复与回滚验证证据。

---

## 1. Intake：先定义再编码

1. 阅读 `docs/feature-map.md`、`docs/architecture.md` 相关章节及现有测试。
2. 用 Feature ID、用户结果和关键领域词搜索代码，确认是否已有相同或相邻能力。
3. 复用已有 Feature ID；确属新能力时，先在 `docs/feature-map.md` 中登记 Feature ID、用户结果、初始状态、权威实现和验收证据。
4. 在当前 Feature 分支内创建任务单 `docs/tasks/<feature-id>-<slug>.md`（文件名全小写 kebab-case），编码前写清：
   - Feature ID 与目标用户结果
   - 验收条件（可验证）
   - 非目标（明确不做什么）
   - 数据、权限与架构边界
   - 失败恢复与回滚方式（高风险变更必填）
   > 任务单随 PR 接受审查，仅作为该次交付的时点规格，不替代 `docs/feature-map.md` 与 `docs/architecture.md` 作为活文档。

---

## 2. Isolation：一个 Feature 一个 Worktree

1. 每个任务使用独立分支和独立 worktree：
   - 分支名：`feat/<feature-id>-<slug>` 或 `fix/<feature-id>-<slug>`
   - 路径：`../worktrees/<feature-id>-<slug>`（禁止建在主仓库目录内部）
2. 一个 worktree 同一时间只属于一个 Task/Agent；禁止多 Agent 并发写同一工作区，禁止在运行中的主工作区直接开发。
3. 创建 worktree 前记录基线 commit。若主工作区存在未知未提交改动：不覆盖、不格式化、不暂存、不删除；在回报中注明主工作区状态，直接基于目标基线 commit 新建干净的 worktree 隔离开发（除非当前任务显式依赖那些未提交改动，此时应停工确认）。
4. 新建 worktree 后确保依赖可用并先构建 `@pegas/contracts`。若无法创建隔离 worktree，必须停止修改并报告 `BLOCKED`，不得以“改动很小”为由在共享工作区继续。
5. **磁盘与依赖克制**：所有 worktree 共用全局 pnpm store（禁止在 worktree 内生成独立 `.pnpm-store/`）；非桌面端任务禁止在 worktree 中安装 `desktop/` 依赖或执行 `dist:mac` / `dist:win` 安装包构建；正式打包收口到发布阶段或 CI，日常开发优先跑 Web。

---

## 3. Implementation：边界清晰、最小闭环、必须接线

1. 从最小可验证的纵向闭环开始，复用既有领域对象、契约（`@pegas/contracts`）和事实来源，不为不同客户端复制服务端能力。
2. 严禁交付“只过单元测试、未接入生产主链路”的孤岛模块：新能力必须真正接入 `server/src/index.ts`、`RunManager`、HTTP/SSE 路由或对应前端入口，并验证真实数据往返。
3. 涉及数据库、外部副作用、权限或恢复路径时，同步实现幂等、向后兼容、失败恢复与回滚路径。
4. 不顺手修改无关功能；发现相邻问题记录到对应 Feature 或任务列表，不扩大当前分支 diff。

---

## 4. Verification：证据先于完成声明

1. 新功能必须有自动化测试；Bug 修复必须先补能复现原问题的回归测试；涉及数据库写操作或主链路闭环时，必须包含真实 SQLite / API 集成测试。
2. 完成修改前必须在当前 worktree 运行 `pnpm check`（含类型检查、单元测试、`architecture-guard` 与 `lesson-guard`）；仓库启用 `pnpm smoke` 后，涉及进程、持久化、通知、网络或恢复链路时必须同时运行 `pnpm smoke`。
3. 交付报告不能只写“已执行检查”，必须写明通过/失败用例数、验证过的关键场景与尚未覆盖的风险。
4. 禁止通过降低覆盖率阈值、关闭静态检查、跳过测试或放宽 guard 规则来绕过质量问题。
5. 合入或 rebase 最新目标分支后，必须再跑一次完整门禁。

---

## 5. Documentation & Research：活文档同步，调研外置

1. 同一分支中同步更新 `docs/feature-map.md` 的状态、权威实现、自动化证据和下一缺口。
2. 架构边界、运行方式、配置、数据模型或恢复行为变化时，同步更新 `docs/architecture.md`、对应专题文档与 `.env.example`；`docs/` 下所有 Markdown 文件统一使用**全小写 kebab-case** 命名。
3. `Scaffold`、`Partial`、`Usable`、`Hardened` 必须按定义如实标记；存在阻塞闭环或缺少交互入口等关键缺口时，不得标记为 `Usable`。
4. 所有调研、竞品/开源项目分析、第三方抓取资料统一存放在 `../research/<topic>/`，不得放入 `docs/`、源码目录或主仓库根目录。资料应保留来源 URL、获取日期与许可证信息。
5. 吸收调研结论时，只把消化后的 Pegas 自有需求、架构决策与验收条件提炼进正式文档；不得照搬第三方文案、代码或品牌表达。涉及代码复用须单独核验许可证与署名要求。

---

## 6. Integration：独立可审、安全切换、及时清理

1. 一个 PR / commit 序列只承载一个 Feature ID；禁止夹带其他 Task/Agent 的改动。
2. 合并前复核 diff、任务单、`docs/feature-map.md` 及迁移/回滚说明，确认无密钥、本地运行数据、临时构建产物或意外文件。
3. 门禁全绿（启用 CI 后须 CI 全绿）才可合入主分支；合入后在主分支或候选发布上执行关键路径冒烟验证。
4. **自修改安全规则**：Pegas 修改自身代码时，不直接热覆盖正在运行的进程；通过不可变 Candidate 构建并经独立升级/Supervisor 验证后切换，观察失败立即回滚。
5. 合入完成后，及时执行 `git worktree remove` 清理对应 worktree 及已合并分支，避免遗留构建与打包产物（`dist/`、`coverage/`、`desktop/release/`）堆积；定期执行 `pnpm store prune` 回收无引用依赖缓存。

---

## 7. Completion：三态交付报告

每次任务结束必须明确报告以下三种状态之一，并说明剩余风险与回滚方式：

- **`DONE`**：验收条件满足、主链路已接线、完整门禁通过、`docs/feature-map.md` 与相关文档已同步、改动位于独立可审分支/PR 中。
- **`DONE_WITH_CONCERNS`**：核心目标完成，但存在未闭环风险、依赖项受限、环境限制或并发分支冲突；**禁止自动合并**，须由人确认后续动作。
- **`BLOCKED`**：无法获得隔离 worktree、前置依赖缺失、基线存在不可区分归属的冲突改动，或关键验证环境不可用；停止修改并说明阻塞点。

---

## 8. Learning：让返工沉淀为自动化门禁

1. Bug、回滚、重开的问题或失败 Candidate 关闭前，检查 `LESSONS.md` 是否已有同类记录。
2. **自动化门禁优先**：能通过回归测试、`test/lesson-guard.test.ts` 或 `test/architecture-guard.test.ts` 拦截的系统性陷阱，确认 **1 次** 即可直接固化为自动化测试。
3. **文字规则严控膨胀**：
   - 安全、数据丢失、恢复生命线问题：确认 **1 次** 即可晋升为仓库强制规则。
   - 普通流程/规范问题：在 `LESSONS.md` 中按 `Seen` 日期记录，累计在 **3 个独立日期** 出现后才晋升为强制规则。
4. 尚未经 Pegas 自身实践验证的候选规则统一放入 `docs/engineering-todo.md`，不得直接写入本文件扩张强制标准。
