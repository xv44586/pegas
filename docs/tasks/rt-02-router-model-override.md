# Task: RT-02 保留显式覆盖的 Router 模型不被同渠道重存重置

- **Feature ID**: `RT-02`
- **基线 Commit**: `a32616f`
- **目标用户结果**：用户在保存设置表单（携带未变化的 `activeRouterProviderId` 但未显式传 `routerModel`）时，已自定义的 `routerModel` 不会被静默重置回渠道默认模型；仅当实际切换了路由渠道或原本继承旧渠道默认值时才跟随新渠道默认模型。

## 验收条件

1. 显式设置 `routerModel` 后，再次调用 `settings.update({ activeRouterProviderId: sameId, approvalPolicy: ... })` 仍保留原 `routerModel`。
2. 切换到其他 `activeRouterProviderId` 时，仍自动绑定新渠道的 `defaultModel`。
3. `pnpm check` 通过。

## 非目标

- 不改变 `PUT /v1/settings` 契约。

## 失败恢复与回滚方式

- 单行条件判断修复，可直接 `git revert` 回滚。
