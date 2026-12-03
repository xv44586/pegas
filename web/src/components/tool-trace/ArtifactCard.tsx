import React, { useState } from 'react';
import type { ArtifactKind, ProjectArtifactMetadata } from '@pegas/contracts';

export interface ArtifactCardData {
  id: string;
  kind: ArtifactKind;
  title: string;
  meta?: string;
  path?: string;
  size?: string;
  sha?: string;
  words?: string;
  bullets?: string[];
  files?: Array<{ path: string; add: number; del: number }>;
  snippet?: string;
  passed?: number;
  failed?: number;
  duration?: string;
  log?: string;
  transcript?: string;
  source?: string;
  dims?: string;
  imageUrl?: string;
  project?: ProjectArtifactMetadata;
  createdAt?: string;
}

export const ArtifactCard: React.FC<{ artifact: ArtifactCardData; onZoom?: (id: string) => void }> = ({ artifact, onZoom }) => {
  const [expanded, setExpanded] = useState(false);
  const [playing, setPlaying] = useState(false);

  switch (artifact.kind) {
    case 'project':
      return (
        <article className="studio-well space-y-2 p-3 text-sm">
          <h3 className="font-semibold">{artifact.title}</h3>
          <dl className="space-y-1 text-xs">
            <div><dt className="inline font-medium">项目目录 </dt><dd className="inline select-text break-all font-mono">{artifact.path}</dd></div>
            {artifact.project?.branch && <div><dt className="inline font-medium">分支 </dt><dd className="inline break-all font-mono">{artifact.project.branch}</dd></div>}
            <div><dt className="inline font-medium">登记时提交 </dt><dd className="inline select-text break-all font-mono">{artifact.project?.commit ?? '暂无可核验提交'}</dd></div>
            <div>
              <dt className="inline font-medium">{artifact.project?.source === 'backfill' ? '历史补登记 ' : '运行交付登记 '}</dt>
              <dd className="inline">{artifact.createdAt && <time dateTime={artifact.createdAt}>{new Date(artifact.createdAt).toLocaleString('zh-CN')}</time>}</dd>
            </div>
          </dl>
        </article>
      );
    case 'screenshot':
      return (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700/80 bg-slate-50/70 dark:bg-slate-800/40 p-2.5 space-y-2 text-xs">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-slate-700 dark:text-slate-200">{artifact.title}</span>
            {artifact.meta && <span className="px-1.5 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-mono text-[10px]">{artifact.meta}</span>}
          </div>
          <button type="button" onClick={() => onZoom?.(artifact.id)} className="w-full text-left rounded-lg overflow-hidden border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-2">
            {artifact.imageUrl ? <img src={artifact.imageUrl} alt={artifact.title} className="w-full rounded" /> : <div className="text-[11px] text-slate-500">点击灯箱查看 1440×900 视觉截图</div>}
          </button>
        </div>
      );
    case 'diff':
      return (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700/80 bg-white dark:bg-slate-900 overflow-hidden text-xs">
          <button type="button" onClick={() => setExpanded((v) => !v)} className="w-full px-3 py-2.5 flex items-center justify-between hover:bg-slate-50 dark:hover:bg-slate-800/50">
            <span className="font-semibold text-slate-800 dark:text-slate-200">{artifact.title}</span>
            <span className="text-[11px] text-slate-400">{artifact.files?.length ?? 0} 个文件 · {expanded ? '收起' : '展开 Diff'}</span>
          </button>
          <div className="px-3 pb-2.5 space-y-1">
            {(artifact.files ?? []).map((f) => (
              <div key={f.path} className="flex items-center justify-between gap-2 text-[11px] font-mono">
                <span className="text-slate-600 dark:text-slate-300 truncate">{f.path}</span>
                <span className="shrink-0"><span className="text-emerald-600">+{f.add}</span> <span className="text-rose-500">-{f.del}</span></span>
              </div>
            ))}
          </div>
          {expanded && artifact.snippet && <pre className="px-3 py-2 bg-slate-950 text-slate-200 font-mono text-[11px] whitespace-pre-wrap border-t border-slate-800">{artifact.snippet}</pre>}
        </div>
      );
    case 'test_output': {
      const passed = artifact.passed ?? 0;
      const failed = artifact.failed ?? 0;
      const pct = Math.round((passed / Math.max(1, passed + failed)) * 100);
      return (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700/80 bg-white dark:bg-slate-900 overflow-hidden text-xs">
          <button type="button" onClick={() => setExpanded((v) => !v)} className="w-full px-3 py-2.5 flex items-center justify-between gap-2 hover:bg-slate-50 dark:hover:bg-slate-800/50">
            <span className="font-semibold text-slate-800 dark:text-slate-200">{artifact.title}</span>
            <span className="font-mono text-[11px] text-emerald-600">✓ {passed}{failed > 0 ? ` / ✗ ${failed}` : ''} · {artifact.duration ?? ''}</span>
          </button>
          <div className="px-3 pb-2.5"><div className="h-1.5 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden"><div className="h-full bg-emerald-500" style={{ width: `${pct}%` }} /></div></div>
          {expanded && artifact.log && <pre className="px-3 py-2 bg-slate-950 text-emerald-300 font-mono text-[11px] whitespace-pre-wrap border-t border-slate-800">{artifact.log}</pre>}
        </div>
      );
    }
    case 'report':
      return (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700/80 bg-white dark:bg-slate-900 p-3 space-y-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-slate-800 dark:text-slate-200">{artifact.title}</span>
            {artifact.words && <span className="px-1.5 py-0.5 rounded bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 text-[10px]">{artifact.words}</span>}
          </div>
          {artifact.bullets && <ul className="list-disc pl-4 space-y-1 text-[11px] text-slate-600 dark:text-slate-300">{artifact.bullets.map((b, i) => <li key={i}>{b}</li>)}</ul>}
          {artifact.path && <div className="text-[10px] font-mono text-slate-400 truncate">保存路径：{artifact.path}</div>}
        </div>
      );
    case 'audio':
      return (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700/80 bg-white dark:bg-slate-900 p-3 space-y-2 text-xs">
          <div className="flex items-center justify-between gap-2">
            <button type="button" onClick={() => setPlaying((p) => !p)} className="px-2.5 py-1 rounded-lg bg-teal-600 text-white text-[11px]">{playing ? '暂停' : '播放'}</button>
            <span className="font-semibold text-slate-800 dark:text-slate-200 truncate flex-1">{artifact.title}</span>
            <span className="font-mono text-[10px] text-slate-400">{artifact.duration ?? ''}</span>
          </div>
          {artifact.transcript && <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/60 text-[11px] text-slate-600 dark:text-slate-300">{artifact.transcript}</div>}
        </div>
      );
    case 'image':
      return (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700/80 bg-white dark:bg-slate-900 p-2.5 flex items-center justify-between gap-2 text-xs">
          <span className="font-semibold text-slate-800 dark:text-slate-200 truncate">{artifact.title}</span>
          <span className="font-mono text-[10px] text-slate-400 shrink-0">{artifact.source ?? '附件'} · {artifact.dims ?? ''}</span>
        </div>
      );
    case 'file':
    default:
      return (
        <div className="rounded-xl border border-slate-200 dark:border-slate-700/80 bg-white dark:bg-slate-900 p-3 flex items-center justify-between gap-3 text-xs">
          <div className="min-w-0">
            <div className="font-semibold text-slate-800 dark:text-slate-200 truncate">{artifact.title}</div>
            <div className="text-[10px] font-mono text-slate-400 truncate mt-0.5">{artifact.size ?? ''} · sha256:{artifact.sha ?? ''} · {artifact.path ?? ''}</div>
          </div>
        </div>
      );
  }
};
