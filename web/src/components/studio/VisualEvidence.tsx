import React, { useState } from 'react';
import { Maximize2, Play, X, FileCode2, GitCompare, Film, Workflow, FileDiff } from 'lucide-react';
import { StudioDialog } from './StudioDialog.js';

export type VisualEvidenceItem =
  | { id: string; kind: 'diff'; title: string; filePath?: string; lines: string[] }
  | { id: string; kind: 'screenshot'; title: string; beforeUrl?: string; afterUrl?: string; caption?: string }
  | { id: string; kind: 'video'; title: string; videoUrl?: string; durationLabel?: string; summary?: string }
  | { id: string; kind: 'diagram'; title: string; nodes?: Array<{ label: string; state?: 'done' | 'decision' | 'next' }> }
  | { id: string; kind: 'doc_diff'; title: string; segments: Array<{ type: 'same' | 'del' | 'add'; text: string }> };

export interface VisualEvidenceProps {
  item: VisualEvidenceItem;
  compact?: boolean;
}

export const VisualEvidence: React.FC<VisualEvidenceProps> = ({ item, compact = false }) => {
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [docMode, setDocMode] = useState<'diff' | 'clean'>('diff');

  const renderInner = (expanded: boolean) => {
    if (item.kind === 'diff') {
      const visible = expanded ? item.lines : item.lines.slice(0, compact ? 5 : 10);
      return (
        <div className="rounded-[12px] overflow-hidden border" style={{ borderColor: 'var(--border)', background: 'var(--bg-surface)' }}>
          {item.filePath && (
            <div className="px-3 py-1.5 t-sm t-mono border-b flex items-center gap-2" style={{ borderColor: 'var(--border)', color: 'var(--ink-2)', background: 'var(--bg-soft)' }}>
              <FileCode2 size={14} strokeWidth={1.6} />
              <span className="truncate">{item.filePath}</span>
            </div>
          )}
          <div className="p-2.5 t-mono t-sm space-y-0.5 overflow-x-auto">
            {visible.map((line, i) => {
              const isAdd = line.startsWith('+');
              const isDel = line.startsWith('-');
              return (
                <div
                  key={i}
                  className="px-2 py-0.5 rounded-[6px] whitespace-pre"
                  style={{
                    background: isAdd ? 'var(--diff-add-bg)' : isDel ? 'var(--diff-del-bg)' : 'transparent',
                    color: isAdd ? 'var(--diff-add-fg)' : isDel ? 'var(--diff-del-fg)' : 'var(--ink-2)',
                  }}
                >
                  {line}
                </div>
              );
            })}
          </div>
        </div>
      );
    }

    if (item.kind === 'screenshot') {
      return (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {([
            ['改前', item.beforeUrl],
            ['改后', item.afterUrl],
          ] as const).map(([lbl, url]) => (
            <div key={lbl} className="studio-well p-2.5 space-y-1.5">
              <div className="flex items-center justify-between t-sm" style={{ color: 'var(--ink-3)' }}>
                <span className="inline-flex items-center gap-1.5"><GitCompare size={13} strokeWidth={1.6} />{lbl}</span>
              </div>
              {url ? (
                <img src={url} alt={`${item.title} ${lbl}`} className={`w-full rounded-[10px] object-cover ${expanded ? 'max-h-[60vh]' : 'max-h-36'}`} />
              ) : (
                <div className="h-24 rounded-[10px] flex items-center justify-center t-sm" style={{ background: 'var(--bg-surface)', color: 'var(--ink-3)' }}>
                  {item.caption ?? `${lbl}视觉快照`}
                </div>
              )}
            </div>
          ))}
        </div>
      );
    }

    if (item.kind === 'video') {
      return (
        <div className="studio-well p-3 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <span className="w-10 h-10 rounded-full btn-brand flex items-center justify-center shrink-0">
              <Play size={16} strokeWidth={1.8} />
            </span>
            <div className="min-w-0">
              <div className="t-sm font-semibold truncate flex items-center gap-1.5" style={{ color: 'var(--ink)' }}>
                <Film size={14} strokeWidth={1.6} />
                <span>{item.title}</span>
              </div>
              <div className="t-sm truncate t-num" style={{ color: 'var(--ink-3)' }}>
                {item.durationLabel ?? '交互录屏'} {item.summary ? `· ${item.summary}` : ''}
              </div>
            </div>
          </div>
          {expanded && item.videoUrl && (
            <video src={item.videoUrl} controls className="w-full max-h-[55vh] rounded-[12px] mt-2" />
          )}
        </div>
      );
    }

    if (item.kind === 'diagram') {
      const nodes = item.nodes ?? [
        { label: '定位问题', state: 'done' as const },
        { label: '待决策参数', state: 'decision' as const },
        { label: '回归验证', state: 'next' as const },
      ];
      const w = Math.max(460, nodes.length * 164);
      return (
        <div className="studio-well p-3 overflow-x-auto">
          <svg viewBox={`0 0 ${w} 74`} className="w-full min-w-[420px] h-[74px]" role="img" aria-label={item.title}>
            {nodes.map((n, idx) => {
              const x = 14 + idx * 160;
              const stroke = n.state === 'decision' ? 'var(--warn)' : n.state === 'done' ? 'var(--ok)' : 'var(--border-strong)';
              const dash = n.state === 'decision' ? '5 4' : undefined;
              return (
                <g key={n.label}>
                  {idx > 0 && (
                    <path
                      d={`M ${x - 28} 37 L ${x - 4} 37`}
                      fill="none"
                      stroke="var(--border-strong)"
                      strokeWidth="1.6"
                      strokeLinecap="round"
                    />
                  )}
                  <rect
                    x={x}
                    y={14}
                    width={132}
                    height={46}
                    rx={12}
                    fill="var(--bg-surface)"
                    stroke={stroke}
                    strokeWidth={n.state === 'decision' ? 1.8 : 1.3}
                    strokeDasharray={dash}
                  />
                  <text x={x + 66} y={42} textAnchor="middle" fill="var(--ink)" fontSize="13" fontWeight="500">
                    {n.label}
                  </text>
                </g>
              );
            })}
          </svg>
        </div>
      );
    }

    return (
      <div className="studio-well p-3.5 space-y-2">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 t-sm font-medium" style={{ color: 'var(--ink-2)' }}>
            <FileDiff size={14} strokeWidth={1.6} />
            {item.title}
          </span>
          <div className="inline-flex rounded-full p-0.5" style={{ background: 'var(--bg-surface)', boxShadow: 'var(--shadow-btn-secondary)' }}>
            {([['diff', '修订高亮'], ['clean', '纯净成稿']] as const).map(([m, lbl]) => (
              <button
                key={m}
                type="button"
                onClick={() => setDocMode(m)}
                className="px-2.5 py-0.5 rounded-full t-sm tr-fast"
                style={{
                  background: docMode === m ? 'var(--bg-soft)' : 'transparent',
                  color: docMode === m ? 'var(--ink)' : 'var(--ink-3)',
                  fontWeight: docMode === m ? 500 : 400,
                }}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>
        <p className="t-body m-0" style={{ color: 'var(--ink)' }}>
          {item.segments.map((seg, i) => {
            if (docMode === 'clean' && seg.type === 'del') return null;
            if (docMode === 'diff' && seg.type === 'del') {
              return <del key={i} className="px-1 rounded" style={{ background: 'var(--diff-del-bg)', color: 'var(--diff-del-fg)' }}>{seg.text}</del>;
            }
            if (docMode === 'diff' && seg.type === 'add') {
              return <ins key={i} className="px-1 rounded no-underline" style={{ background: 'var(--diff-add-bg)', color: 'var(--diff-add-fg)' }}>{seg.text}</ins>;
            }
            return <span key={i}>{seg.text}</span>;
          })}
        </p>
      </div>
    );
  };

  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="t-sm font-medium inline-flex items-center gap-1.5" style={{ color: 'var(--ink-2)' }}>
          {item.kind === 'diagram' && <Workflow size={14} strokeWidth={1.6} />}
          <span>{item.title}</span>
        </span>
        <button
          type="button"
          onClick={() => setLightboxOpen(true)}
          className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full t-sm hover-soft tr-fast"
          style={{ color: 'var(--ink-3)' }}
        >
          <Maximize2 size={13} strokeWidth={1.6} />
          <span>放大</span>
        </button>
      </div>
      {renderInner(false)}

      <StudioDialog open={lightboxOpen} onClose={() => setLightboxOpen(false)} ariaLabel={`视觉证据预览：${item.title}`}>
        <div className="px-5 py-3.5 border-b flex items-center justify-between gap-3" style={{ borderColor: 'var(--border)' }}>
          <span className="t-body font-semibold" style={{ color: 'var(--ink)' }}>{item.title}</span>
          <button type="button" onClick={() => setLightboxOpen(false)} className="p-1.5 rounded-full hover-soft tr-fast" aria-label="关闭预览">
            <X size={16} strokeWidth={1.6} />
          </button>
        </div>
        <div className="p-5 overflow-y-auto clean-scroll">{renderInner(true)}</div>
      </StudioDialog>
    </div>
  );
};
