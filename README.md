# Pegas v2

极简、单进程、可长期自迭代的个人主力 Agent（v2.8.0）。以 TypeScript + Zod 契约为单一真相源，基于 SQLite（WAL + FTS5）实现统一控制面、异构执行器编排、Always-On 后台原语、书桌（Desk）自动化、v2.5 调度演化机制与多端入口。

## 核心能力

- **统一控制面与两阶段路由**：支持 Stage 0 确定性路由（`/tasks`、`/stop`、`/team`、`@项目`、`#任务`）与 Stage 1 Pure Router（多轮上下文、项目归属与置信度门控），附带 Router Trace 透明透视与 Chat 一键转 Task。
- **v2.5 调度与演化机制**：
  - **`off` / `observe` / `auto` 三档试跑**：定时规则与书桌新建默认 `observe`（命中仅写 `"would accept"` 审计日志不真建 Task），验证准确率后再切至 `auto`。
  - **Worker 主动退回（`POST /bridge/handback`）**：运行中 Worker 判定人类追问超出当前 Task 范围时，显式附带 `reason` 退回 Pure Router 重新评估派单。
  - **`3 + 1` 人类优先预留槽**：常规并发槽（默认 3）被后台/定时任务占满时，人类交互直通 `+1` 应急槽位并优先抢占空闲槽，防止交互被饿死。
  - **内置 Profile `base` 版本追踪**：未修改的内置 Role Profile 随新版自动更新；用户覆写过的 Profile 保留自定义内容，并在设置页标出 `Default updated` 徽章与行级 diff，支持一键「保留我的修改」或「采用新版默认」。
- **异构执行器与私有隔离**：统一管理外部 CLI 与内置 `builtin` 兜底执行器，为各执行器提供 `~/.pegas/executors/<id>/` 私有态隔离，支持 `/team` 临时多 Agent 协作与 Local Bridge 通信。
- **Always-On 原语与四层风控**：内置 Event Inbox / Outbox / Follow-up 持久化调度、审批挂起时的 Park-and-Resume 断点续传（`progress.md`）、文件化 Role Profile（`~/.pegas/profiles/*.md`）、L0–L3 `AutoGuardPipeline` 风控熔断以及 Streamable HTTP MCP Hub & Team Bus。
- **书桌（Desk）机制**：支持目录双模式确定性扫描（`poll` 时间槽对齐 + `fs_watch` 防抖），只读 `DESK.md` 防自激执行，无变化 0 Token 短路，支持 `deny_on_prompt` / `ask_human` 审批策略与一键升格转入对话。
- **记忆系统与多协议 LLM 网关**：L1 `manual.md` + L2 `pinned.md` 原子更新、Tombstone 防复活、FTS5 检索与 5 段 Context Inspector；统一封装 `openai-chat` / `openai-responses` / `anthropic` / `gemini` 四协议、阶梯用量账本（Usage Ledger）、预算硬熔断与微秒级正则出站脱敏。
- **多端交互与运维**：提供 React 19 Web 控制台（实时 SSE、8 类结构化工具结果与 7 种 Artifact 卡片）、单进程 Electron 桌面客户端（托盘常驻、闲置轻量模式、远程连接模式）、Telegram Bot 双向通道、每日简报及含 `VACUUM INTO` 备份的安全升级脚本。

## 目录结构

```text
pegas/
├── packages/contracts/   # 唯一真相 Zod Schema（领域模型、Memory、Router、LLM、Desk、SSE 与安全契约）
├── server/               # 单进程 Node.js 后端（API/SSE/MCP HTTP、Router、执行器、Always-On、Desk、SQLite）
├── web/                  # Vite + React 19 + Tailwind CSS v4 前端工作台
├── desktop/              # 单进程 Electron 桌面客户端（托盘、快捷键、闲置销毁渲染进程）
├── test/                 # 21 组 Vitest 测试套件（含架构红线守卫、路由、记忆、书桌、v2.5 调度与风控回归测试）
├── scripts/              # 运维脚本（pegas-upgrade.mjs 安全构建、备份与回滚）
├── docs/                 # 架构、Feature Map、设计文档、任务单（docs/tasks/）与候选规则（engineering-todo.md）
├── AGENTS.md             # 开发流程规范、Worktree 隔离与交付门禁
├── LESSONS.md            # 工程踩坑记录与守卫规则
└── .env.example          # 本地环境变量模板（请勿提交真实 .env）
```

