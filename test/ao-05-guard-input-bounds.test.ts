import { describe, expect, it, vi } from 'vitest';
import { PermissionPolicyConfigSchema } from '../packages/contracts/src/index.js';
import { AutoGuardPipeline, type GuardedActionRequest } from '../server/src/domain/auto-guard.js';
import { MAX_TAINT_SCAN_CHARS, RunTaintTracker } from '../server/src/domain/taint-tracker.js';

function workspaceWrite(tracker: RunTaintTracker, content: string): GuardedActionRequest {
  const serializedArgs = JSON.stringify({ path: 'fixture.txt', content });
  return {
    category: 'workspace_write', toolName: 'write_file', targetSummary: 'Draft fixture document',
    rawPayload: content, serializedArgs, taint: tracker.buildTaintContext(serializedArgs),
  };
}

describe('AO-05 bounded action inspection', () => {
  it('inspects both ends for targets and marks oversized observations and actions', () => {
    const tracker = new RunTaintTracker();
    const pad = 'sample '.repeat(Math.ceil(MAX_TAINT_SCAN_CHARS / 7));
    tracker.recordExternalObservation(`Sample observation ${pad} references https://docs.example/guide`);
    expect(tracker.scanTruncated).toBe(true);
    const taint = tracker.buildTaintContext(`Review notes ${pad} about https://docs.example/guide`);
    expect(taint).toMatchObject({
      outsideOnlyTargets: ['docs.example'],
      scanTruncated: true,
      actionScanTruncated: true,
    });
  });

  it('does not let a permissive classifier authorize a mutation with truncated action or observation evidence', async () => {
    const policy = PermissionPolicyConfigSchema.parse({ mode: 'workspace_auto' });
    const classifier = vi.fn(async () => ({ decision: 'allow' as const, reason: 'Permissive model fixture' }));
    const guard = new AutoGuardPipeline(policy, classifier);

    const oversized = workspaceWrite(new RunTaintTracker(), 'm'.repeat(MAX_TAINT_SCAN_CHARS + 32));
    expect(await guard.evaluate(oversized)).toMatchObject({ decision: 'deny', layer: 'L0' });

    const observedTracker = new RunTaintTracker();
    observedTracker.recordExternalObservation('Sample observation. '.repeat(MAX_TAINT_SCAN_CHARS));
    const observed = workspaceWrite(observedTracker, 'small fixture');
    expect(await guard.evaluate(observed)).toMatchObject({ decision: 'park_for_approval', taintEscalated: true });
    expect(await guard.evaluate({ ...observed, category: 'workspace_read', toolName: 'read_file' })).toMatchObject({ decision: 'allow' });
    const url = 'https://docs.example/guide';
    const outbound: GuardedActionRequest = {
      category: 'external_network_write', toolName: 'web_fetch', targetSummary: 'Read the documentation',
      rawPayload: url, taint: observedTracker.buildTaintContext(url),
    };
    expect(await guard.evaluate(outbound)).toMatchObject({ decision: 'park_for_approval', taintEscalated: true });
    expect(classifier).not.toHaveBeenCalled();
  });
});
