# UI-13：补完「能力与记忆」弹窗 3 子页（记忆与项目 / Skills / MCP 与工具）

- **Feature ID**: `UI-13`
- **基线 commit**: `4ad5939`
- **目标用户结果**: 按 V6 设计规格补齐「能力与记忆」弹窗的 3 个子页 Tab（`记忆与项目`、`Skills`、`MCP 与工具`），通过只读后端端点 `GET /v1/skills` 与 `GET /v1/mcp` 真实展示本机已加载 Skills、外部 MCP 注册表及运行时能力状态，并美化「应用范围」下拉控件。

## 验收条件
1. 后端新增 `GET /v1/skills`（读取 `snapshotSkills(dataDir)`）与 `GET /v1/mcp`（读取 `loadExternalMcpRegistry(dataDir)` 与 `listCapabilities()`）。
2. `CapabilitiesModal` 顶部展示 `记忆与项目`、`Skills`、`MCP 与工具` 3 个可切换子页 Tab。
3. `KnowledgePage` 在弹窗内嵌时不重复渲染大标题，且 `应用范围` `<select>` 使用统一边框与圆角样式。
4. `pnpm check` 全绿，新增后端端点与前端 3 Tab 回归测试。

## 非目标
- 不绕过 L1 审批直接在前端裸写 `SKILL.md` 或 `registry.yaml`。
