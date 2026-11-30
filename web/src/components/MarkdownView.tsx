import React from 'react';

function renderInline(text: string): React.ReactNode[] {
  const parts: React.ReactNode[] = [];
  const regex = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)]+\))/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIdx) parts.push(text.slice(lastIdx, match.index));
    const token = match[0];
    if (token.startsWith('`') && token.endsWith('`')) {
      parts.push(
        <code key={key++} className="px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-indigo-700 dark:text-indigo-300 font-mono text-[11px]">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      parts.push(<strong key={key++} className="font-semibold text-slate-900 dark:text-white">{token.slice(2, -2)}</strong>);
    } else {
      const lm = /^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/.exec(token);
      if (lm?.[1] && lm[2]) {
        parts.push(
          <a key={key++} href={lm[2]} target="_blank" rel="noreferrer" className="text-indigo-600 dark:text-indigo-400 underline hover:opacity-80">
            {lm[1]}
          </a>,
        );
      } else {
        parts.push(token);
      }
    }
    lastIdx = match.index + token.length;
  }
  if (lastIdx < text.length) parts.push(text.slice(lastIdx));
  return parts;
}

export const MarkdownView: React.FC<{ text: string }> = ({ text }) => {
  const blocks = text.split(/(```[\s\S]*?```)/g);

  return (
    <div className="space-y-2 text-xs leading-relaxed">
      {blocks.map((block, bi) => {
        if (block.startsWith('```') && block.endsWith('```')) {
          const inner = block.slice(3, -3);
          const nl = inner.indexOf('\n');
          const lang = nl >= 0 ? inner.slice(0, nl).trim() : '';
          const code = nl >= 0 ? inner.slice(nl + 1) : inner;
          return (
            <div key={bi} className="rounded-xl overflow-hidden border border-slate-800 bg-slate-950 text-slate-100">
              {lang && <div className="px-3 py-1 text-[10px] font-mono text-slate-400 border-b border-slate-800">{lang}</div>}
              <pre className="p-3 overflow-x-auto font-mono text-[11px] whitespace-pre">{code}</pre>
            </div>
          );
        }

        const lines = block.split(/\r?\n/);
        return (
          <div key={bi} className="space-y-1">
            {lines.map((line, li) => {
              const trimmed = line.trim();
              if (!trimmed) return <div key={li} className="h-1" />;
              if (trimmed.startsWith('### ')) {
                return <div key={li} className="font-semibold text-xs text-slate-900 dark:text-white pt-1">{renderInline(trimmed.slice(4))}</div>;
              }
              if (trimmed.startsWith('## ')) {
                return <div key={li} className="font-semibold text-sm text-slate-900 dark:text-white pt-1">{renderInline(trimmed.slice(3))}</div>;
              }
              if (trimmed.startsWith('# ')) {
                return <div key={li} className="font-bold text-sm text-slate-900 dark:text-white pt-1">{renderInline(trimmed.slice(2))}</div>;
              }
              if (trimmed.startsWith('> ')) {
                return <blockquote key={li} className="pl-3 border-l-2 border-indigo-400 text-slate-600 dark:text-slate-300 italic">{renderInline(trimmed.slice(2))}</blockquote>;
              }
              if (/^[-*]\s+/.test(trimmed)) {
                return (
                  <div key={li} className="flex gap-2 pl-1">
                    <span className="text-slate-400 select-none">•</span>
                    <span className="flex-1">{renderInline(trimmed.replace(/^[-*]\s+/, ''))}</span>
                  </div>
                );
              }
              const ol = /^(\d+)\.\s+(.*)$/.exec(trimmed);
              if (ol?.[1] && ol[2] !== undefined) {
                return (
                  <div key={li} className="flex gap-2 pl-1">
                    <span className="text-slate-400 font-mono select-none shrink-0">{ol[1]}.</span>
                    <span className="flex-1">{renderInline(ol[2])}</span>
                  </div>
                );
              }
              return <p key={li}>{renderInline(line)}</p>;
            })}
          </div>
        );
      })}
    </div>
  );
};
