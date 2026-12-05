import React, { useState } from 'react';
import { ChevronDown, ChevronRight, FileCode2, FileDiff } from 'lucide-react';
import type { TaskArtifactPayload } from '../../api/client.js';

export interface TurnArtifactDisclosureProps {
  artifacts: TaskArtifactPayload[];
  diffLabel?: string;
}

const MAX_VISIBLE_DIFF_LINES = 120;

/**
 * Extracts unified diff lines belonging to `filePath`.
 * When `lines` contains `diff --git` headers and `filePath` is absent (e.g. beyond the
 * backend's 400-line preview cap), returns `null` rather than misleadingly showing another file's diff.
 */
export function extractFileDiffLines(lines: string[], filePath: string): string[] | null {
  const hasGitHeaders = lines.some((l) => l.startsWith('diff --git '));
  if (!hasGitHeaders) return lines;

  const sections: Array<{ header: string; body: string[] }> = [];
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      sections.push({ header: line, body: [line] });
    } else if (sections.length > 0) {
      sections[sections.length - 1]!.body.push(line);
    }
  }
  const normalized = filePath.replace(/^\.?\//, '');
  const matched = sections.find(({ header, body }) => {
    const moved = body.find((line) => line.startsWith('rename to ') || line.startsWith('copy to '));
    if (moved) {
      const path = moved.slice(moved.indexOf(' to ') + 4);
      return path === normalized || path === `"${normalized}"`;
    }
    return header === `diff --git a/${normalized} b/${normalized}`
      || header === `diff --git "a/${normalized}" "b/${normalized}"`;
  });
  return matched ? matched.body : null;
}

