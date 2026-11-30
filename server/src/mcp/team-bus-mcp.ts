import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export interface TeamTaskItem {
  id: string;
  title: string;
  dependsOn: string[];
  owner: string | null;
  status: 'open' | 'claimed' | 'done';
  result?: string;
}

export interface TeamInboxMessage {
  from: string;
  to: string;
  round: number;
  text: string;
  at: string;
}

export const TEAM_MAX_MEMBERS = 5;
export const TEAM_MAX_REVIEW_ROUNDS = 3;

// Ephemeral per-run Team Bus (zero new SQLite tables): ~/.pegas/artifacts/<taskId>/<runId>/team/
export class EphemeralTeamBus {
  readonly teamDir: string;
  readonly #tasksPath: string;
  readonly #inboxesDir: string;

  constructor(artifactsDir: string, taskId: string, runId: string) {
    this.teamDir = join(artifactsDir, taskId, runId, 'team');
    this.#tasksPath = join(this.teamDir, 'tasks.json');
    this.#inboxesDir = join(this.teamDir, 'inboxes');
    mkdirSync(this.#inboxesDir, { recursive: true, mode: 0o700 });
    if (!existsSync(this.#tasksPath)) {
      writeFileSync(this.#tasksPath, '[]', 'utf-8');
    }
  }

  seedTasks(items: TeamTaskItem[]): void {
    writeFileSync(this.#tasksPath, JSON.stringify(items, null, 2), 'utf-8');
  }

  listTasks(): TeamTaskItem[] {
    return JSON.parse(readFileSync(this.#tasksPath, 'utf-8')) as TeamTaskItem[];
  }

  claimTask(taskId: string, member: string): { ok: boolean; reason?: string; task?: TeamTaskItem } {
    const tasks = this.listTasks();
    const target = tasks.find((t) => t.id === taskId);
    if (!target) return { ok: false, reason: 'Task not found' };
    if (target.status !== 'open') return { ok: false, reason: `Task is already ${target.status}` };
    const unmet = target.dependsOn.filter((dep) => tasks.find((x) => x.id === dep)?.status !== 'done');
    if (unmet.length > 0) return { ok: false, reason: `Blocked by dependencies: ${unmet.join(', ')}` };
    target.owner = member;
    target.status = 'claimed';
    writeFileSync(this.#tasksPath, JSON.stringify(tasks, null, 2), 'utf-8');
    return { ok: true, task: target };
  }

  completeTask(taskId: string, result: string): boolean {
    const tasks = this.listTasks();
    const target = tasks.find((t) => t.id === taskId);
    if (!target) return false;
    target.status = 'done';
    target.result = result;
    writeFileSync(this.#tasksPath, JSON.stringify(tasks, null, 2), 'utf-8');
    return true;
  }

  sendMessage(msg: Omit<TeamInboxMessage, 'at'>): { ok: boolean; reason?: string } {
    if (msg.round > TEAM_MAX_REVIEW_ROUNDS) {
      return { ok: false, reason: `Watchdog hard cap: max ${TEAM_MAX_REVIEW_ROUNDS} review rounds exceeded.` };
    }
    const file = join(this.#inboxesDir, `${msg.to.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
    const existing: TeamInboxMessage[] = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf-8')) as TeamInboxMessage[]) : [];
    existing.push({ ...msg, at: new Date().toISOString() });
    writeFileSync(file, JSON.stringify(existing, null, 2), 'utf-8');
    return { ok: true };
  }

  readInbox(member: string): TeamInboxMessage[] {
    const file = join(this.#inboxesDir, `${member.replace(/[^a-zA-Z0-9_-]/g, '_')}.json`);
    return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf-8')) as TeamInboxMessage[]) : [];
  }
}
