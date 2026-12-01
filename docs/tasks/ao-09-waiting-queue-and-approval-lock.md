# Task: AO-09 Unified `/waiting` Queue & Park-and-Resume SHA-256 Approval Lock

## Feature ID & Goal
- **Feature ID**: `AO-09`
- **Target User Outcome**:
  1. Users can inspect all parked/waiting items (pending approvals, budget-paused `waiting_continue` tasks, active schedules/follow-ups, and pending outbox deliveries) from a single `/waiting` command (Web chat + Telegram) or `GET /v1/ops/waiting`, and cancel any waiting item via `POST /v1/ops/waiting/cancel`.
  2. When a Run parks for approval, Pegas computes and persists a canonical SHA-256 digest of `{ actionKind, summary, payloadPreview }` (stored in `approval.lock.<id>`, audit log, and `progress.md`) and verifies it on resolution/resume so tool arguments cannot drift between approval and execution.

## Acceptance Criteria
1. `computeApprovalPayloadSha256`, `recordApprovalLock`, and `verifyApprovalLock` deterministically hash canonicalized payloads and detect any mutation.
2. `recordWorkerApproval` persists the SHA-256 lock and embeds it in `progress.md` and `run_audit_entries`.
3. `POST /v1/approvals/:id/resolve` verifies the SHA-256 lock (and optional caller `expectedPayloadSha256`), returning HTTP `409 approval_payload_drift` if tampered/drifted, and includes the verified lock hash in the resumed Run's brief.
4. `GET /v1/ops/waiting` returns `{ approvals, continuations, schedules, outbox, totalCount }` with `payloadSha256` on approvals; `POST /v1/ops/waiting/cancel` cancels any of the 4 categories cleanly.
5. Stage-0 router `/waiting` (shared by Web chat & Telegram) returns a formatted summary of all waiting items; `ComposerBar.tsx` exposes `/waiting` in slash completions.
6. Real SQLite/API integration tests verify `/waiting` aggregation, unified cancel, SHA-256 lock match & drift rejection, and `pnpm check` passes.

## Non-Goals
- Does not introduce a destructive SQLite migration (uses existing `kv_state` + `approvals` + `schedules` + `outbox_messages` tables).

## Data, Permissions & Architecture Boundaries
- All `/v1/ops/waiting*` endpoints remain protected by existing Bearer token auth.
- Approval lock verification fails closed (`409`) on hash mismatch.

## Rollback Plan
- Revert `feat/ao-09-waiting-queue-and-approval-lock` commit; `kv_state` lock entries are harmless and ignored if reverted.
