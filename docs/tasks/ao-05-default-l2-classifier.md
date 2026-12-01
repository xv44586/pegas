# Task: AO-05 Default L2 Auto-Guard Classifier Wiring

## Feature ID & Goal
- **Feature ID**: `AO-05`
- **Target User Outcome**: Under `workspace_auto` or taint-escalated `auto_guard` actions, Pegas runs a real lightweight L2 LLM classifier using the configured `router` model slot instead of always failing closed because no classifier hook was injected in `server/src/index.ts`.

## Acceptance Criteria
1. `SettingsService` exposes `completeRouterWithFallback(messages)` reusing `SessionPrivacyRedactor` and fallback provider logic.
2. `server/src/domain/auto-guard.ts` exports `parseClassifierVerdict(raw)` and `createDefaultAutoGuardClassifier(settings)` using `buildClassifierPrompt(req)` and `ClassifierVerdictSchema`.
3. `server/src/index.ts` wires `createDefaultAutoGuardClassifier(settings)` into `BuiltinAgentAdapter`.
4. Unparseable responses, schema mismatches, or provider errors strictly fail closed (`escalate_human` / `park_for_approval`).
5. Automated tests cover `allow`, `block`, `escalate_human`, malformed JSON fail-closed, and provider error fail-closed, and `pnpm check` passes.

## Non-Goals
- Does not change L0 hard-deny patterns or L1 policy rules.
- Does not add a separate classifier-only provider UI setting (reuses existing `router` lightweight slot).

## Data, Permissions & Architecture Boundaries
- No SQLite schema changes.
- All classifier prompts pass through `SessionPrivacyRedactor` before leaving the process.
- Fail-closed invariant preserved: any failure parks for human approval (`L2`/`L3`), never silently allows.

## Rollback Plan
- Revert the `feat/ao-05-default-l2-classifier` merge commit; `BuiltinAgentAdapter` falls back to optional `classifier?: ClassifierHook` (fail-closed when omitted).
