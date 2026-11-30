import type { ExecutionRequest, ExecutorAdapter, ExecutorEvent, ExecutorHandle } from '../adapter.js';

export class MockExecutorAdapter implements ExecutorAdapter {
  readonly id = 'mock';

  async healthCheck(): Promise<{ ok: boolean; detail?: string }> {
    return { ok: true, detail: 'M1 local mock executor ready' };
  }

  async startRun(request: ExecutionRequest): Promise<ExecutorHandle> {
    let cancelled = false;
    return {
      pgid: process.pid,
      async *events(): AsyncIterable<ExecutorEvent> {
        yield { type: 'session_bound', sessionRef: `mock-session-${request.runId}` };
        yield { type: 'tool_start', callId: 'c1', toolName: 'inspect_workspace', argsPreview: request.workingDirectory };
        yield { type: 'tool_end', callId: 'c1', ok: true, exitCode: 0, outputPreview: `Ports ${request.allocatedPorts.api}/${request.allocatedPorts.web}` };
        if (cancelled) {
          yield { type: 'failed', error: 'Cancelled by user' };
          return;
        }
        yield { type: 'text_delta', text: `Completed mock execution for task ${request.taskId ?? 'chat'}.` };
        yield {
          type: 'usage',
          provider: 'mock',
          model: 'mock-v1',
          inputTokens: request.context.tokenBreakdown.total,
          outputTokens: 48,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          estimatedCostUsd: 0,
        };
        yield { type: 'completed', summary: 'Mock run succeeded.' };
      },
      async steer(): Promise<void> {},
      async resolveApproval(): Promise<void> {},
      async cancel(): Promise<void> {
        cancelled = true;
      },
    };
  }
}
