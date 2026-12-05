import type { MemoryItem, Project, Task } from '@pegas/contracts';
import type { MemoryRepository } from '../storage/repositories/memory-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { ProjectRepository } from '../storage/repositories/project-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';

export interface DailyBriefing {
  generatedAt: string;
  yesterdaySpendUsd: number;
  waitingCount: number;
  runningCount: number;
  byProject: Array<{ project: Project; running: Task[]; waiting: Task[]; completedRecent: Task[] }>;
  memoryConsolidationSuggestions: Array<{ scope: 'user' | 'project'; projectId: string | null; staleItems: MemoryItem[]; reason: string }>;
}

export class BriefingService {
  constructor(
    private readonly projects: ProjectRepository,
    private readonly tasks: TaskRepository,
    private readonly memories: MemoryRepository,
    private readonly ops: OpsRepository,
  ) {}

  buildDailyBriefing(now = new Date()): DailyBriefing {
    const yesterdayIso = new Date(now.getTime() - 24 * 3600 * 1000).toISOString();
    const thirtyDaysAgoIso = new Date(now.getTime() - 30 * 24 * 3600 * 1000).toISOString();
    const activeProjects = this.projects.listActive();
    const recentTasks = this.tasks.listTasks(100);

    const byProject = activeProjects.map((project) => {
      const mine = recentTasks.filter((t) => t.projectId === project.id);
      return {
        project,
        running: mine.filter((t) => t.status === 'running'),
        waiting: mine.filter((t) => t.status === 'waiting_approval' || t.status === 'waiting_continue' || t.status === 'clarifying'),
        completedRecent: mine.filter((t) => t.status === 'completed' && t.updatedAt >= yesterdayIso),
      };
    });

    const suggestions: DailyBriefing['memoryConsolidationSuggestions'] = [];
    const userPinned = this.memories.listPinned('user', null);
    if (userPinned.length >= 12) {
      const stale = userPinned.filter((m) => !m.lastRecalledAt || m.lastRecalledAt < thirtyDaysAgoIso);
      if (stale.length > 0) {
        suggestions.push({
          scope: 'user',
          projectId: null,
          staleItems: stale,
          reason: `User pinned.md 已达 ${userPinned.length}/15 水位，建议将 ${stale.length} 条 30 天未召回记忆降级为 archive。`,
        });
      }
    }
    for (const p of activeProjects) {
      const pPinned = this.memories.listPinned('project', p.id);
      if (pPinned.length >= 16) {
        const stale = pPinned.filter((m) => !m.lastRecalledAt || m.lastRecalledAt < thirtyDaysAgoIso);
        if (stale.length > 0) {
          suggestions.push({
            scope: 'project',
            projectId: p.id,
            staleItems: stale,
            reason: `Project「${p.name}」pinned.md 已达 ${pPinned.length}/20 水位，建议降级 ${stale.length} 条冷记忆。`,
          });
        }
      }
    }

    return {
      generatedAt: now.toISOString(),
      yesterdaySpendUsd: this.ops.dailySpendUsd(yesterdayIso),
      waitingCount: recentTasks.filter((t) => t.status === 'waiting_approval' || t.status === 'waiting_continue' || t.status === 'clarifying').length,
      runningCount: recentTasks.filter((t) => t.status === 'running').length,
      byProject,
      memoryConsolidationSuggestions: suggestions,
    };
  }
}