## 环境要求

- **Node.js** `>= 24.9.0`
- **pnpm**（建议使用 Corepack 或全局安装最新 pnpm）

## 快速开始

### 1. 配置环境变量

复制环境变量模板并填入真实配置（`.env` 已纳入 `.gitignore`，切勿提交至版本库）：

```bash
cp .env.example .env
```

常用环境变量说明：

| 变量名 | 必填 | 默认值 | 说明 |
| :--- | :---: | :--- | :--- |
| `PEGAS_API_TOKEN` | 是 | — | 后端 API 鉴权令牌（Fail-Closed 策略，必须设置为强随机值） |
| `VITE_PEGAS_API_TOKEN` | 是 | — | Web 前端请求鉴权令牌（需与 `PEGAS_API_TOKEN` 一致） |
| `PEGAS_HOME` | 否 | `~/.pegas` | 本地数据目录（SQLite、记忆、执行器私有态、产物、日志等） |
| `PEGAS_HOST` / `PEGAS_PORT` | 否 | `127.0.0.1` / `4310` | 后端监听地址与端口 |
| `PEGAS_LLM_BASE_URL` | 按需 | `https://api.openai.com/v1` | Router / Chat / Briefing 默认模型接口地址 |
| `PEGAS_LLM_API_KEY` | 按需 | — | 模型接口 API Key |
| `PEGAS_LLM_MODEL` | 按需 | `gpt-4o-mini` | 默认模型名称 |
| `PEGAS_TELEGRAM_BOT_TOKEN` | 否 | — | Telegram Bot Token（可选远程通道） |
| `PEGAS_TELEGRAM_ALLOWED_USER_ID` | 否 | — | 允许交互的 Telegram User ID |
| `PEGAS_ASR_BASE_URL` / `PEGAS_ASR_API_KEY` | 否 | — | Whisper 兼容语音转写接口配置 |

### 2. 安装依赖与校验

```bash
pnpm install
pnpm check          # 全量 TypeScript 类型检查 + 21 组 Vitest 单元测试
```

### 3. 启动开发环境

```bash
pnpm dev            # 并行启动后端 (:4310) 与 Web 前端 (:4311)
```

浏览器打开 `http://127.0.0.1:4311` 即可进入工作台。

### 4. 常用命令

```bash
pnpm dev:server       # 仅启动后端服务
pnpm dev:web          # 仅启动 Web 前端
pnpm dev:desktop      # 构建并启动 Electron 桌面客户端
pnpm build            # 构建 contracts / server / web
pnpm build:desktop    # 构建桌面端代码
pnpm test             # 运行全部 Vitest 测试
pnpm test:coverage    # 运行测试并输出覆盖率报告
pnpm upgrade          # 执行安全升级（drain + 构建 + SQLite 备份 + 失败回滚）
```

## 设计与工程文档

- [AGENTS.md](./AGENTS.md) — 开发流程规范、Worktree 隔离与交付门禁
- [LESSONS.md](./LESSONS.md) — 工程踩坑记录与守卫规则
- [docs/feature-map.md](./docs/feature-map.md) — 功能全景与实现状态（唯一真相）
- [docs/engineering-todo.md](./docs/engineering-todo.md) — 候选工程规则与待建门禁
- [docs/architecture.md](./docs/architecture.md) — Pegas v2 总体架构设计
- [docs/router-memory-design.md](./docs/router-memory-design.md) — 路由器与记忆系统设计
- [docs/always-on-primitives.md](./docs/always-on-primitives.md) — Always-On 原语与 Park-and-Resume 设计
- [docs/desk-mechanism-design.md](./docs/desk-mechanism-design.md) — 书桌（Desk）机制设计
- [docs/worker-profile-mcp.md](./docs/worker-profile-mcp.md) — 文件化 Role Profile 与 MCP Hub 设计
- [docs/ui-ux-design.md](./docs/ui-ux-design.md) — Web UI/UX 基础交互规范
- [docs/ui-ux-v5-unified-thread-architecture.md](./docs/ui-ux-v5-unified-thread-architecture.md) — V5 统一对话与单事聚焦设计
- [docs/desktop-client-guide.md](./docs/desktop-client-guide.md) — 桌面客户端架构选型与落地指南
