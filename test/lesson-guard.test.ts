import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RouterDecisionSchema } from '../packages/contracts/src/index.js';
import { STATIC_ROUTER_PROMPT } from '../server/src/domain/router-service.js';
import { sanitizeDeliverySummary } from '../server/src/executor/adapters/builtin-agent-adapter.js';

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

describe('LESSONS.md Automated Lint & Regression Guardrails', () => {
  it('LESSON-01: keeps onlyBuiltDependencies solely in pnpm-workspace.yaml (never duplicated in package.json)', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf-8')) as { pnpm?: { onlyBuiltDependencies?: unknown } };
    const ws = readFileSync('pnpm-workspace.yaml', 'utf-8');
    expect(pkg.pnpm?.onlyBuiltDependencies).toBeUndefined();
    expect(ws).toContain('onlyBuiltDependencies');
    expect(ws).toContain('esbuild');
  });

  it('LESSON-02: every server file calling spawn() must attach an error listener to prevent ENOENT crashes', () => {
    const serverFiles = walk('server/src').filter((f) => f.endsWith('.ts'));
    for (const file of serverFiles) {
      const content = readFileSync(file, 'utf-8');
      if (/\bspawn\s*\(/.test(content)) {
        expect(content.includes(".on('error'"), `${file} calls spawn() without .on('error') handler`).toBe(true);
      }
    }
  });

  it('LESSON-03: RouterDecisionSchema accepts minimal LLM create_task JSON without optional fields', () => {
    const parsed = RouterDecisionSchema.safeParse({
      action: 'create_task',
      projectId: null,
      title: '排查接口超时问题',
      confidence: 0.9,
    });
    expect(parsed.success).toBe(true);
    if (parsed.success && parsed.data.action === 'create_task') {
      expect(parsed.data.workspaceHint.kind).toBe('none');
      expect(parsed.data.workerProfile).toBe('general');
      expect(parsed.data.executionMode).toBe('standard');
    }
  });

  it('LESSON-14: every continue_task subAction documented in STATIC_ROUTER_PROMPT is accepted by RouterDecisionSchema', () => {
    const m = /"subAction":"([^"]+)"/.exec(STATIC_ROUTER_PROMPT);
    expect(m?.[1]).toBeTruthy();
    const promptSubActions = m![1]!.split('|');
    expect(promptSubActions.length).toBeGreaterThanOrEqual(4);
    for (const subAction of promptSubActions) {
      const parsed = RouterDecisionSchema.safeParse({
        action: 'continue_task',
        taskId: 'task-1',
        subAction,
        instruction: '继续执行',
        confidence: 0.9,
      });
      expect(parsed.success, `STATIC_ROUTER_PROMPT subAction "${subAction}" rejected by RouterDecisionSchema`).toBe(true);
    }
  });

  it('LESSON-04: web/src must never reference stale .costUsd field (use estimatedCostUsd)', () => {
    const webFiles = walk('web/src').filter((f) => /\.(ts|tsx)$/.test(f));
    for (const file of webFiles) {
      const content = readFileSync(file, 'utf-8');
      expect(content.includes('.costUsd'), `${file} references stale .costUsd instead of estimatedCostUsd`).toBe(false);
    }
  });

  it('LESSON-06: web/tsconfig.json enforces Bundler resolution and vite/client types', () => {
    const cfg = JSON.parse(readFileSync('web/tsconfig.json', 'utf-8')) as {
      compilerOptions?: { moduleResolution?: string; types?: string[] };
    };
    expect(cfg.compilerOptions?.moduleResolution).toBe('Bundler');
    expect(cfg.compilerOptions?.types).toContain('vite/client');
    expect(existsSync('web/src/vite-env.d.ts')).toBe(true);
  });

  it('LESSON-09: sanitizeDeliverySummary strips leaked tool JSON and <system> logs from chat delivery', () => {
    const dirty = '结论：已检查完成。{"thought":"check","tool":"run_shell","args":{"command":"ls"}}\n\n<system>Tool run_shell result:\nCREATE TABLE lessons</system>\n\n最终建议：保持精简。';
    const clean = sanitizeDeliverySummary(dirty);
    expect(clean).not.toContain('"tool":"run_shell"');
    expect(clean).not.toContain('<system>');
    expect(clean).toContain('结论：已检查完成');
  });

  it('enforces canonical repository governance & design docs in lowercase kebab-case without duplicates or in-repo research dumps', () => {
    expect(existsSync('AGENTS.md')).toBe(true);
    expect(existsSync('LESSONS.md')).toBe(true);

    const docFiles = readdirSync('docs');
    const taskFiles = readdirSync('docs/tasks');
    for (const required of [
      'always-on-primitives.md',
      'architecture.md',
      'desk-mechanism-design.md',
      'desktop-client-guide.md',
      'engineering-todo.md',
      'feature-map.md',
      'router-memory-design.md',
      'ui-ux-design.md',
      'worker-profile-mcp.md',
    ]) {
      expect(docFiles, `Missing canonical doc docs/${required}`).toContain(required);
    }

    // All markdown files under docs/ and docs/tasks/ must use lowercase kebab-case
    for (const name of docFiles.filter((f) => f.endsWith('.md'))) {
      expect(/^[a-z0-9-]+\.md$/.test(name), `docs/${name} must use lowercase kebab-case naming`).toBe(true);
    }
    for (const name of taskFiles.filter((f) => f.endsWith('.md'))) {
      expect(/^[a-z0-9-]+\.md$/.test(name), `docs/tasks/${name} must use lowercase kebab-case naming`).toBe(true);
    }

    // Prevent duplicated root master docs from drifting away from docs/
    for (const duplicate of [
      'FEATUREMAP.md',
      'PEGAS-V2-ARCHITECTURE.md',
      'PEGAS-V2-ROUTER-MEMORY-DESIGN.md',
      'PEGAS-V2-UI-UX-DESIGN.md',
    ]) {
      expect(existsSync(duplicate), `Duplicate root doc ${duplicate} must not exist; keep single source in docs/`).toBe(false);
    }

    // Research dumps belong in ../research/<topic>/, not docs/
    const strayResearch = docFiles.filter((name) => /research/i.test(name));
    expect(strayResearch, `Research files must be kept in ../research/, found: ${strayResearch.join(', ')}`).toEqual([]);
  });
});
