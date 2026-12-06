import React, { useEffect, useRef, useState } from 'react';
import { Copy, Check, Globe } from 'lucide-react';
import type { ActivityToolEntry } from './run-activity-grouping.js';

const ScrollableFadePre: React.FC<{ text: string }> = ({ text }) => {
  const preRef = useRef<HTMLPreElement | null>(null);
  const [fades, setFades] = useState({ top: false, bottom: false });

  const syncFades = () => {
    const el = preRef.current;
    if (!el) return;
    setFades({
      top: el.scrollTop > 4,
      bottom: el.scrollHeight - el.clientHeight - el.scrollTop > 4,
    });
  };

  useEffect(() => {
    syncFades();
  }, [text]);

  return (
    <div className="scroll-fade-wrap px-3.5 pt-1 pb-1.5" data-top-fade={String(fades.top)} data-bottom-fade={String(fades.bottom)}>
      <div className="scroll-fade-top" />
      <pre
        ref={preRef}
        onScroll={syncFades}
        className="scroll-fade-box t-mono t-sm leading-5 whitespace-pre-wrap break-words m-0 py-1 clean-scroll"
        style={{ color: 'var(--ink-2)' }}
      >
        {text}
      </pre>
      <div className="scroll-fade-bottom" />
    </div>
  );
};

export const ShellToolCard: React.FC<{ tool: ActivityToolEntry }> = ({ tool }) => {
  const [cmdExpanded, setCmdExpanded] = useState(false);
  const [copied, setCopied] = useState(false);
  const command = tool.argsPreview || tool.toolName;

  const copyCommand = () => {
    if (!navigator.clipboard) return;
    void navigator.clipboard.writeText(command).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div
      className="mt-1.5 mb-1 rounded-[12px] border overflow-hidden"
      style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
    >
      <div className="px-3.5 pt-2 pb-1 flex items-center justify-between t-sm" style={{ color: 'var(--ink-3)' }}>
        <span className="font-medium">Shell</span>
        <button
          type="button"
          onClick={copyCommand}
          className="p-1 rounded hover-soft tr-fast"
          style={{ color: 'var(--ink-3)' }}
          title="复制命令"
          aria-label="复制命令"
        >
          {copied ? <Check size={13} strokeWidth={1.8} style={{ color: 'var(--ok)' }} /> : <Copy size={13} strokeWidth={1.6} />}
        </button>
      </div>
      <button
        type="button"
        onClick={() => setCmdExpanded((v) => !v)}
        className="w-full text-left px-3.5 py-1.5 t-mono t-sm hover-soft tr-fast"
        style={{ color: 'var(--ink)' }}
        title={cmdExpanded ? '点击收起命令' : '点击展开完整命令'}
      >
        <div className={cmdExpanded ? 'whitespace-pre-wrap break-all' : 'cmd-clamp-2 break-all'}>
          $ {command}
        </div>
      </button>
      {tool.outputPreview && <ScrollableFadePre text={tool.outputPreview} />}
      <div
        className="px-3.5 pb-2 pt-0.5 flex justify-end t-sm font-medium"
        style={{ color: tool.status === 'error' ? 'var(--danger)' : tool.status === 'running' ? 'var(--brand)' : 'var(--ok)' }}
      >
        {tool.status === 'error' ? '✗ 失败' : tool.status === 'running' ? '执行中…' : '✓ 成功'}
      </div>
    </div>
  );
};

