import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Run, Task, TimelineEvent } from '@pegas/contracts';
import { expect, it, vi } from 'vitest';
import { createApiServer } from '../server/src/api/server.js';
import { SseHub } from '../server/src/api/sse-hub.js';
import { loadConfig } from '../server/src/config.js';
import { recordApprovalLock } from '../server/src/domain/approval-lock.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';
import { SettingsService } from '../server/src/domain/settings-service.js';
import { ExecutorRegistry } from '../server/src/executor/registry.js';
import { TransactionManager } from '../server/src/storage/db.js';
import { OpsRepository } from '../server/src/storage/repositories/ops-repo.js';
import { ProjectRepository } from '../server/src/storage/repositories/project-repo.js';
import { TaskRepository } from '../server/src/storage/repositories/task-repo.js';

const executablePath = process.env.PEGAS_TEST_CHROMIUM;
const webRoot = new URL('../web/', import.meta.url);
const first = Date.parse('2026-12-01T10:00:00.000Z');
const at = (seconds: number) => new Date(first + seconds * 1000).toISOString();
const task: Task = {
  id: 'task-long-history', projectId: null, title: '维护配送规则', intent: '更新配送规则', clarifiedGoal: null,
  workspaceMode: { kind: 'none' }, workerProfile: 'general', executionMode: 'standard',
  executorId: 'pi', status: 'waiting_approval', mergedAt: null, reopenedCount: 23, upstreamTaskIds: [],
  activeRunId: 'run-24', createdAt: at(0), updatedAt: at(300),
};

function run(number: number): Run {
  return {
    id: `run-${number}`, taskId: task.id, executorId: 'pi', executionMode: 'standard',
    status: number === 24 ? 'waiting_approval' : 'succeeded', triggerInstruction: `轮次指令 ${number}。`,
    pgid: null, leaseExpiresAt: null, branchName: null, worktreePath: null, worktreeCleanedAt: null,
    executorSessionRef: null, contextSnapshotPath: null, summary: null, errorMessage: null,
    startedAt: at(number), finishedAt: number === 24 ? null : at(number), createdAt: at(number),
  };
}

const oldReport: TimelineEvent = {
  id: 'delivery:run-2', taskId: task.id, runId: 'run-2', kind: 'delivery_card', content: '原第二轮配送报告',
  sourceChannel: 'web', externalMessageId: null, steerConsumedByRunId: null, metadata: {}, createdAt: at(2),
};

