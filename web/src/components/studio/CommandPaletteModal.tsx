import React, { useEffect, useState } from 'react';
import { Search, X, CheckSquare, FileText } from 'lucide-react';
import type { Task } from '@pegas/contracts';
import { pegasApi } from '../../api/client.js';
import { StudioDialog } from './StudioDialog.js';
import type { CoreView } from './StudioLeftRail.js';
import { taskStatusLabel } from './DotMatrixLoader.js';

export interface CommandPaletteModalProps {
  open: boolean;
  tasks: Task[];
  onClose: () => void;
  onOpenTask: (task: Task) => void;
  onNavigate: (view: CoreView) => void;
}

export const CommandPaletteModal: React.FC<CommandPaletteModalProps> = ({
  open,
  tasks,
  onClose,
  onOpenTask,
  onNavigate,
}) => {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<Array<{ kind: string; id: string; snippet: string }>>([]);

  useEffect(() => {
    if (!open) {
      setQuery('');
      setHits([]);
      return;
    }
    const q = query.trim();
    if (!q) {
      setHits([]);
      return;
    }
    const timer = setTimeout(() => {
      pegasApi.search(q).then((r) => setHits(r.hits ?? [])).catch(() => setHits([]));
    }, 150);
    return () => clearTimeout(timer);
  }, [open, query]);

  const matchingTasks = query.trim()
    ? tasks.filter((t) => `${t.title} ${t.intent} ${t.id}`.toLowerCase().includes(query.trim().toLowerCase())).slice(0, 6)
    : tasks.slice(0, 5);

  return (
    <StudioDialog open={open} onClose={onClose} ariaLabel="全局检索与快捷跳转" maxWidthClass="w-[min(600px,calc(100vw-24px))]">
      <div className="px-4 py-3 border-b flex items-center gap-2.5" style={{ borderColor: 'var(--border)' }}>
        <Search size={16} strokeWidth={1.7} style={{ color: 'var(--ink-3)' }} />
        <input
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索历史事项、记忆或快速跳转视图..."
          className="flex-1 min-w-0 bg-transparent t-body focus:outline-none"
          style={{ color: 'var(--ink)' }}
        />
        <button type="button" onClick={onClose} aria-label="关闭检索" className="p-1 rounded-full hover-soft" style={{ color: 'var(--ink-3)' }}>
          <X size={16} strokeWidth={1.6} />
        </button>
      </div>

      <div className="p-3 overflow-y-auto clean-scroll max-h-[60vh] space-y-3">
        <div className="space-y-1">
          <div className="px-2 t-sm font-medium" style={{ color: 'var(--ink-3)' }}>事项档案（Task）</div>
          {matchingTasks.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => { onClose(); onOpenTask(t); }}
              className="w-full px-3 py-2 rounded-[12px] hover-soft flex items-center justify-between gap-2 text-left tr-fast"
            >
              <span className="flex items-center gap-2 min-w-0">
                <CheckSquare size={15} strokeWidth={1.6} style={{ color: 'var(--brand)' }} className="shrink-0" />
                <span className="t-sm font-medium truncate" style={{ color: 'var(--ink)' }}>{t.title}</span>
              </span>
              <span className="t-sm shrink-0" style={{ color: 'var(--ink-3)' }}>{taskStatusLabel(t.status)}</span>
            </button>
          ))}
          {matchingTasks.length === 0 && (
            <div className="px-3 py-2 t-sm" style={{ color: 'var(--ink-3)' }}>未找到匹配事项</div>
          )}
        </div>

        {hits.length > 0 && (
          <div className="space-y-1">
            <div className="px-2 t-sm font-medium" style={{ color: 'var(--ink-3)' }}>全文检索命中</div>
            {hits.slice(0, 8).map((h) => (
              <button
                key={`${h.kind}-${h.id}`}
                type="button"
                onClick={() => {
                  const found = tasks.find((t) => t.id === h.id);
                  onClose();
                  if (found) onOpenTask(found);
                  else onNavigate('knowledge');
                }}
                className="w-full px-3 py-2 rounded-[12px] hover-soft flex items-start gap-2 text-left tr-fast"
              >
                <FileText size={15} strokeWidth={1.6} style={{ color: 'var(--ink-3)' }} className="shrink-0 mt-0.5" />
                <div className="min-w-0">
                  <div className="t-sm t-mono" style={{ color: 'var(--brand)' }}>{h.kind} · {h.id}</div>
                  <div className="t-sm truncate" style={{ color: 'var(--ink-2)' }}>{h.snippet}</div>
                </div>
              </button>
            ))}
          </div>
        )}
      </div>
    </StudioDialog>
  );
};
