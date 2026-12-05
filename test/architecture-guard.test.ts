import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runRatchetsCheck } from '../scripts/checks/ratchets.mjs';
import { checkBudget } from '../server/src/domain/budget-guard.js';
import { PrivacyMasker } from '../server/src/domain/privacy-masker.js';

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

describe('Architecture Redlines, PrivacyMasker & BudgetGuard', () => {
  it('keeps V2 tool classification and in-memory taint out of the V3 runtime', () => {
    const retired = ['auto-guard.ts', 'taint-tracker.ts'];
    expect(walk('server/src').filter((file) => retired.includes(basename(file)))).toEqual([]);
  });

  it('keeps retired V3 frontend files out of production', () => {
    const retired = ['GlobalTaskMap.tsx', 'SingleTaskCausalMap.tsx', 'causal-map-types.ts', 'ProfileVersionPanel.tsx'];
    const paths = walk('web/src');
    expect(paths.filter((file) => retired.includes(basename(file)))).toEqual([]);
  });

  it('keeps the retired activity dock out of the V3 conversation', () => {
    expect(walk('web/src').map((file) => basename(file))).not.toContain('ActiveTaskDock.tsx');
  });

  it('keeps retired observe auditing out of the scheduler and API', () => {
    const files = [...walk('packages/contracts/src'), ...walk('server/src')].filter((file) => file.endsWith('.ts'));
    const retired = /observe_audit_logs|ObserveAuditLog|\/v1\/ops\/observe-logs/;
    const lineageInspector = join('server', 'src', 'storage', 'db.ts');
    const violations = files.filter((file) => {
      const content = readFileSync(file, 'utf-8');
      const runtime = file === lineageInspector ? content.replace("tables.has('observe_audit_logs')", '') : content;
      return retired.test(runtime);
    });
    expect(violations).toEqual([]);
  });

  it('keeps the retired Desk implementation out of production source', () => {
    const retired = ['desk.ts', 'desk-repo.ts', 'desk-runner.ts', 'desk-watcher.ts', 'routes-desk.ts', 'DeskPage.tsx'];
    const sources = ['packages/contracts/src', 'server/src', 'web/src'].flatMap(walk);
    expect(sources.filter((file) => retired.includes(basename(file)))).toEqual([]);
  });

  it('keeps retired V3 routes and manual Run scoring out of the runtime', () => {
    const retired = ['RunFeedbackBar.tsx', 'RunLineageList.tsx', 'routes-feedback.ts', 'feedback-repo.ts', 'feedback.ts', 'routes-message-edit.ts'];
    const paths = [...walk('web/src'), ...walk('server/src'), ...walk('packages/contracts/src')];
    expect(paths.filter((file) => retired.includes(basename(file)))).toEqual([]);
  });

  it('keeps retired Team Worker and Team Bus out of the runtime and command suggestions', () => {
    const retired = ['team-worker.ts', 'team-bus-mcp.ts'];
    expect(walk('server/src').filter((file) => retired.includes(basename(file)))).toEqual([]);
    expect(readFileSync('web/src/components/ComposerBar.tsx', 'utf-8')).not.toContain("token: '/team'");
  });

  it('keeps the retired HTTP MCP Hub out of production', () => {
    const retired = ['mcp-http.ts', 'mcp-hub.ts'];
    expect(walk('server/src').filter((file) => retired.includes(basename(file)))).toEqual([]);
    for (const file of ['adapter.ts', 'run-manager.ts']) {
      expect(readFileSync(join('server', 'src', 'executor', file), 'utf-8')).not.toContain('mcpHubUrl');
    }
  });

  it('keeps the retired builtin executor and tool loop out of production', () => {
    const retired = ['builtin-agent-adapter.ts', 'builtin-guard-helper.ts', 'builtin-tools.ts'];
    expect(walk('server/src').filter((file) => retired.includes(basename(file)))).toEqual([]);
  });

  it('keeps the retired CLI executable paths out of production', () => {
    const retired = ['dsh-adapter.ts', 'dsh-delivery.ts', 'claude-code-adapter.ts', 'codex-adapter.ts', 'pi-adapter.ts', 'cli-subprocess-adapter.ts'];
    expect(walk('server/src').filter((file) => retired.includes(basename(file)))).toEqual([]);
  });

  it('enforces <= 500 lines per source file across packages/ and server/src/', () => {
    const files = [...walk('packages/contracts/src'), ...walk('server/src')].filter((f) => /\.(ts|sql)$/.test(f));
    for (const file of files) {
      const lineCount = readFileSync(file, 'utf-8').split('\n').length;
      expect(lineCount, `${file} exceeds 500-line redline`).toBeLessThanOrEqual(500);
    }
  });

  it('enforces zero concrete executor leakage in contracts, domain, and adapter interface', () => {
    const guarded = [
      ...walk('packages/contracts/src'),
      ...walk('server/src/domain'),
      'server/src/executor/adapter.ts',
    ];
    for (const file of guarded) {
      const content = readFileSync(file, 'utf-8').toLowerCase();
      expect(content.includes('dsh'), `dsh leaked into ${file}`).toBe(false);
      expect(content.includes('claude_code'), `claude_code leaked into ${file}`).toBe(false);
    }
  });

  it('forbids raw BEGIN IMMEDIATE outside TransactionManager', () => {
    const files = walk('server/src').filter((f) => f.endsWith('.ts') && !f.endsWith('storage/db.ts'));
    for (const file of files) {
      expect(readFileSync(file, 'utf-8').includes('BEGIN IMMEDIATE'), `Raw transaction in ${file}`).toBe(false);
    }
  });

  it('claims the Local Bridge instance socket before recovering interrupted Runs', () => {
    const source = readFileSync('server/src/index.ts', 'utf-8');
    const bridgeClaim = source.indexOf('await bridge.start()');
    const zombieScan = source.indexOf('tasks.listZombieRuns()');
    expect(bridgeClaim).toBeGreaterThanOrEqual(0);
    expect(zombieScan).toBeGreaterThan(bridgeClaim);
  });

  it('initializes Telegram before starting background dispatchers and never overwrites origin externalMessageId', () => {
    const source = readFileSync('server/src/index.ts', 'utf-8');
    const reloadIdx = source.indexOf('reloadTelegramBot(true);');
    const readyIdx = source.indexOf('await pendingTelegram;', reloadIdx);
    const runtimeIdx = source.indexOf('alwaysOnRuntime.start();');
    const schedulerIdx = source.indexOf('scheduler.start();');
    expect(reloadIdx).toBeGreaterThanOrEqual(0);
    expect(readyIdx).toBeGreaterThan(reloadIdx);
    expect(runtimeIdx).toBeGreaterThan(readyIdx);
    expect(schedulerIdx).toBeGreaterThan(readyIdx);
    expect(source.includes('updateTimelineExternalMessage(result.originEventId')).toBe(false);
  });

  it('masks all sensitive credential classes and triggers budget circuit breakers', () => {
    const masker = new PrivacyMasker();
    expect(masker.mask('AWS AKIAIOSFODNN7EXAMPLE')).toContain('[REDACTED_AWS_KEY]');
    expect(masker.mask('postgres://admin:supersecret@db.local/app')).toContain('[REDACTED_CREDENTIALS]');
    expect(masker.mask('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijk')).toContain('[REDACTED_JWT]');

    expect(checkBudget({ maxRunUsd: 1.5, maxRunToolSteps: 30, maxDailyUsd: 5 }, { runUsd: 1.5, runToolSteps: 5, dailyUsd: 1 }).ok).toBe(false);
    expect(checkBudget({ maxRunUsd: 1.5, maxRunToolSteps: 30, maxDailyUsd: 5 }, { runUsd: 0.5, runToolSteps: 30, dailyUsd: 1 }).ok).toBe(false);
    expect(checkBudget({ maxRunUsd: 1.5, maxRunToolSteps: 30, maxDailyUsd: 5 }, { runUsd: 0.5, runToolSteps: 5, dailyUsd: 5.1 }).ok).toBe(false);
    expect(checkBudget({ maxRunUsd: 1.5, maxRunToolSteps: 30, maxDailyUsd: 5 }, { runUsd: 0.2, runToolSteps: 3, dailyUsd: 0.4 }).ok).toBe(true);
  });

  it('enforces all repository engineering ratchets against frozen baselines', async () => {
    const result = await runRatchetsCheck(process.cwd());
    expect(result.rulesChecked).toBeGreaterThanOrEqual(4);
    expect(result.ok, result.report).toBe(true);
  });
});
