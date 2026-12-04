import { describe, expect, it, vi } from 'vitest';
import { PermissionPolicyConfigSchema } from '../packages/contracts/src/index.js';
import { AutoGuardPipeline } from '../server/src/domain/auto-guard.js';
import { MAX_TAINT_SCAN_CHARS, RunTaintTracker } from '../server/src/domain/taint-tracker.js';
import { buildBuiltinGuardRequest } from '../server/src/executor/adapters/builtin-guard-helper.js';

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

  it('passes the full bounded action and allows normal reads', async () => {
    const content = `${'sample '.repeat(1400)} End of fixture.`;
    const tracker = new RunTaintTracker();
    const { request } = buildBuiltinGuardRequest({
      toolName: 'write_file', args: { path: 'notes.txt', content },
      argsPreview: 'Draft fixture document', tracker, ownerIntent: 'Create a sample document',
    });
    expect(request.rawPayload).toBe(content);
    expect(JSON.parse(request.serializedArgs!)).toEqual({ path: 'notes.txt', content });
    expect(request.taint?.actionScanTruncated).toBeUndefined();

    tracker.recordExternalObservation('Sample observation. '.repeat(MAX_TAINT_SCAN_CHARS));
    const { request: read } = buildBuiltinGuardRequest({
      toolName: 'read_file', args: { path: 'notes.txt' },
      argsPreview: 'Read fixture document', tracker, ownerIntent: 'Read sample notes',
    });
    const guard = new AutoGuardPipeline(PermissionPolicyConfigSchema.parse({ mode: 'workspace_auto' }));
    expect(await guard.evaluate(read)).toMatchObject({ decision: 'allow', layer: 'L1' });
  });

  it('does not let a permissive classifier authorize a mutation with truncated action or observation evidence', async () => {
    const policy = PermissionPolicyConfigSchema.parse({ mode: 'workspace_auto' });
    const classifier = vi.fn(async () => ({ decision: 'allow' as const, reason: 'Permissive model fixture' }));
    const guard = new AutoGuardPipeline(policy, classifier);

    const completeTracker = new RunTaintTracker();
    const oversized = buildBuiltinGuardRequest({
      toolName: 'write_file',
      args: { path: 'fixture.txt', content: 'm'.repeat(MAX_TAINT_SCAN_CHARS + 32) },
      argsPreview: 'Draft fixture document',
      tracker: completeTracker,
      ownerIntent: 'Create a sample document',
    });
    expect(await guard.evaluate(oversized.request)).toMatchObject({ decision: 'deny', layer: 'L0' });

    const observedTracker = new RunTaintTracker();
    observedTracker.recordExternalObservation('Sample observation. '.repeat(MAX_TAINT_SCAN_CHARS));
    const observed = buildBuiltinGuardRequest({
      toolName: 'write_file',
      args: { path: 'fixture.txt', content: 'small fixture' },
      argsPreview: 'Draft fixture document',
      tracker: observedTracker,
      ownerIntent: 'Create a sample document',
    });
    expect(await guard.evaluate(observed.request)).toMatchObject({ decision: 'park_for_approval', taintEscalated: true });
    expect(await guard.evaluate({ ...observed.request, category: 'workspace_read', toolName: 'read_file' })).toMatchObject({ decision: 'allow' });
    const outbound = buildBuiltinGuardRequest({
      toolName: 'web_fetch',
      args: { url: 'https://docs.example/guide' },
      argsPreview: 'Read the documentation',
      tracker: observedTracker,
      ownerIntent: 'Read sample documentation',
    });
    expect(await guard.evaluate(outbound.request)).toMatchObject({ decision: 'park_for_approval', taintEscalated: true });
    expect(classifier).not.toHaveBeenCalled();
  });


});
