import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { TimelineEvent } from '@pegas/contracts';
import { describe, expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';
import { buildConversationFeed } from '../web/src/components/studio/conversation-feed.js';
import { RailSchedulesTab } from '../web/src/components/studio/RailSchedulesTab.js';

const requireWeb = createRequire(new URL('../web/package.json', import.meta.url));
const { createElement } = requireWeb('react') as typeof import('../web/node_modules/@types/react');
const { renderToStaticMarkup } = requireWeb('react-dom/server') as typeof import('../web/node_modules/@types/react-dom/server');

describe('OPS-02: Schedule CRUD, run-now, RailSchedulesTab actions, and same-ms feed order', () => {
  it('supports PATCH, PUT /mode (clearing failures), POST /run-now, and DELETE over HTTP + SQLite', async () => {
    const home = mkdtempSync(join(tmpdir(), 'pegas-ops02-sched-'));
    const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: 'ops02-fixture-token', PEGAS_HOST: '127.0.0.1', PEGAS_PORT: '0' });
    const tx = new TransactionManager(config.dbPath);
    const projects = new ProjectRepository(tx);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const ops = new OpsRepository(tx);
    const sse = new SseHub();
    const executors = new ExecutorRegistry();
    const onScheduleWake = vi.fn();
    const { server } = createApiServer({ config, tx, projects, tasks, ops, sse, executors, onScheduleWake });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const base = `http://127.0.0.1:${port}`;
    const headers = { authorization: `Bearer ${config.apiToken}`, 'content-type': 'application/json' };

    try {
      // 1. Create custom cron schedule
      const createRes = await fetch(`${base}/v1/schedules`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: '每日检查', prompt: '检查服务健康', cron: '0 9 * * *', timezone: 'Asia/Shanghai' }),
      });
      expect(createRes.status).toBe(201);
      const { schedule } = (await createRes.json()) as { schedule: { id: string; prompt: string; timezone: string } };
      expect(schedule.prompt).toBe('检查服务健康');
      expect(schedule.timezone).toBe('Asia/Shanghai');

      // 2. PATCH updates title, prompt, cron, until; invalid cron returns 400
      const badPatch = await fetch(`${base}/v1/schedules/${schedule.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ cron: 'not-a-cron' }),
      });
      expect(badPatch.status).toBe(400);

      const patchRes = await fetch(`${base}/v1/schedules/${schedule.id}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          title: '每周一检查',
          prompt: '检查服务与备份',
          cron: '30 10 * * 1',
          until: '2027-01-01T00:00:00.000Z',
        }),
      });
      expect(patchRes.status).toBe(200);
      const patched = (await patchRes.json()) as { schedule: { title: string; prompt: string; cronOrRunAt: string; until: string | null } };
      expect(patched.schedule.title).toBe('每周一检查');
      expect(patched.schedule.prompt).toBe('检查服务与备份');
      expect(patched.schedule.cronOrRunAt).toBe('30 10 * * 1');
      expect(patched.schedule.until).toBe('2027-01-01T00:00:00.000Z');

      // 3. Trip circuit breaker, then resume via PUT /mode resets consecutiveFailures
      ops.recordScheduleFailure(schedule.id, 'err 1');
      ops.recordScheduleFailure(schedule.id, 'err 2');
      ops.recordScheduleFailure(schedule.id, 'err 3');
      expect(ops.getScheduleById(schedule.id)?.dispatchMode).toBe('off');
      expect(ops.getScheduleById(schedule.id)?.consecutiveFailures).toBe(3);

      const resumeRes = await fetch(`${base}/v1/schedules/${schedule.id}/mode`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({ dispatchMode: 'auto' }),
      });
      expect(resumeRes.status).toBe(200);
      expect(ops.getScheduleById(schedule.id)?.dispatchMode).toBe('auto');
      expect(ops.getScheduleById(schedule.id)?.consecutiveFailures).toBe(0);

      // 4. Disable (completed) schedule and re-trigger via POST /run-now
      ops.disableSchedule(schedule.id, '2026-12-06T00:00:00.000Z');
      expect(ops.getScheduleById(schedule.id)?.enabled).toBe(false);
      const runNowRes = await fetch(`${base}/v1/schedules/${schedule.id}/run-now`, { method: 'POST', headers, body: '{}' });
      expect(runNowRes.status).toBe(200);
      expect(onScheduleWake).toHaveBeenCalledTimes(1);
      expect(ops.getScheduleById(schedule.id)?.enabled).toBe(true);

      // 5. DELETE removes schedule and subsequent DELETE returns 404
      const delRes = await fetch(`${base}/v1/schedules/${schedule.id}`, { method: 'DELETE', headers });
      expect(delRes.status).toBe(200);
      expect(ops.getScheduleById(schedule.id)).toBeNull();
      const delAgain = await fetch(`${base}/v1/schedules/${schedule.id}`, { method: 'DELETE', headers });
      expect(delAgain.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tx.close();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('renders pause/start, run-now, edit, and delete controls and groups completed schedules', () => {
    const markup = renderToStaticMarkup(createElement(RailSchedulesTab, {
      schedules: [
        { id: 's1', title: '每日简报', prompt: '发送简报', cronOrRunAt: '0 9 * * *', nextRunAt: '2026-12-07T01:00:00.000Z', enabled: true, dispatchMode: 'auto', consecutiveFailures: 0 },
        { id: 's2', title: '一次性提醒', prompt: '提醒我开会', cronOrRunAt: '2026-12-06T09:00:00.000Z', nextRunAt: '2026-12-06T09:00:00.000Z', enabled: false, dispatchMode: 'auto', consecutiveFailures: 0 },
      ],
      onChange: () => undefined,
      onReload: () => undefined,
    }));
    expect(markup).toContain('每日简报');
    expect(markup).toContain('暂停');
    expect(markup).toContain('试跑');
    expect(markup).toContain('aria-label="编辑定时任务"');
    expect(markup).toContain('aria-label="删除定时任务"');
    expect(markup).toContain('已完成 (1)');
  });

  it('places same-millisecond task approval-redirect replies after their origin user message', () => {
    const ts = '2026-12-06T15:09:07.262Z';
    const reply: TimelineEvent = {
      id: 'ev-reply-1',
      taskId: 'task-353b76fd',
      runId: null,
      sourceChannel: 'telegram',
      externalMessageId: null,
      kind: 'assistant_reply',
      content: '这件事项仍在等待审批。你可以放弃原申请并按这条新指令继续。',
      steerConsumedByRunId: null,
      metadata: {
        replyToEventId: 'ev-user-1',
        approvalRedirect: { id: 'rd-1', status: 'closed', instruction: '一秒后给我发个test' },
      },
      createdAt: ts,
    };
    const user: TimelineEvent = {
      id: 'ev-user-1',
      taskId: 'task-353b76fd',
      runId: null,
      sourceChannel: 'telegram',
      externalMessageId: null,
      kind: 'user_message',
      content: '一秒后给我发个test',
      steerConsumedByRunId: null,
      metadata: { routedTo: 'approval_redirect' },
      createdAt: ts,
    };
    const { feed } = buildConversationFeed([reply, user], [], true, []);
    const ids = feed.map((item) => (item.kind === 'event' ? item.ev.id : item.kind));
    expect(ids).toEqual(['ev-user-1', 'ev-reply-1']);
  });
});
