import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { loadConfig } from '../server/src/config.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const WEBP_BYTES = Buffer.from('52494646120000005745425056503820', 'hex');
const GIF_BYTES = Buffer.from('GIF89a\x01\x00\x01\x00\x00', 'binary');
const SAFE_SVG_BYTES = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="40"><foreignObject width="120" height="40"><div xmlns="http://www.w3.org/1999/xhtml">清屏前</div></foreignObject><text x="10" y="20">清屏前</text></svg>',
  'utf-8',
);

describe('Delivery file reads', () => {
  it.each([false, true])('scopes delivery file reads with V3 enabled=%s', async (v3) => {
    const root = mkdtempSync(join(tmpdir(), 'pegas-inbox-file-'));
    const config = loadConfig({
      PEGAS_HOME: join(root, 'data'), PEGAS_API_TOKEN: 'inbox-file-test',
      ...(v3 ? { PEGAS_V3_PI_RPC: '1', PEGAS_V3_PI_BIN: '/usr/bin/true' } : {}),
    });
    const tx = new TransactionManager(config.dbPath);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const { server } = createApiServer({
      config, tx, tasks, projects: new ProjectRepository(tx), executors: new ExecutorRegistry(), sse: new SseHub(),
    });
    const taskId = 'historical-task';
    const runId = 'historical-run';
    const eventId = `delivery:${runId}`;
    const report = '装修博主_头部拆解.md';
    const linkedReport = '完整%20报告.md';
    const body = '# 报告\n\n| 原型 | 收入 |\n| --- | --- |\n| 内容 | 交付 |\n';
    const now = new Date().toISOString();
    try {
      writeFileSync(join(config.homeDir, report), body);
      writeFileSync(join(config.homeDir, linkedReport), 'linked historical report');
      writeFileSync(join(config.homeDir, '未引用.md'), 'unreferenced');
      writeFileSync(join(config.homeDir, '.hidden.md'), 'hidden');
      writeFileSync(join(root, 'outside.md'), 'outside the workspace');
      symlinkSync(join(root, 'outside.md'), join(config.homeDir, 'alias.md'));
      mkdirSync(config.memoryDir, { recursive: true });
      writeFileSync(join(config.memoryDir, 'private.md'), 'private');
      mkdirSync(join(config.homeDir, 'directory.md'));
      writeFileSync(join(config.homeDir, 'big.md'), Buffer.alloc(1024 * 1024 + 1, 'a'));
      tasks.insertTask({
        id: taskId, projectId: null, title: '历史交付', intent: '写报告', clarifiedGoal: null, status: 'completed',
        executorId: 'dsh', workerProfile: 'general', executionMode: 'standard', workspaceMode: { kind: 'none' },
        upstreamTaskIds: [], activeRunId: runId, reopenedCount: 0, mergedAt: null, createdAt: now, updatedAt: now,
      });
      tasks.insertRun({
        id: runId, taskId, status: 'succeeded', executorId: 'dsh', executionMode: 'standard', worktreePath: config.homeDir,
        parentRunId: null, triggerKind: 'initial', triggerInstruction: null, pgid: null, leaseExpiresAt: null,
        branchName: null, worktreeCleanedAt: null, executorSessionRef: null, contextSnapshotPath: null,
        summary: null, errorMessage: null, startedAt: now, finishedAt: now, createdAt: now,
      });
      const refs = [report, 'alias.md', '../outside.md', '.hidden.md', 'memory/private.md', 'directory.md', 'big.md', 'missing.md'];
      tasks.insertTimelineEvent({
        id: eventId, taskId, runId, kind: 'delivery_card', sourceChannel: 'web',
        content: [
          refs.map((path) => '`' + path + '`').join('、'),
          '',
          '[完整报告][report]',
          '',
          '[report]: ./完整%2520报告.md',
          '[unreferenced]: ./未引用.md',
        ].join('\n'), externalMessageId: null,
        steerConsumedByRunId: null, metadata: {}, createdAt: now,
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const get = (path: string, authorized = true, event = eventId) => fetch(
        `http://127.0.0.1:${port}/v1/deliveries/${encodeURIComponent(event)}/file?${new URLSearchParams({ path })}`,
        { headers: authorized ? { authorization: `Bearer ${config.apiToken}` } : {} },
      );

      expect((await get(report, false)).status).toBe(401);
      const response = await get(report);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe('text/plain; charset=utf-8');
      expect(await response.text()).toBe(body);
      const linked = await get(`./${linkedReport}`);
      expect(linked.status).toBe(200);
      expect(await linked.text()).toBe('linked historical report');
      for (const path of ['未引用.md', ...refs.slice(1), '/etc/passwd', 'https://example.com/file.md']) {
        expect((await get(path)).status, path).toBe(404);
      }
      expect((await get(report, true, 'unrelated-event')).status).toBe(404);

      const worktree = join(config.worktreesDir, 'task-worktree');
      mkdirSync(worktree);
      writeFileSync(join(worktree, report), 'worktree report');
      tx.db.prepare('UPDATE runs SET worktree_path = ? WHERE id = ?').run(worktree, runId);
      const scoped = await get(report);
      expect(scoped.status).toBe(200);
      expect(await scoped.text()).toBe('worktree report');
      const priorRun = tasks.getRun(runId)!;
      const nextRunId = 'newer-run';
      tasks.insertRun({ ...priorRun, id: nextRunId, status: 'running', parentRunId: runId, triggerKind: 'rework_child' });
      tasks.updateTaskStatus(taskId, 'running', nextRunId);
      writeFileSync(join(worktree, report), 'newer in-place report');
      const afterNewRun = await get(report);
      expect(afterNewRun.status).toBe(v3 ? 404 : 200);
      if (!v3) expect(await afterNewRun.text()).toBe('newer in-place report');
      tasks.updateTaskStatus(taskId, 'completed', runId);
      tx.db.prepare('UPDATE runs SET worktree_path = ? WHERE id = ?').run(config.memoryDir, runId);
      writeFileSync(join(config.memoryDir, report), 'private working directory');
      expect((await get(report)).status).toBe(404);
      expect(tasks.getTask(taskId)?.activeRunId).toBe(runId);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tx.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])('serves validated delivery bitmaps and XSS-hardened SVGs with V3 enabled=%s', async (v3) => {
    const root = mkdtempSync(join(tmpdir(), 'pegas-inbox-image-'));
    const config = loadConfig({
      PEGAS_HOME: join(root, 'data'), PEGAS_API_TOKEN: 'inbox-image-test',
      ...(v3 ? { PEGAS_V3_PI_RPC: '1', PEGAS_V3_PI_BIN: '/usr/bin/true' } : {}),
    });
    const tx = new TransactionManager(config.dbPath);
    const tasks = new TaskRepository(tx, new PrivacyMasker());
    const { server } = createApiServer({
      config, tx, tasks, projects: new ProjectRepository(tx), executors: new ExecutorRegistry(), sse: new SseHub(),
    });
    const taskId = 'image-task';
    const runId = 'image-run';
    const eventId = `delivery:${runId}`;
    const worktree = join(config.worktreesDir, 'image-worktree');
    const now = new Date().toISOString();

    const maliciousSvgs: Record<string, string> = {
      'bad-script.svg': '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
      'bad-onload.svg': '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="10" height="10"/></svg>',
      'bad-js-href.svg': '<svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)"><rect width="10" height="10"/></a></svg>',
      'bad-doctype.svg': '<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"></svg>',
      'bad-entity.svg': '<!ENTITY xxe "test"><svg xmlns="http://www.w3.org/2000/svg"></svg>',
      'bad-iframe.svg': '<svg xmlns="http://www.w3.org/2000/svg"><iframe src="https://evil.test"></iframe></svg>',
      'bad-animate.svg': '<svg xmlns="http://www.w3.org/2000/svg"><set attributeName="href" to="javascript:alert(1)"/></svg>',
      'bad-ext-href.svg': '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.test/track.png"/></svg>',
      'bad-ext-css.svg': '<svg xmlns="http://www.w3.org/2000/svg"><style>rect{fill:url(https://evil.test/x)}</style><rect/></svg>',
      'bad-nul.svg': '<svg xmlns="http://www.w3.org/2000/svg">\u0000</svg>',
    };

    try {
      mkdirSync(join(worktree, 'shots'), { recursive: true });
      writeFileSync(join(worktree, 'shots/after.png'), PNG_BYTES);
      writeFileSync(join(worktree, 'shots/photo.jpg'), JPEG_BYTES);
      writeFileSync(join(worktree, 'shots/anim.webp'), WEBP_BYTES);
      writeFileSync(join(worktree, 'shots/flow.gif'), GIF_BYTES);
      writeFileSync(join(worktree, 'shots/arch.svg'), SAFE_SVG_BYTES);
      writeFileSync(join(worktree, 'shots/inline.png'), PNG_BYTES);
      writeFileSync(join(worktree, 'shots/unreferenced.png'), PNG_BYTES);
      writeFileSync(join(worktree, '.secret.png'), PNG_BYTES);
      writeFileSync(join(root, 'outside.png'), PNG_BYTES);
      symlinkSync(join(root, 'outside.png'), join(worktree, 'alias.png'));
      writeFileSync(join(worktree, 'forged.png'), '<html>not a png</html>');
      writeFileSync(join(worktree, 'forged.jpg'), 'not a jpeg');
      writeFileSync(join(worktree, 'forged.webp'), 'RIFF0000AVI ');
      writeFileSync(join(worktree, 'forged.gif'), 'GIF00a');
      for (const [name, content] of Object.entries(maliciousSvgs)) {
        writeFileSync(join(worktree, name), content);
      }
      writeFileSync(
        join(worktree, 'huge.svg'),
        `<svg xmlns="http://www.w3.org/2000/svg">${'a'.repeat(2 * 1024 * 1024)}</svg>`,
      );

      writeFileSync(join(config.homeDir, 'top.png'), PNG_BYTES);
      writeFileSync(join(config.homeDir, 'top.svg'), SAFE_SVG_BYTES);
      writeFileSync(join(config.homeDir, 'settings.json'), '{"secret":true}');

      const badRefs = [
        '.secret.png', 'alias.png', '../outside.png', 'forged.png', 'forged.jpg', 'forged.webp', 'forged.gif',
        ...Object.keys(maliciousSvgs), 'huge.svg', 'top.png', 'top.svg', 'settings.json',
      ];
      const fileUrlSvg = `file://${join(worktree, 'shots/arch.svg')}`;
      tasks.insertTask({
        id: taskId, projectId: null, title: '图片交付', intent: '截图交付', clarifiedGoal: null, status: 'completed',
        executorId: 'pi', workerProfile: 'general', executionMode: 'standard', workspaceMode: { kind: 'none' },
        upstreamTaskIds: [], activeRunId: runId, reopenedCount: 0, mergedAt: null, createdAt: now, updatedAt: now,
      });
      tasks.insertRun({
        id: runId, taskId, status: 'succeeded', executorId: 'pi', executionMode: 'standard', worktreePath: worktree,
        parentRunId: null, triggerKind: 'initial', triggerInstruction: null, pgid: null, leaseExpiresAt: null,
        branchName: null, worktreeCleanedAt: null, executorSessionRef: null, contextSnapshotPath: null,
        summary: null, errorMessage: null, startedAt: now, finishedAt: now, createdAt: now,
      });
      tasks.insertTimelineEvent({
        id: eventId, taskId, runId, kind: 'delivery_card', sourceChannel: 'web',
        content: [
          '![效果](./shots/after.png)',
          '![照片][jpg-ref]',
          '[动图](./shots/anim.webp) [动效](./shots/flow.gif)',
          `[架构图](${fileUrlSvg})`,
          '`shots/inline.png`',
          badRefs.map((p) => '`' + p + '`').join(' '),
          '',
          '[jpg-ref]: ./shots/photo.jpg',
        ].join('\n'),
        externalMessageId: null, steerConsumedByRunId: null, metadata: {}, createdAt: now,
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const get = (path: string, targetEvent = eventId) => fetch(
        `http://127.0.0.1:${port}/v1/deliveries/${encodeURIComponent(targetEvent)}/file?${new URLSearchParams({ path })}`,
        { headers: { authorization: `Bearer ${config.apiToken}` } },
      );

      for (const [path, expectedMime, expectedBytes] of [
        ['./shots/after.png', 'image/png', PNG_BYTES],
        ['./shots/photo.jpg', 'image/jpeg', JPEG_BYTES],
        ['./shots/anim.webp', 'image/webp', WEBP_BYTES],
        ['./shots/flow.gif', 'image/gif', GIF_BYTES],
        ['shots/inline.png', 'image/png', PNG_BYTES],
      ] as const) {
        const res = await get(path);
        expect(res.status, path).toBe(200);
        expect(res.headers.get('content-type')).toBe(expectedMime);
        expect(res.headers.get('x-content-type-options')).toBe('nosniff');
        expect(Buffer.from(await res.arrayBuffer())).toEqual(expectedBytes);
      }

      const svgRes = await get(fileUrlSvg);
      expect(svgRes.status).toBe(200);
      expect(svgRes.headers.get('content-type')).toBe('image/svg+xml');
      expect(svgRes.headers.get('content-security-policy')).toBe("sandbox; default-src 'none'");
      expect(svgRes.headers.get('content-disposition')).toBe('attachment');
      expect(svgRes.headers.get('x-content-type-options')).toBe('nosniff');
      expect(Buffer.from(await svgRes.arrayBuffer())).toEqual(SAFE_SVG_BYTES);

      for (const badPath of ['shots/unreferenced.png', ...badRefs.slice(0, -3)]) {
        expect((await get(badPath)).status, badPath).toBe(404);
      }

      // Legacy PEGAS_HOME top-level run allows referenced png/svg, still blocks .json.
      tx.db.prepare('UPDATE runs SET worktree_path = ? WHERE id = ?').run(config.homeDir, runId);
      expect((await get('top.png')).status).toBe(200);
      expect((await get('top.svg')).status).toBe(200);
      expect((await get('settings.json')).status).toBe(404);

      if (v3) {
        tx.db.prepare('UPDATE runs SET worktree_path = ? WHERE id = ?').run(worktree, runId);
        const newerRunId = 'image-run-2';
        tasks.insertRun({ ...tasks.getRun(runId)!, id: newerRunId, status: 'running', parentRunId: runId, triggerKind: 'rework_child' });
        tasks.updateTaskStatus(taskId, 'running', newerRunId);
        expect((await get('./shots/after.png')).status).toBe(404);
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tx.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
