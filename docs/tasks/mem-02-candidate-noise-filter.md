# Task: MEM-02 Candidate Memory Noise Filter (`is_ops_state` & `restates`)

## Feature ID & Goal
- **Feature ID**: `MEM-02`
- **Target User Outcome**: Prevent ephemeral runtime/ops noise (`is_ops_state`, e.g., PID/port/run completion logs) and duplicate restatements of already-active memories or `manual.md` rules (`restates`) from polluting the `candidate` memory queue.

## Acceptance Criteria
1. `server/src/domain/memory-service.ts` exports `isOpsStateNoise(content)` and `isRestatementOfExisting(content, existingTexts)`.
2. `MemoryService.proposeCandidate()` rejects transient ops-state noise for inferred/external candidates and rejects restatements of existing `active`/`candidate` memories or `manual.md` entries.
3. Legitimate durable facts/preferences remain accepted as `candidate` memories without false positives.
4. `test/memory-and-fts.test.ts` covers `is_ops_state` rejection, `manual.md` & active-memory `restates` deduplication, and clean acceptance; `pnpm check` and `pnpm ratchets:check` pass.

## Non-Goals
- Does not add an LLM consolidation call (strictly 0-LLM deterministic filter).
- Does not block explicit user-created memories via `createMemory()`.

## Data, Permissions & Architecture Boundaries
- No SQLite schema changes.
- Keeps `manual.md` strictly read-only.

## Rollback Plan
- Revert `feat/mem-02-candidate-noise-filter` commit.
