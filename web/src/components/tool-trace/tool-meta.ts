import type { ToolCategory } from '@pegas/contracts';

export interface ToolVisualMeta {
  cat: ToolCategory;
  label: string;
  icon: string;
  badgeCls: string;
  borderCls: string;
  anim: 'pulse' | 'breath' | 'progress' | 'cursor' | 'wave';
}

export function classifyTool(toolName: string): ToolVisualMeta {
  const n = toolName.toLowerCase();
  if (/read|glob|grep|find|inspect/.test(n)) {
    return { cat: 'read', label: '读取', icon: 'file-search', badgeCls: 'bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-300', borderCls: 'border-l-sky-500', anim: 'pulse' };
  }
  if (/edit|write|patch/.test(n)) {
    return { cat: 'edit', label: '编辑', icon: 'file-pen-line', badgeCls: 'bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300', borderCls: 'border-l-indigo-500', anim: 'breath' };
  }
  if (/vitest|pytest|test|tsc|build/.test(n)) {
    return { cat: 'test', label: '测试', icon: 'flask-conical', badgeCls: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300', borderCls: 'border-l-emerald-500', anim: 'progress' };
  }
  if (/playwright|browser|screenshot|camera/.test(n)) {
    return { cat: 'vision', label: '视觉', icon: 'camera', badgeCls: 'bg-cyan-50 text-cyan-700 dark:bg-cyan-950/60 dark:text-cyan-300', borderCls: 'border-l-cyan-500', anim: 'pulse' };
  }
  if (/git|branch|rebase|merge|pr/.test(n)) {
    return { cat: 'git', label: 'Git', icon: 'git-branch', badgeCls: 'bg-violet-50 text-violet-700 dark:bg-violet-950/60 dark:text-violet-300', borderCls: 'border-l-violet-500', anim: 'pulse' };
  }
  if (/memory|history|recall|search_task/.test(n)) {
    return { cat: 'recall', label: '召回', icon: 'brain', badgeCls: 'bg-purple-50 text-purple-700 dark:bg-purple-950/60 dark:text-purple-300', borderCls: 'border-l-purple-500', anim: 'pulse' };
  }
  if (/yt-dlp|docx|ffmpeg|asr|audio|download/.test(n)) {
    return { cat: 'media', label: '媒体', icon: 'download', badgeCls: 'bg-teal-50 text-teal-700 dark:bg-teal-950/60 dark:text-teal-300', borderCls: 'border-l-teal-500', anim: 'wave' };
  }
  return { cat: 'terminal', label: '终端', icon: 'terminal', badgeCls: 'bg-amber-50 text-amber-700 dark:bg-amber-950/60 dark:text-amber-300', borderCls: 'border-l-amber-500', anim: 'cursor' };
}
