# Task Brief: `MEM-05` 时效记忆（`until` / `expires_at`）与过期自动归档

- **Feature ID**: `MEM-05`（新增能力，登记于 `docs/FEATUREMAP.md` 第 3 节）
- **规划实施分支**: `feat/mem-05-memory-until-auto-archive`
- **规划隔离 Worktree**: `../pegas-workspace/worktrees/mem-05-memory-until-auto-archive`
- **基线 Commit**: `b79e2b0`
- **变更分级**: `High-Risk`（涉及 SQLite Migration `006_memory_expiry.sql`、FTS5 索引同步与 `pinned.md` 原子重渲染）
- **创建日期**: `2026-11-30`

## 目标用户结果

让 Pegas 的记忆系统支持**带有效期的临时规则与事实**（例如「本周出差，晚间暂停非紧急汇报，直到 2026-12-06」或「临时切用测试网关至周五」）：
1. 创建或确认记忆时可附带可选 `until` / `expiresAt` 截止时间；
2. 过期后由单进程调度器与查询门禁自动将其转入只读 `archived` 归档态，自动移出 `memories_fts` 与 `pinned.md` 避免污染后续上下文，同时保留原文供人工追溯且**不触发 Tombstone 永久封杀**。

## 验收条件

1. **SQLite 纯增量迁移（`server/src/storage/migrations/006_memory_expiry.sql`）**：
   - 在 `memories` 表新增可空列 `expires_at TEXT` 与 `archived_at TEXT`；
   - 新增部分索引 `CREATE INDEX IF NOT EXISTS idx_memories_expires_active ON memories(status, expires_at) WHERE expires_at IS NOT NULL;`；
   - 既有行默认 `expires_at = NULL`、`archived_at = NULL`，行为 100% 保持「永不过期」。
2. **契约层升级（`packages/contracts/src/memory.ts`）**：
   - `MemoryStatusSchema` 扩展为 `z.enum(['candidate', 'active', 'archived', 'superseded', 'deleted'])`；
   - `MemoryItemSchema` 新增 `expiresAt: z.string().nullable().default(null)` 与 `archivedAt: z.string().nullable().default(null)`；
   - 提供纯函数 `parseMemoryUntil(until: string)`：支持 `YYYY-MM-DD`（规范化为当日 UTC `23:59:59.999Z`）与合法 ISO-8601 时间戳；非法格式明确返回校验失败，绝不静默丢弃。
3. **存储层与自动归档闭环（`memory-repo.ts` + `memory-service.ts`）**：
   - `MemoryRepository.insert` 与 `mapMemory` 完整读写 `expires_at` / `archived_at`；
   - `MemoryRepository.listPinned`、`searchActive`、`getByIds` 增加双重时间过滤 `(expires_at IS NULL OR expires_at > ?)`，确保巡检窗口间隙内刚过期的记忆不会被注入上下文或被 FTS5 召回；
   - `MemoryRepository.archiveExpired(nowIso)` 在单一 `TransactionManager.run()` 事务内原子执行：找出所有 `status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?` 的记录 → 更新 `status = 'archived'`、`archived_at = nowIso`、`updated_at = nowIso` → 从 `memories_fts` 删除对应条目 → 返回受影响的 `(scope, projectId)` 去重集合；
   - **不写入 Tombstone**：过期归档保留原始 `content`（不覆写为 `[DELETED]`），也不阻断未来用户重新保存相同内容的记忆；
   - `MemoryService.sweepExpiredAndRefresh(nowIso)` 调用 `archiveExpired` 后，仅对发生变动的 `(scope, projectId)` 调用 `renderPinnedFile()`（`fs.rename` 原子替换），无过期记录时 0 文件 I/O；
   - `renderPinnedFile()` 对带 `expiresAt` 的活跃记忆在行内标注 `[until YYYY-MM-DD]`，方便模型与用户直观辨识临时约束。