function extractSearchPills(text: string): Array<{ host: string; label: string; url?: string }> {
  const urlMatches = text.match(/https?:\/\/[^\s)>"']+/g) ?? [];
  const seen = new Set<string>();
  const pills: Array<{ host: string; label: string; url?: string }> = [];
  for (const raw of urlMatches) {
    if (seen.has(raw) || pills.length >= 16) continue;
    seen.add(raw);
    try {
      const u = new URL(raw);
      const path = u.pathname === '/' ? '' : u.pathname;
      pills.push({ host: u.hostname.replace(/^www\./, ''), label: `${u.hostname.replace(/^www\./, '')}${path}`.slice(0, 34), url: raw });
    } catch {
      pills.push({ host: 'web', label: raw.slice(0, 34) });
    }
  }
  return pills;
}

export const SearchToolCard: React.FC<{ tool: ActivityToolEntry }> = ({ tool }) => {
  const pills = extractSearchPills(`${tool.argsPreview}\n${tool.outputPreview ?? ''}`);
  if (pills.length > 0) {
    return (
      <div className="mt-1.5 mb-1 flex flex-wrap gap-1.5">
        {pills.map((pill, idx) => (
          <a
            key={`${pill.label}-${idx}`}
            href={pill.url}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border t-sm max-w-[220px] hover-soft tr-fast"
            style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)', color: 'var(--ink)' }}
          >
            <Globe size={12} strokeWidth={1.6} className="shrink-0" style={{ color: 'var(--ink-3)' }} />
            <span className="truncate">{pill.label}</span>
          </a>
        ))}
      </div>
    );
  }
  return <GenericToolCard tool={tool} />;
};

export const EditToolCard: React.FC<{ tool: ActivityToolEntry }> = ({ tool }) => {
  const lines = (tool.outputPreview ?? '').split('\n').filter(Boolean);
  return (
    <div
      className="mt-1.5 mb-1 rounded-[12px] border overflow-hidden"
      style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
    >
      <div className="px-3.5 py-2 border-b flex items-center justify-between gap-2 t-sm" style={{ borderColor: 'var(--border)' }}>
        <span className="t-mono truncate" style={{ color: 'var(--ink)' }}>{tool.argsPreview || tool.toolName}</span>
        <span className="shrink-0 font-medium" style={{ color: tool.status === 'error' ? 'var(--danger)' : 'var(--ok)' }}>
          {tool.status === 'error' ? '✗ 失败' : tool.status === 'running' ? '写入中…' : '✓ 已写入'}
        </span>
      </div>
      {lines.length > 0 && (
        <div className="px-3.5 py-2 t-mono t-sm space-y-0.5 max-h-52 overflow-y-auto clean-scroll">
          {lines.map((line, i) => {
            const color = line.startsWith('+') ? 'var(--ok)' : line.startsWith('-') ? 'var(--danger)' : 'var(--ink-2)';
            return <div key={i} className="whitespace-pre-wrap break-words" style={{ color }}>{line}</div>;
          })}
        </div>
      )}
    </div>
  );
};

export const GenericToolCard: React.FC<{ tool: ActivityToolEntry }> = ({ tool }) => (
  <div
    className="mt-1.5 mb-1 rounded-[12px] border overflow-hidden"
    style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
  >
    {tool.argsPreview && (
      <div className="px-3.5 pt-2 pb-1 t-mono t-sm break-all" style={{ color: 'var(--ink)' }}>
        {tool.argsPreview}
      </div>
    )}
    {tool.outputPreview ? (
      <ScrollableFadePre text={tool.outputPreview} />
    ) : (
      <div className="px-3.5 py-2 t-sm" style={{ color: 'var(--ink-3)' }}>
        {tool.resultSummary || (tool.status === 'running' ? '执行中…' : '已完成')}
      </div>
    )}
    <div
      className="px-3.5 pb-2 pt-0.5 flex justify-end t-sm font-medium"
      style={{ color: tool.status === 'error' ? 'var(--danger)' : tool.status === 'running' ? 'var(--brand)' : 'var(--ok)' }}
    >
      {tool.status === 'error' ? '✗ 失败' : tool.status === 'running' ? '执行中…' : '✓ 成功'}
    </div>
  </div>
);

export const ToolDetailCard: React.FC<{ tool: ActivityToolEntry }> = ({ tool }) => {
  if (tool.category === 'terminal' || tool.category === 'test' || tool.category === 'git') {
    return <ShellToolCard tool={tool} />;
  }
  if (tool.category === 'edit') {
    return <EditToolCard tool={tool} />;
  }
  if (/search|web_fetch|fetch/i.test(tool.toolName)) {
    return <SearchToolCard tool={tool} />;
  }
  return <GenericToolCard tool={tool} />;
};