export const TurnArtifactDisclosure: React.FC<TurnArtifactDisclosureProps> = ({ artifacts, diffLabel }) => {
  const [listOpen, setListOpen] = useState(false);
  const [openKeys, setOpenKeys] = useState<Record<string, boolean>>({});

  if (artifacts.length === 0) return null;

  const toggleKey = (key: string) => {
    setOpenKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const fileEntries = artifacts.flatMap((art) => {
    if (art.kind === 'diff' && art.diff?.files && art.diff.files.length > 0) {
      const allLines = art.diff.lines ?? [];
      return art.diff.files.map((file, idx) => ({
        key: `${art.id}:${idx}`,
        label: file.path,
        add: file.add,
        del: file.del,
        meta: art.diff?.branch || 'diff',
        truncatedArtifact: Boolean(art.diff?.truncated),
        lines: extractFileDiffLines(allLines, file.path),
      }));
    }
    return [{
      key: art.id,
      label: art.diff?.ownedSnapshot ? art.title : art.filePath || art.title,
      add: 0,
      del: 0,
      meta: art.kind,
      truncatedArtifact: Boolean(art.diff?.truncated),
      lines: art.diff?.lines ?? [],
    }];
  });

  const hasIncompleteSnapshot = artifacts.some((art) => art.diff?.ownedSnapshot && art.diff.truncated);
  const previewNames = fileEntries.slice(0, 3).map((f) => f.label.split('/').pop() || f.label).join(' · ');
  const toggleList = () => {
    if (!listOpen && diffLabel && fileEntries[0]) {
      setOpenKeys((prev) => ({ ...prev, [fileEntries[0]!.key]: true }));
    }
    setListOpen(!listOpen);
  };

  return (
    <div className="rounded-[12px] border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
      {/* L0: Collapsed summary row */}
      <button
        type="button"
        onClick={toggleList}
        className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left t-xs hover-soft tr-fast"
        style={{ background: 'var(--bg-soft)' }}
        aria-expanded={listOpen}
      >
        <span className="flex items-center gap-1.5 min-w-0">
          <FileDiff size={13} strokeWidth={1.7} style={{ color: 'var(--brand)' }} className="shrink-0" />
          <span className="font-semibold shrink-0" style={{ color: 'var(--ink)' }}>
            {diffLabel ?? `${fileEntries.length} 项改动与产物`}
          </span>
          <span className="truncate t-mono" style={{ color: 'var(--ink-3)' }}>{previewNames}</span>
        </span>
        <span className="inline-flex items-center gap-0.5 shrink-0 font-medium" style={{ color: 'var(--brand)' }}>
          {!diffLabel && <span>{listOpen ? '收起' : '展开文件'}</span>}
          {listOpen ? <ChevronDown size={13} strokeWidth={1.7} /> : <ChevronRight size={13} strokeWidth={1.7} />}
        </span>
      </button>
      {hasIncompleteSnapshot && (
        <p className="m-0 px-3 py-1.5 t-xs" style={{ color: 'var(--ink-2)' }}>
          Diff 预览不完整，可在本地工作区查看其余改动。
        </p>
      )}

      {/* L1: File list -> L2: Colorized per-file diff hunk */}
      {listOpen && (
        <div className="divide-y border-t" style={{ borderColor: 'var(--border)', background: 'var(--bg-surface)' }}>
          {fileEntries.map((entry) => {
            const isOpen = Boolean(openKeys[entry.key]);
            const visibleLines = entry.lines ? entry.lines.slice(0, MAX_VISIBLE_DIFF_LINES) : null;
            const truncatedCount = entry.lines ? Math.max(0, entry.lines.length - MAX_VISIBLE_DIFF_LINES) : 0;
            return (
              <div key={entry.key}>
                <button
                  type="button"
                  onClick={() => toggleKey(entry.key)}
                  className="w-full px-3 py-1.5 flex items-center justify-between gap-2 text-left t-xs t-mono hover-soft tr-fast"
                >
                  <span className="flex items-center gap-1.5 min-w-0">
                    <FileCode2 size={13} strokeWidth={1.6} style={{ color: 'var(--ink-3)' }} className="shrink-0" />
                    <span className="truncate" style={{ color: 'var(--ink)' }}>{entry.label}</span>
                  </span>
                  <span className="flex items-center gap-2 shrink-0" style={{ color: 'var(--ink-3)' }}>
                    {(entry.add > 0 || entry.del > 0) && (
                      <span className="inline-flex items-center gap-1 t-num">
                        {entry.add > 0 && <span style={{ color: 'var(--ok)' }}>+{entry.add}</span>}
                        {entry.del > 0 && <span style={{ color: 'var(--danger)' }}>-{entry.del}</span>}
                      </span>
                    )}
                    <span>{entry.meta}</span>
                    {isOpen ? <ChevronDown size={12} strokeWidth={1.7} /> : <ChevronRight size={12} strokeWidth={1.7} />}
                  </span>
                </button>
                {isOpen && (
                  <div
                    className="py-2 px-3 t-xs t-mono overflow-x-auto max-h-64 overflow-y-auto clean-scroll border-t space-y-0.5"
                    style={{ background: 'var(--code-bg)', color: 'var(--code-fg)', borderColor: 'var(--border)' }}
                  >
                    {visibleLines === null ? (
                      <div style={{ color: 'var(--warn)' }}>
                        该文件的补丁预览不可用{entry.truncatedArtifact ? '（超出前 400 行预览截断范围）' : ''}，请前往完整档案或本地分支查看净改动。
                      </div>
                    ) : visibleLines.length > 0 ? (
                      <>
                        {visibleLines.map((line, i) => {
                          const isAdd = line.startsWith('+');
                          const isDel = line.startsWith('-');
                          return (
                            <div
                              key={`${entry.key}:l:${i}`}
                              style={{
                                background: isAdd ? 'rgba(18,161,80,0.16)' : isDel ? 'rgba(229,72,77,0.16)' : 'transparent',
                                color: isAdd ? '#86EFAC' : isDel ? '#FCA5A5' : 'var(--code-fg)',
                              }}
                            >
                              {line}
                            </div>
                          );
                        })}
                        {truncatedCount > 0 && (
                          <div className="pt-1" style={{ color: 'var(--ink-3)' }}>
                            … 已截断其余 {truncatedCount} 行（共 {entry.lines!.length} 行）
                          </div>
                        )}
                      </>
                    ) : (
                      <div style={{ color: 'var(--ink-3)' }}>产物路径：{entry.label}</div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