4. **主链路完整接线**：
   - `server/src/scheduler/scheduler.ts`（`SingleProcessScheduler.tick()`）在每次巡检周期触发 `memoryService.sweepExpiredAndRefresh(nowIso)`；
   - `server/src/index.ts` 启动初始化完成后立刻执行一次启动期过期清扫，确保离线期间过期的记忆重启即刻生效；
   - `server/src/executor/adapters/builtin-agent-adapter.ts` 与 `server/src/executor/builtin-tools.ts` 的 `memory_save` 工具支持可选 `until` 字段并经 `parseMemoryUntil` 校验；
   - `server/src/api/` 记忆查询与管理端点返回 `expiresAt` / `archivedAt`，并允许按 `status=archived` 查看历史已归档记忆。
5. **真实 SQLite 集成与回归测试**：
   - `test/storage-and-migrations.test.ts` 验证 `006_memory_expiry.sql` 升级后 `currentSchemaVersion() === 6`，旧数据兼容且重复启动幂等；
   - `test/memory-and-fts.test.ts` 验证：① 未过期时效记忆正常进入 `pinned.md` 与 FTS5；② 到达 `expiresAt` 后调用 `sweepExpiredAndRefresh` 自动转为 `archived`、移出 FTS5、原子重渲染 `pinned.md`；③ 重复调用 `sweepExpiredAndRefresh` 幂等返回 0 变更；④ 已归档记忆不命中 `isTombstoned`，允许重新提出同类 candidate；⑤ 尚未巡检但已过期的记忆在 `searchActive` / `listPinned` 中立即不可见。
   - 在隔离 worktree 内通过完整 `pnpm check`。

## 非目标

- 不支持需要 LLM 周期性判断的自然语言事件型过期条件（如「等某项目上线后再过期」——避免后台静默消耗 Token）。
- 不自动物理删除已过期记忆原文（统一保留 `status = 'archived'` 供审计与查阅）。
- 不引入向量数据库或后台全自动记忆蒸馏（遵守 `docs/ARCHITECTURE.md §1.3`）。
- 不在本 Feature 内大改 Web 设置页记忆编辑器的完整 UI 布局（先保证 API 与底层契约透出，前端展示增量迭代）。

## 数据、权限与架构边界

- **数据边界**：
  - 仅在 `memories` 表新增 2 个可空列（`expires_at`、`archived_at`）与 1 个部分索引，保持 18 张核心表数量不变；
  - 严禁触碰人写只读的 `manual.md`，仅单向原子重渲染 `pinned.md`。
- **权限边界**：
  - 经工具写入的时效记忆依然走 `proposeCandidate` 安全扫描 + `candidate` 待确认流程（且与 `AO-05` 持久化写风控兼容）；
  - `external_obs` 来源记忆仍禁止直接升格为 `preference`。
- **架构边界**：
  - 所有 SQLite 写操作严格封装在 `TransactionManager.run()` 内，禁止裸 `BEGIN IMMEDIATE`；
  - `memories_fts` 与 `memories` 状态变更在同一事务内完成，确保索引零漂移。

## 失败恢复与回滚方式

- **幂等与崩溃恢复**：
  - `archiveExpired(nowIso)` 仅筛选 `status = 'active' AND expires_at <= ?`，重复执行天然幂等；
  - 若进程在 `archiveExpired` 提交后、`renderPinnedFile` 落盘前崩溃，下次服务启动立即重扫或重新渲染即可自愈；`renderPinnedFile` 采用临时文件 + `fs.rename` 原子替换，不会产生半截 `pinned.md`。
- **向后兼容与回滚**：
  - `006_memory_expiry.sql` 仅执行 `ALTER TABLE ADD COLUMN`（可空列）与 `CREATE INDEX`，旧版本代码读取 `SELECT *` 时自动忽略未知列；
  - 若需彻底回滚 Schema，发布前可通过既有 `scripts/pegas-upgrade.mjs` 的 `VACUUM INTO` 单文件备份原子恢复数据库并回退代码版本；业务层如需应急关闭自动归档，可将调度器清扫入口跳过而不影响正常读写。
