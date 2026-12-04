import { randomUUID } from 'node:crypto';
import type { Project, TimelineEvent } from '@pegas/contracts';
import { HttpError } from '../domain/errors.js';
import type { RouterTrace } from '../domain/router-service.js';
import { SessionPrivacyRedactor } from '../llm/privacy-redact.js';
import type { UsageInsert } from '../storage/repositories/ops-repo.js';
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
  const eventId = `ev-${randomUUID()}`;
  const saved = deps.tasks.insertTimelineEvent({
    id: eventId, taskId, runId: null, sourceChannel, externalMessageId: null,
    kind: 'assistant_reply', content: reply, steerConsumedByRunId: null,
    metadata: { ...(routerTrace ? { routerTrace } : {}), sourceUserText, ...(extraMeta ?? {}) },
    createdAt: new Date().toISOString(),
  });
  if (!saved) throw new HttpError(500, 'chat_reply_not_saved', '未能保存这条回复。请刷新后查看当前对话。');
  if (broadcast) deps.sse?.broadcast({ type: 'timeline_updated', eventId, taskId });
  return eventId;
}

export interface ChatReply { reply: string; usage?: UsageInsert; interrupted?: boolean; usageUnknown?: boolean }
const chatFailure = '模型暂时未能回复。请重试，或在「模型与设置」检查连接。';

export async function generateChatReply(
  deps: ServerDeps, priorEvents: TimelineEvent[], text: string, activeProjects?: Project[],
  onDelta?: (text: string) => void,
): Promise<ChatReply> {
  const activeChat = deps.settings?.getActiveProvider('chat');
  if (!deps.settings || !activeChat || !(activeChat.profile.apiKey || activeChat.profile.baseUrl.includes('127.0.0.1')
    || activeChat.profile.baseUrl.includes('localhost'))) {
    return { reply: '请先前往「模型与设置」页面配置大模型 Base URL、API Key 与模型名称，保存后即可直接对话。' };
  }

  try {
    const persona = 'You are Pegas, a concise personal AI assistant. Reply in the user language';
    const pinned = activeProjects ? deps.memories?.listPinned('user', null) ?? [] : [];
    const memBlock = pinned.length > 0 ? `\nUser preferences:\n${pinned.map((m) => `- ${m.content}`).join('\n')}` : '';
    const projBlock = activeProjects?.length
      ? `\nRegistered projects:\n${activeProjects.map((p) => `- ${p.name} (${p.workspacePaths.find((w) => w.isPrimary)?.path ?? 'no path'})`).join('\n')}`
      : '';
    const system = activeProjects
      ? `${persona} and use the conversation history and registered projects to resolve references.${memBlock}${projBlock}`
      : `${persona}.`;
    const redactor = new SessionPrivacyRedactor();
    const historyMsgs = priorEvents
      .filter((e) => !e.taskId && !e.metadata?.supersededByEventId && (e.kind === 'user_message' || e.kind === 'assistant_reply'))
      .slice(-8)
      .map((e) => ({
        role: (e.kind === 'user_message' ? 'user' : 'assistant') as 'user' | 'assistant',
        content: redactor.redact(e.content).slice(0, 600),
      }));
    const messages = [
      { role: 'system', content: system }, ...historyMsgs, { role: 'user', content: text },
    ] satisfies import('../domain/llm-client.js').ChatCompletionMessage[];
    if (onDelta) {
      const result = await deps.settings.streamChat(messages, onDelta);
      const label = '这次模型回复已中断。你可以发送一条新消息重试。';
      return {
        reply: result.completed ? result.content || '(empty response)' : [result.content, label].filter(Boolean).join('\n\n'),
        interrupted: !result.completed,
        usageUnknown: !result.usage,
        ...(result.usage ? { usage: {
          source: 'chat', projectId: null, taskId: null, runId: null, executorId: null,
          provider: result.provider, model: result.model, ...result.usage, estimatedCostUsd: result.estimatedCostUsd,
        } } : {}),
      };
    }
    const completion = await deps.settings.completeChatWithFallback(messages);
    return {
      reply: completion.content || '(empty response)',
      usage: {
        source: 'chat', projectId: null, taskId: null, runId: null, executorId: null,
        provider: completion.provider, model: completion.model,
        inputTokens: completion.inputTokens, outputTokens: completion.outputTokens,
        cacheReadTokens: completion.cacheReadTokens, cacheWriteTokens: 0, estimatedCostUsd: completion.estimatedCostUsd,
      },
    };
  } catch {
    return { reply: chatFailure, ...(onDelta ? { interrupted: true, usageUnknown: true } : {}) };
  }
}

export async function composeChatReply(
  deps: ServerDeps, priorEvents: TimelineEvent[], text: string, activeProjects?: Project[],
): Promise<string> {
  const { reply, usage } = await generateChatReply(deps, priorEvents, text, activeProjects);
  try {
    if (usage) deps.ops?.recordUsage(usage);
    return reply;
  } catch {
    return chatFailure;
  }
}