it.skipIf(!executablePath)('reopens a long task, discloses history by keyboard and keeps its exact delivery and decision', async () => {
  const chromiumRequire = createRequire(new URL('../server/package.json', import.meta.url));
  const { chromium } = chromiumRequire('playwright') as typeof import('../server/node_modules/playwright');
  const vitePackage = createRequire(new URL('package.json', webRoot)).resolve('vite/package.json');
  const { createServer } = await import(new URL('dist/node/index.js', pathToFileURL(vitePackage)).href) as typeof import('../web/node_modules/vite');
  const home = mkdtempSync(join(tmpdir(), 'pegas-task-history-'));
  const token = randomUUID();
  const config = loadConfig({ PEGAS_HOME: home, PEGAS_API_TOKEN: token, PEGAS_V3_PI_RPC: '1' });
  const tx = new TransactionManager(config.dbPath);
  const tasks = new TaskRepository(tx, new PrivacyMasker());
  const ops = new OpsRepository(tx);
  const sse = new SseHub();
  const { server } = createApiServer({ config, tx, tasks, ops, projects: new ProjectRepository(tx), sse,
    executors: new ExecutorRegistry(), settings: new SettingsService(ops, {}, 'pi') });
  try {
    mkdirSync(config.artifactsDir, { recursive: true });
    const diff = join(config.artifactsDir, 'proof.diff');
    writeFileSync(diff, 'diff --git a/second-round.txt b/second-round.txt\n--- a/second-round.txt\n+++ b/second-round.txt\n@@ -1 +1 @@\n-旧配送\n+第二轮补丁\n');
    const activeDiff = join(config.artifactsDir, 'current.diff');
    const writeActiveDiff = (line: string) => writeFileSync(activeDiff,
      `diff --git a/current.txt b/current.txt\n--- a/current.txt\n+++ b/current.txt\n@@ -1 +1 @@\n-旧配送规则\n+${line}\n`);
    writeActiveDiff('本轮补丁');
    const currentArtifact = { id: 'run-24-proof', taskId: task.id, runId: 'run-24', kind: 'diff', title: '本轮改动',
      filePath: activeDiff, mimeType: 'text/x-diff', createdAt: at(24) } as const;
    const approval = { id: 'review-24', taskId: task.id, runId: 'run-24', actionKind: 'human_intervention',
      summary: '请确认第 24 轮配送变更', payloadPreview: '', status: 'pending', createdAt: at(300) } as const;
    tx.run(() => {
      tasks.insertTask(task);
      for (let index = 1; index <= 24; index += 1) tasks.insertRun(run(index));
      tasks.insertTimelineEvent(oldReport);
      tasks.insertArtifact({ id: 'run-2-proof', taskId: task.id, runId: 'run-2', kind: 'diff', title: '第二轮改动',
        filePath: diff, mimeType: 'text/x-diff', createdAt: oldReport.createdAt });
      tasks.insertArtifact(currentArtifact);
      ops.createApproval(approval);
      recordApprovalLock(ops, approval.id, approval);
      for (let index = 0; index < 110; index += 1) {
        tasks.insertTimelineEvent({ ...oldReport, id: `instruction-${index}`, runId: 'run-24',
          kind: 'user_message', content: `历史补充指令 ${index}。`, createdAt: at(60 + index),
          metadata: { followUpMode: 'append' } });
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const target = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const web = await createServer({
      root: fileURLToPath(webRoot),
      server: { host: '127.0.0.1', port: 0, hmr: false, proxy: { '/v1': { target, changeOrigin: true } } },
    });
    try {
      await web.listen();
      const chrome = await chromium.launch({ executablePath, headless: true, chromiumSandbox: true });
      try {
        const page = await chrome.newPage({ viewport: { width: 900, height: 640 } });
        const errors: string[] = [];
        const requests: string[] = [];
        page.on('pageerror', (error) => errors.push(error.message));
        page.on('request', (request) => {
          const url = new URL(request.url());
          if (url.pathname.startsWith(`/v1/tasks/${task.id}`)) requests.push(url.pathname + url.search);
        });
        const oldDiffRoute = '**/diffs/run-2-proof';
        await page.route(oldDiffRoute, (route) => route.fulfill({ status: 503 }));
        await page.addInitScript((value) => localStorage.setItem('pegas_api_token', value), token);
        page.setDefaultTimeout(6000);
        const focus = `${web.resolvedUrls!.local[0]}?task=${task.id}`;
        await page.goto(`${focus}&delivery=${encodeURIComponent(oldReport.id)}`, { waitUntil: 'domcontentloaded' });
        const active = page.getByRole('button', { name: '继续执行', exact: true });
        await active.waitFor();
        await page.getByRole('button', { name: '查看当前卡点' }).press('Enter');
        const approvalBounds = await active.boundingBox();
        expect(approvalBounds && approvalBounds.y + approvalBounds.height).toBeLessThan(640);
        const report = page.getByRole('region', { name: '第 2 轮交付' });
        await report.getByText(oldReport.content).waitFor();
        expect(requests).toContain(`/v1/tasks/${task.id}?view=focus`);
        expect(requests).not.toContain(`/v1/tasks/${task.id}`);
        expect(requests.some((path) => path.includes('/diffs/') || path.endsWith('/changes'))).toBe(false);

        await report.getByRole('button', { name: /查看改动与产物/ }).press('Enter');
        await report.getByText('暂时无法加载 Diff。', { exact: true }).waitFor();
        await page.unroute(oldDiffRoute);
        await report.getByRole('button', { name: '重试 Diff', exact: true }).click();
        await report.getByRole('button', { name: /^second-round\.txt/ }).click();
        await report.getByText('+第二轮补丁', { exact: true }).waitFor();
        const oldDiffReads = requests.filter((path) => path.includes('/diffs/'));
        expect(oldDiffReads.length).toBeGreaterThanOrEqual(2);
        expect(new Set(oldDiffReads)).toEqual(new Set([`/v1/tasks/${task.id}/diffs/run-2-proof`]));

        const currentResult = page.getByRole('region', { name: '事项结果' });
        await currentResult.getByRole('button', { name: /^查看本轮 Diff/ }).click();
        await currentResult.getByText('+本轮补丁', { exact: true }).waitFor();
        expect(await currentResult.getByText('+第二轮补丁', { exact: true }).count()).toBe(0);
        const currentDiffReads = () => requests.filter((path) => path.endsWith('/diffs/run-24-proof')).length;
        const initialCurrentDiffReads = currentDiffReads();
        expect(initialCurrentDiffReads).toBeGreaterThan(0);

        await currentResult.getByRole('button', { name: '宽幅预览' }).click();
        const wide = page.getByRole('dialog', { name: 'Diff 预览 · current.txt' });
        await wide.waitFor();
        expect(await wide.locator('pre').innerText()).toContain('+本轮补丁');
        await page.keyboard.press('Escape');
        await wide.waitFor({ state: 'hidden' });
        await page.getByRole('button', { name: '累计改动', exact: true }).click();
        const changes = page.getByRole('region', { name: '累计改动' });
        await changes.getByText('second-round.txt', { exact: true }).waitFor();
        await changes.getByText('current.txt', { exact: true }).waitFor();
        expect(requests.filter((path) => path.endsWith('/changes')).length).toBeGreaterThan(0);
        await changes.getByRole('button', { name: '收起', exact: true }).click();

        const instruction = (number: number) => page.getByText(`轮次指令 ${number}。`, { exact: true });
        await instruction(17).waitFor();
        expect(await instruction(16).count()).toBe(0);
        const history = page.getByRole('button', { name: /查看更早轮次/ });
        await history.focus();
        await history.press('Enter');
        await instruction(9).waitFor();
        expect(await instruction(8).count()).toBe(0);

        await vi.waitFor(() => expect(sse.clientCount).toBeGreaterThan(0));
        const currentFile = currentResult.getByRole('button', { name: /^current\.txt/ });
        await currentFile.focus();
        tasks.insertRun(run(25));
        writeActiveDiff('当前快照已更新');
        tasks.insertArtifact({ ...currentArtifact, createdAt: at(301) });
        sse.broadcast({ type: 'timeline_updated', eventId: 'history-refreshed', taskId: task.id });
        await instruction(25).waitFor();
        await currentResult.getByText('+当前快照已更新', { exact: true }).waitFor();
        expect(await currentFile.evaluate((file) => file === document.activeElement)).toBe(true);
        expect(currentDiffReads()).toBeGreaterThan(initialCurrentDiffReads);
        expect(requests.filter((path) => path.endsWith('/diffs/run-2-proof'))).toHaveLength(oldDiffReads.length);
        expect(await instruction(9).count()).toBe(1);
        await history.press('Enter');
        const expanded = page.getByRole('button', { name: '已显示全部轮次' });
        await expanded.waitFor();
        expect(await expanded.evaluate((button) => button === document.activeElement)).toBe(true);
        expect(await instruction(1).count()).toBe(1);

        const early = page.getByText('历史补充指令 0。', { exact: true });
        expect(await early.count()).toBe(0);
        await page.getByRole('button', { name: '加载更早轮次指令' }).click();
        await early.waitFor({ state: 'attached' });

        tx.run(() => {
          ops.resolveApproval(approval.id, 'approved', null);
          tasks.updateTaskStatus(task.id, 'completed');
          tasks.insertTimelineEvent({ ...oldReport, id: 'budget-accepted:run-24', runId: 'run-24',
            content: '预算部分交付证据', createdAt: at(30), metadata: { partial: true } });
        });
        await page.goto(focus, { waitUntil: 'domcontentloaded' });
        await page.getByRole('button', { name: '查看本轮交付', exact: true }).click();
        await page.getByText('预算部分交付证据', { exact: true }).waitFor();
        expect(await page.getByRole('button', { name: '验收', exact: true }).count()).toBe(0);
        expect(errors).toEqual([]);
      } finally {
        await chrome.close();
      }
    } finally {
      await web.close();
    }
  } finally {
    sse.closeAll();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    tx.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
