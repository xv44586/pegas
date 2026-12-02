# Task: ENG-01 / ENG-02 End-to-End Smoke Script, GitHub Actions CI, Feature Map Sync & Phase 3 TODO

## Feature ID & Goal
- **Feature ID**: `ENG-01` (with `ENG-02` CI workflow and `docs/feature-map.md` / `docs/engineering-todo.md` sync)
- **Target User Outcome**: Provide a fast, isolated `pnpm smoke` end-to-end check that boots the real Pegas server, verifies SQLite migrations, `/healthz`, authenticated API, SSE stream, and graceful shutdown; wire GitHub Actions CI (`.github/workflows/ci.yml`); sync `docs/feature-map.md` statuses with actual code; and log Phase 3 (External MCP Client + OAuth refresh lock & silent degradation) into `docs/engineering-todo.md`.

## Acceptance Criteria
1. `scripts/smoke.mjs` exists and `package.json` defines `"smoke": "node scripts/smoke.mjs"`.
2. Running `pnpm smoke` boots the real server on an ephemeral localhost port with a temporary `PEGAS_HOME`, passes `/healthz`, auth check, SSE check, and exits cleanly with code 0.
3. `.github/workflows/ci.yml` runs `pnpm check`, `pnpm ratchets:check`, and `pnpm smoke` on push/PR.
4. `docs/engineering-todo.md` marks `ENG-01` and `ENG-02` as landed and records Phase 3 (`GW-04` External MCP Client + OAuth refresh locking & silent degradation) as future TODO.
5. `docs/feature-map.md` accurately reflects implemented UI/ops features (`OPS-01`, `EX-05`, `EX-06`, `RT-06`) and `GW-04` next gap.

## Non-Goals
- Does not implement external MCP Client transport yet (explicitly deferred to Phase 3 TODO per user instruction).

## Data, Permissions & Architecture Boundaries
- `scripts/smoke.mjs` always uses an isolated temp `PEGAS_HOME` and never touches `~/.pegas`.

## Rollback Plan
- Revert `feat/eng-01-smoke-ci-and-docs` commit.
