# Pegas V3 候选

Pegas 是以桌面端为主用入口、Telegram 为移动入口的常驻个人 Agent。后端由单个服务进程持有业务状态。以 TypeScript + Zod 契约为单一真相源，基于 SQLite（WAL + FTS5）实现统一控制面、Pi RPC 执行、Always-On 后台原语、定时调度与多端入口。

## 核心能力

- **统一控制面**。显式事项和管理命令走确定性入口。Router 在聊天、新建事项和继续事项之间选择，归属不清时追问。
- **对话与事项聚焦**。在主对话委托工作、处理审批和查看交付回执。在事项详情核对当前进度、决定、检查结果和 Diff，准备好后手动验收。
- **调度与演化机制**：
  - **定时任务与提醒**。普通规则默认关闭，可显式开启自动派发。获批的提醒及已授权的跟进照常触发。
  - **退回超出范围的插话**。主对话显示原事项入口。用户可重新发送并明确要继续哪件事或新建事项。
  - **`3 + 1` 人类优先预留槽**：常规并发槽（默认 3）被后台/定时任务占满时，人类交互直通 `+1` 应急槽位并优先抢占空闲槽，防止交互被饿死。
  - **内置 Profile `base` 版本追踪**。未修改的内置 Role Profile 随新版自动更新，用户覆写保留在 `~/.pegas/profiles/<角色 ID>.md`。可以直接编辑角色文件，也可以通过鉴权的角色 API 查看版本差异和处理默认模板更新。
- **Pi RPC 与项目隔离**。Worker 通过 Pi 执行。项目私有会话保存在 Pegas 数据目录，工具调用经 Local Bridge 校验。
- **Always-On 与运行权限**：内置 Event Inbox / Outbox / Follow-up 持久化调度、审批挂起时的 Park-and-Resume 断点续传（`progress.md`）、文件化 Role Profile（`~/.pegas/profiles/*.md`）、工作区权限校验和精确外部写入审批。
- **记忆系统与多协议 LLM 网关**：L1 `manual.md` + L2 `pinned.md` 原子更新、Tombstone 防复活、FTS5 检索与 5 段 Context Inspector；统一封装 `openai-chat` / `openai-responses` / `anthropic` / `gemini` 四协议、阶梯用量账本（Usage Ledger）、预算停顿与续跑、规则驱动的出站脱敏。
- **多端交互与运维**：提供 React Web 控制台、托盘常驻的 Electron 客户端、Telegram 双向消息与每日简报。服务升级在确认停机后备份 SQLite，再验证并激活独立候选。

## 目录结构

```text
pegas/
├── packages/contracts/   # 唯一真相 Zod Schema（领域模型、Memory、Router、LLM、SSE 与安全契约）
├── server/               # 单进程 Node.js 后端（HTTP/SSE、Local Bridge、Router、Pi RPC、SQLite）
├── web/                  # Vite + React 19 + Tailwind CSS v4 前端工作台
├── desktop/              # Electron 桌面客户端（托盘、渲染与内置后端）
├── test/                 # Vitest 单元、SQLite/API 集成、真实进程恢复与架构守卫
├── scripts/              # 运维脚本（pegas-upgrade.mjs 安全构建、备份与回滚）
├── docs/                 # 架构、Feature Map、设计文档、任务单（docs/tasks/）与候选规则（engineering-todo.md）
├── AGENTS.md             # 开发流程规范、Worktree 隔离与交付门禁
├── LESSONS.md            # 工程踩坑记录与守卫规则
└── .env.example          # 本地环境变量模板（请勿提交真实 .env）
```

## 环境要求

- **Node.js** `>= 24.9.0`
- **pnpm** 10（与 CI 保持一致）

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
pnpm install --frozen-lockfile
pnpm check          # TypeScript 类型检查与 Vitest 测试
```

### 3. 启动开发环境

本机开发需要 Pi 1.7.0。服务端默认从 PATH 查找 `pi`，也可通过 `PEGAS_V3_PI_BIN` 指定路径。模型与设置页显示 Pi 的可用状态。

```bash
pnpm dev            # 并行启动后端 (:4310) 与 Web 前端 (:4311)
```

浏览器打开 `http://127.0.0.1:4311` 即可进入工作台。试跑可指定空的 `PEGAS_HOME`。若启动检测到旧 V2 测试库，按切换手册处理。[V3 切库与回滚](docs/upgrade-and-rollback.md)

### 4. 常用命令

```bash
pnpm dev:server       # 仅启动后端服务
pnpm dev:web          # 仅启动 Web 前端
pnpm dev:desktop      # 启动 Electron 开发端，运行条件见桌面指南
pnpm build            # 构建 contracts / server / web / desktop
pnpm build:desktop    # 构建桌面端代码
pnpm test             # 运行全部 Vitest 测试
pnpm test:coverage    # 运行测试并输出覆盖率报告
pnpm ratchets:check   # 验证工程棘轮
pnpm smoke --dist     # 在生产构建后验证服务启动、鉴权、SSE 与停机
```

## 设计与工程文档

- [文档导航](docs/index.md)连接总体架构、专题设计与开发规则。
- [V3 架构](docs/v3-slim-architecture.md)和[验收清单](docs/v3-acceptance-checklist.md)记录候选的设计、已验证行为和待实机验证项。
- [2.8.0 发布说明](docs/release-notes-v2-8-0.md)保留上一版的交付记录。
- [V5 统一对话与单事聚焦](docs/ui-ux-v5-unified-thread-architecture.md)说明各页面职责和数据来源。
- [Feature Map](docs/feature-map.md)记录实现状态、证据与缺口。
- [桌面运行指南](docs/desktop-client-guide.md)与[升级及回滚](docs/upgrade-and-rollback.md)提供运行和服务切换说明。
