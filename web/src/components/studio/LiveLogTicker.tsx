import React, { useState } from 'react';
import { ChevronDown, ChevronUp, Terminal, Trash2, X } from 'lucide-react';
import { liveLogStore, useLiveLogs } from '../../api/live-log-store.js';

export interface LiveLogTickerProps {
  visible: boolean;
  connected: boolean;
  onClose: () => void;
}

function formatTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  return new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
}

export const LiveLogTicker: React.FC<LiveLogTickerProps> = ({ visible, connected, onClose }) => {
  const logs = useLiveLogs();
  const [expanded, setExpanded] = useState(false);

  if (!visible) return null;
  const latest = logs[0];

  return (
    <div
      className="relative shrink-0 border-t select-none z-20"
      style={{ background: 'var(--bg-rail)', borderColor: 'var(--border)' }}
      data-testid="live-log-ticker"
    >
      {expanded && (
        <div
          className="absolute bottom-full left-0 right-0 max-h-[240px] overflow-y-auto clean-scroll border-t shadow-lg px-3 py-2 space-y-1"
          style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
        >
          <div className="flex items-center justify-between pb-1 border-b" style={{ borderColor: 'var(--border)' }}>
            <span className="t-xs font-medium" style={{ color: 'var(--ink-2)' }}>
              LIVE LOG · 最近 {logs.length} 条 SSE 事件（最多保留 40 条）
            </span>
            <button
              type="button"
              onClick={() => liveLogStore.clear()}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded hover-soft t-xs"
              style={{ color: 'var(--ink-3)' }}
            >
              <Trash2 size={11} />
              清空
            </button>
          </div>
          {logs.length === 0 ? (
            <div className="py-3 text-center t-xs" style={{ color: 'var(--ink-3)' }}>
              暂无实时事件，等待任务或路由活动…
            </div>
          ) : (
            logs.map((item) => (
              <div key={item.id} className="flex items-baseline gap-2 t-xs t-mono">
                <span className="shrink-0" style={{ color: 'var(--ink-3)' }}>{formatTime(item.at)}</span>
                <span className="shrink-0 font-medium" style={{ color: 'var(--brand)' }}>{item.kind}</span>
                <span className="truncate" style={{ color: 'var(--ink-2)' }}>{item.summary}</span>
              </div>
            ))
          )}
        </div>
      )}

      <div className="h-7 px-3 flex items-center justify-between gap-2 text-[11px] t-mono">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex items-center gap-2 min-w-0 flex-1 text-left hover:opacity-80"
        >
          <span
            className="w-1.5 h-1.5 rounded-full shrink-0"
            style={{ background: connected ? 'var(--ok)' : 'var(--warn)' }}
          />
          <Terminal size={12} style={{ color: 'var(--ink-3)' }} className="shrink-0" />
          <span className="font-semibold shrink-0" style={{ color: 'var(--ink-2)' }}>LIVE LOG</span>
          <span className="truncate" style={{ color: 'var(--ink-3)' }}>
            {latest ? `${formatTime(latest.at)} [${latest.kind}] ${latest.summary}` : connected ? '已连接 SSE，等待实时事件…' : 'SSE 重连中…'}
          </span>
        </button>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-label={expanded ? '收起实时日志' : '展开实时日志'}
            className="p-0.5 rounded hover-soft"
            style={{ color: 'var(--ink-3)' }}
          >
            {expanded ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="隐藏实时日志条"
            className="p-0.5 rounded hover-soft"
            style={{ color: 'var(--ink-3)' }}
          >
            <X size={13} />
          </button>
        </div>
      </div>
    </div>
  );
};
