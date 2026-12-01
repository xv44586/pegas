import type {
  MemoryItem,
  Project,
  RunFeedback,
  RunFeedbackReason,
  RunFeedbackSummary,
  Task,
} from '@pegas/contracts';
import type { FeedbackRepository } from '../storage/repositories/feedback-repo.js';
import type { MemoryRepository } from '../storage/repositories/memory-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { ProjectRepository } from '../storage/repositories/project-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';

export interface BriefingHarnessFeedback {
  windowHours: number;
  sectionTitle: string;
  summary: RunFeedbackSummary;
  recentDownItems: RunFeedback[];
  markdownSummary: string;
}

export interface DailyBriefing {
  generatedAt: string;
  yesterdaySpendUsd: number;
  waitingCount: number;
  runningCount: number;
  byProject: Array<{ project: Project; running: Task[]; waiting: Task[]; completedRecent: Task[] }>;
  memoryConsolidationSuggestions: Array<{ scope: 'user' | 'project'; projectId: string | null; staleItems: MemoryItem[]; reason: string }>;
  feedbackSummary?: RunFeedbackSummary;
  harnessFeedback?: BriefingHarnessFeedback;
}

const REASON_LABELS: Record<RunFeedbackReason, string> = {
  wrong_route: '路由错了',
  missing_context: '上下文缺了',
  wrong_tool: '工具用错了',
  missed_requirement: '未按要求改',
  over_edited: '过度改动',
};

function formatHarnessFeedbackMarkdown(summary: RunFeedbackSummary, recentDownItems: RunFeedback[]): string {
  const header = '## Harness 评测复盘（近 24 小时）';
  if (summary.total === 0) {
    return `${header}\n- 近 24 小时暂无人工评测反馈（👍 0 / 👎 0）。`;
  }

  const lines: string[] = [
    header,
    `- 评测分布：共 ${summary.total} 条（👍 ${summary.upCount} / 👎 ${summary.downCount}）`,
  ];

  const reasonEntries = Object.entries(summary.reasonCounts)
    .filter(([, count]) => count > 0)
    .sort((a, b) => b[1] - a[1]);
  if (reasonEntries.length > 0) {
    const formattedReasons = reasonEntries.map(([reason, count]) => {
      const label = REASON_LABELS[reason as RunFeedbackReason] ?? reason;
      return `${label}(${reason})×${count}`;
    });
    lines.push(`- 主要归因：${formattedReasons.join('、')}`);
  }

  for (const item of recentDownItems.slice(0, 5)) {
    const tags = item.reasons.length > 0 ? item.reasons.map((r) => REASON_LABELS[r] ?? r).join('/') : '未标归因';
    const meta = [item.executorId, item.workerProfile].filter(Boolean).join(' · ');
    const noteText = item.note ? ` — ${item.note}` : '';
    lines.push(`- 👎 [${item.runId}]${meta ? ` (${meta})` : ''} ${tags}${noteText}`);
  }

  return lines.join('\n');
}

export class BriefingService {
  constructor(
    private readonly projects: ProjectRepository,
    private readonly tasks: TaskRepository,
    private readonly memories: MemoryRepository,
    private readonly ops: OpsRepository,
    private readonly feedback?: FeedbackRepository,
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

    const briefing: DailyBriefing = {
      generatedAt: now.toISOString(),
      yesterdaySpendUsd: this.ops.dailySpendUsd(yesterdayIso),
      waitingCount: recentTasks.filter((t) => t.status === 'waiting_approval' || t.status === 'waiting_continue' || t.status === 'clarifying').length,
      runningCount: recentTasks.filter((t) => t.status === 'running').length,
      byProject,
      memoryConsolidationSuggestions: suggestions,
    };

    if (this.feedback) {
      const recentDown = this.feedback.list({ rating: 'down', sinceIso: yesterdayIso, limit: 10 });
      briefing.feedbackSummary = recentDown.summary;
      briefing.harnessFeedback = {
        windowHours: 24,
        sectionTitle: 'Harness 评测复盘',
        summary: recentDown.summary,
        recentDownItems: recentDown.items,
        markdownSummary: formatHarnessFeedbackMarkdown(recentDown.summary, recentDown.items),
      };
    }

    return briefing;
  }
}
