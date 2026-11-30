import { existsSync, statSync } from 'node:fs';
import type { Project, Task, TimelineEvent } from '@pegas/contracts';
import { expandHome } from '../executor/run-manager-helpers.js';

export const ACTIONABLE_RE = /(帮我|我想|我要|需要|增加|新增|添加|加上|修改|修复|重构|优化|改进|改成|改为|调整|合并|统计|实现|支持|展示|显示|升级|编写|写一个|创建|删除|运行|执行|测试|抓取|搜索|下载|查看文件|读取|目录|代码|报错|bug|定时|提醒|记住|保存记忆|排查|分析项目|git|shell|终端|脚本)/i;
export const FOLLOWUP_HINT_RE = /(移动了|位置|路径|在\s*(?:\/|~\/)|继续|接着|再试|重跑|它现在|他现在|这个目录|那个目录|已经复制|已复制|改好了|我改了)/i;
export const REFERENTIAL_FOLLOWUP_RE = /(这个需求|那个需求|这个功能|那个功能|上面那个|上面说的|刚才说的|前面说的|这部分|这一部分|顺便|补上|打通|加一下|加上这个|把它|把这个|按这个|基于这个|把上面|上述|遗留|未完成)/i;
export const SHORT_ANAPHORA_RE = /(这个|那个|上面|前面|刚才|这部分|这一部分|它|上述)/i;
const PATH_EXTRACT_RE = /((?:~\/|\/)[A-Za-z0-9._\-\/]+)/g;

export function extractExistingDirFromText(text: string): string | null {
  for (const m of text.matchAll(PATH_EXTRACT_RE)) {
    const raw = m[1]?.replace(/[。，,;；)）\]】]+$/, '');
    if (!raw || raw.length < 3) continue;
    const expanded = expandHome(raw);
    try {
      if (existsSync(expanded) && statSync(expanded).isDirectory()) {
        return raw;
      }
    } catch {
      // Ignore unreadable candidate path
    }
  }
  return null;
}

export function findProjectByPath(dirPath: string, projects: Project[]): Project | null {
  const target = expandHome(dirPath).replace(/\/+$/, '');
  for (const p of projects) {
    for (const ws of p.workspacePaths) {
      if (expandHome(ws.path).replace(/\/+$/, '') === target) {
        return p;
      }
    }
  }
  return null;
}

export function findRecentUnmergedDeliveryTask(priorEvents: TimelineEvent[], candidateTasks: Task[], nowMs: number): Task | null {
  const recent = [...priorEvents].reverse().find((e) => e.kind === 'delivery_card' && e.taskId);
  if (!recent?.taskId) return null;
  const ageMs = nowMs - Date.parse(recent.createdAt);
  if (!Number.isFinite(ageMs) || ageMs > 30 * 60_000) return null;
  const task = candidateTasks.find((t) => t.id === recent.taskId);
  if (!task || task.mergedAt) return null;
  return task;
}

export function findRecentDeliveryTask(priorEvents: TimelineEvent[], candidateTasks: Task[], nowMs: number): Task | null {
  const recent = [...priorEvents].reverse().find((e) => e.kind === 'delivery_card' && e.taskId);
  if (!recent?.taskId) return null;
  const ageMs = nowMs - Date.parse(recent.createdAt);
  if (!Number.isFinite(ageMs) || ageMs > 30 * 60_000) return null;
  return candidateTasks.find((t) => t.id === recent.taskId) ?? null;
}

export function needsConversationContext(rawText: string): boolean {
  return REFERENTIAL_FOLLOWUP_RE.test(rawText) || (rawText.length <= 48 && SHORT_ANAPHORA_RE.test(rawText));
}

export function enrichReferentialGoal(rawText: string, routedGoal: string, priorEvents: TimelineEvent[]): string {
  // If Router LLM already expanded clarifiedGoal beyond the raw short message, keep it intact
  if (routedGoal.trim().length > rawText.trim().length + 40) return routedGoal;
  if (!needsConversationContext(rawText)) return routedGoal;

  const relevant = priorEvents
    .filter((e) => e.kind === 'user_message' || e.kind === 'assistant_reply' || e.kind === 'delivery_card')
    .slice(-4);
  if (relevant.length === 0) return routedGoal;

  const lines = relevant.map((e, idx) => {
    const isLatest = idx === relevant.length - 1;
    const role = e.kind === 'user_message' ? '[用户]' : e.kind === 'delivery_card' ? '[前序任务交付]' : '[助手]';
    const cap = isLatest ? 1000 : 360;
    return `${role} ${e.content.slice(0, cap)}`;
  });

  return `${routedGoal}\n\n[近期对话与前序交付上下文（用于解析「这个需求 / 上面 / 这部分」等指代）]\n${lines.join('\n\n')}`;
}
