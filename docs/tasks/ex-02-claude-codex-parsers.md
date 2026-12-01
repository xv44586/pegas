# Task: EX-02 Claude Code & Codex Streaming JSON Parsers

## Feature ID & Goal
- **Feature ID**: `EX-02`
- **Target User Outcome**: When running tasks via `claude_code` (`--output-format stream-json`) or `codex` (`exec --json`), Pegas streams real-time session binding, assistant text deltas, tool start/end events, usage telemetry, and completion/failure events instead of dropping all structured JSONL output (`parseLine: () => null`).

## Acceptance Criteria
1. `claude-code-adapter.ts` exports `parseClaudeCodeJsonLine(line)` parsing `system/init` (`session_bound`), `stream_event` (`text_delta`), `assistant` (`tool_start` / committed `text_delta`), `user` (`tool_end`), `result` (`completed` / `failed`), and `error` (`failed`), and wires `buildCliTaskPrompt` + `applyIsolatedLlmEnv`.
2. `codex-adapter.ts` exports `parseCodexJsonLine(line)` parsing `thread.started` (`session_bound`), `item.started` (`tool_start`), `item.completed` (`tool_end` / committed `text_delta`), `turn.completed` (`usage`), and `turn.failed` / `error` (`failed`), and wires `buildCliTaskPrompt` + `applyIsolatedLlmEnv`.
3. Non-JSON or malformed lines return `null` safely without throwing.
4. `test/cli-adapters.test.ts` verifies both parsers across all event types and malformed inputs, and `pnpm check` passes.

## Non-Goals
- Does not require `claude` or `codex` binaries to be installed in CI to pass unit tests.
- Does not modify `packages/contracts` (keeps zero backend leakage).

## Data, Permissions & Architecture Boundaries
- Adapter-specific parsing stays strictly inside `server/src/executor/adapters/{claude-code,codex}-adapter.ts`.
- Uses `applyIsolatedLlmEnv` so host global provider keys are scrubbed before applying Pegas's `llmBinding`.

## Rollback Plan
- Revert `feat/ex-02-claude-codex-parsers` commit.
