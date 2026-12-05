# RT-07 RunManager 依赖边界

V3 控制面通过同一个 RunManager 派发、续跑和恢复事项。生产入口与测试夹具使用具名构造参数，按存储、执行、工作区和控制四个职责传入，避免位置参数顺序决定注入结果。

## 验收

- 生产服务以具名的 `stores`、`runtime`、`workspace`、`control` 组装 RunManager。现有调用点使用相同构造契约。
- HTTP 创建、排队、审批续跑、恢复及工作区释放继续通过现有 SQLite 集成测试。源码及编译产物通过冒烟。
- `pnpm check` 和 `pnpm ratchets:check` 通过。

## 边界

运行策略、依赖实例的生命周期、权限校验、SQLite 和对外 API 沿用当前实现。只调整构造接线和直接使用这些依赖的代码。回滚按普通代码提交执行。
