import React, { useEffect, useRef, useState } from 'react';
import { FolderOpen, X } from 'lucide-react';

export interface ComposerDirectoryPillProps {
  workspaceDir: string | null;
  onChange: (dir: string | null) => void;
}

function shortDirName(path: string): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  return parts.at(-1) ?? path;
}

export const ComposerDirectoryPill: React.FC<ComposerDirectoryPillProps> = ({ workspaceDir, onChange }) => {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState(workspaceDir ?? '');
  const popRef = useRef<HTMLDivElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setInput(workspaceDir ?? '');
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (popRef.current?.contains(target) || btnRef.current?.contains(target))) return;
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, workspaceDir]);

  const apply = () => {
    const trimmed = input.trim();
    onChange(trimmed || null);
    setOpen(false);
  };

  return (
    <div className="relative inline-flex items-center">
      <div className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full studio-well t-xs tr-fast max-w-[190px]">
        <button
          ref={btnRef}
          type="button"
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
          title={workspaceDir ? `临时目录：${workspaceDir}（非 Git 目录写入将走审批与写前快照）` : '为本次任务授权一个临时本地目录（无需登记为长期项目）'}
          className="inline-flex items-center gap-1 min-w-0 cursor-pointer"
          style={{ color: workspaceDir ? 'var(--ink)' : 'var(--ink-2)' }}
        >
          <FolderOpen size={12} style={{ color: workspaceDir ? 'var(--brand)' : 'var(--ink-3)' }} className="shrink-0" />
          <span className="truncate font-medium">{workspaceDir ? `目录：${shortDirName(workspaceDir)}` : '临时目录'}</span>
        </button>
        {workspaceDir && (
          <button
            type="button"
            onClick={() => onChange(null)}
            aria-label="清除临时目录"
            className="p-0.5 rounded-full hover-soft shrink-0"
            style={{ color: 'var(--ink-3)' }}
          >
            <X size={11} />
          </button>
        )}
      </div>

      {open && (
        <div
          ref={popRef}
          className="absolute left-0 bottom-full mb-2 w-80 max-w-[85vw] studio-popover p-3 z-40 space-y-2"
        >
          <div className="t-xs font-medium" style={{ color: 'var(--ink)' }}>
            临时授权本地目录
          </div>
          <p className="t-xs" style={{ color: 'var(--ink-3)' }}>
            输入本机目录路径（如 <code className="t-mono">~/Desktop/reports</code>）。非 Git 目录只读直通，修改或删除文件需人工审批并自动备份快照。
          </p>
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              autoFocus
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.stopPropagation();
                  apply();
                }
              }}
              placeholder="~/Desktop/your-folder"
              className="flex-1 min-w-0 px-2.5 py-1.5 rounded-[8px] t-xs t-mono studio-well outline-none"
              style={{ color: 'var(--ink)' }}
            />
            <button
              type="button"
              onClick={apply}
              className="px-2.5 py-1.5 rounded-[8px] btn-ink t-xs font-medium shrink-0"
            >
              确定
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
