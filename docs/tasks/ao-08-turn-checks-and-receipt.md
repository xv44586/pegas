# Task: AO-08 Zero-LLM Turn Checks & Single-Line Redacted Usage Receipt

## Feature ID & Goal
- **Feature ID**: `AO-08`
- **Target User Outcome**:
  1. Every completed Worker Run undergoes deterministic, zero-LLM Turn Checks (unhandled tool errors, step-budget near-limit, terse delivery after heavy tool use, empty delivery) across all executors, surfacing anomaly badges on delivery cards and recording `turn_checks` audit entries for Harness review alongside `👍 / 👎` feedback.
  2. Every delivery card carries a single-line redacted Usage Receipt (`executor · model · tokens · cache% · cost · latency · tools`) with real `cacheHitRatio` computed from reported token usage and strictly zero raw text.

## Acceptance Criteria
1. `server/src/domain/turn-checks.ts` exports `evaluateTurnChecks`, `formatUsageReceipt`, and `RunTelemetryTracker` with zero LLM calls and zero executor-specific leakage.
2. `RunManager` tracks tool failures, token usage (including `cacheReadTokens`), cost, and duration per Run, computes `turnChecks` + `usageReceipt` on completion, attaches them to `delivery_card` metadata, and writes a `turn_checks` audit entry when flagged.
3. `ConversationMessageCards.tsx` renders the single-line `usageReceipt.line` and optional `turnChecks` warning badge in the delivery card footer.
4. `test/turn-checks-and-receipt.test.ts` verifies all deterministic checks, `cacheHitRatio`, redaction, and `RunManager` end-to-end persistence; `pnpm check` and `pnpm ratchets:check` pass.

## Non-Goals
- Does not add any extra LLM judge calls (strictly 0-LLM deterministic checks).
- Does not include raw user prompts or tool outputs in the usage receipt.

## Data, Permissions & Architecture Boundaries
- No SQLite schema migrations required (stored in existing `timeline_events.metadata_json` and `run_audit_entries`).
- Keeps `server/src/executor/run-manager.ts` under 500 lines and zero concrete executor names in `server/src/domain/`.

## Rollback Plan
- Revert `feat/ao-08-turn-checks-and-receipt` commit; extra metadata fields on `delivery_card` are optional and safely ignored if reverted.
