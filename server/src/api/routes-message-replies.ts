import { randomUUID } from 'node:crypto';
import type { Project, TimelineEvent } from '@pegas/contracts';
import type { RouterTrace } from '../domain/router-service.js';
import type { ServerDeps } from './server.js';

export function recordAssistantReply(
  deps: Pick<ServerDeps, 'tasks'> & Partial<Pick<ServerDeps, 'sse'>>,
  sourceChannel: TimelineEvent['sourceChannel'],
  routerTrace: RouterTrace | null,
  sourceUserText: string,
  reply: string,
  taskId: string | null = null,
  extraMeta?: Record<string, unknown>,
  broadcast = true,
): string {
  const eventId = `ev-${randomUUID().slice(0, 8)}`;
  deps.tasks.insertTimelineEvent({
    id: eventId, taskId, runId: null, sourceChannel, externalMessageId: null,
    kind: 'assistant_reply', content: reply, steerConsumedByRunId: null,
    metadata: { ...(routerTrace ? { routerTrace } : {}), sourceUserText, ...(extraMeta ?? {}) },
    createdAt: new Date().toISOString(),
  });
  if (broadcast) deps.sse?.broadcast({ type: 'timeline_updated', eventId, taskId });
  return eventId;
}

export async function composeChatReply(deps: ServerDeps, activeProjects: Project[], priorEvents: TimelineEvent[], text: string): Promise<string> {
  const activeChat = deps.settings?.getActiveProvider('chat');
  let replyText = '请先前往「模型与设置」页面配置大模型 Base URL、API Key 与模型名称，保存后即可直接对话。';
  if (deps.settings && activeChat && (activeChat.profile.apiKey || activeChat.profile.baseUrl.includes('127.0.0.1') || activeChat.profile.baseUrl.includes('localhost'))) {
    try {
      const pinned = deps.memories?.listPinned('user', null) ?? [];
      const memBlock = pinned.length > 0 ? `\nUser preferences:\n${pinned.map((m) => `- ${m.content}`).join('\n')}` : '';
      const projBlock = activeProjects.length > 0
        ? `\nRegistered projects:\n${activeProjects.map((p) => `- ${p.name} (${p.workspacePaths.find((w) => w.isPrimary)?.path ?? 'no path'})`).join('\n')}`
        : '';
      const historyMsgs = priorEvents
        .filter((e) => !e.taskId && !e.metadata?.supersededByEventId && (e.kind === 'user_message' || e.kind === 'assistant_reply'))
        .slice(-8)
        .map((e) => ({
          role: (e.kind === 'user_message' ? 'user' : 'assistant') as 'user' | 'assistant',
          content: e.content.slice(0, 600),
        }));
      const completion = await deps.settings.completeChatWithFallback([
        { role: 'system', content: `You are Pegas, a concise personal AI assistant. Reply in the user language and use the conversation history and registered projects to resolve references.${memBlock}${projBlock}` },
        ...historyMsgs,
        { role: 'user', content: text },
      ]);
      replyText = completion.content || '(empty response)';
      deps.ops?.recordUsage({
        source: 'chat',
        projectId: null,
        taskId: null,
        runId: null,
        executorId: null,
        provider: completion.provider,
        model: completion.model,
        inputTokens: completion.inputTokens,
        outputTokens: completion.outputTokens,
        cacheReadTokens: completion.cacheReadTokens,
        cacheWriteTokens: 0,
        estimatedCostUsd: completion.estimatedCostUsd,
      });
    } catch (err) {
      replyText = `模型调用失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  return replyText;
}
