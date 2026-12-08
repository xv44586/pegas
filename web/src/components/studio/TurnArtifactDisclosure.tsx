import { DeliveryActions } from './DeliveryActions.js';
import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, FileCode2, FileDiff } from 'lucide-react';
import { StudioDialog } from './StudioDialog.js';
import { ApiError, pegasApi, type TaskArtifactDiffPayload, type TaskArtifactPayload } from '../../api/client.js';

export interface TurnArtifactDisclosureProps {
  taskId?: string;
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

interface ArtifactFilesProps {
  taskId?: string;
  artifact: TaskArtifactPayload;
  openFirst: boolean;
  openKeys: Record<string, boolean>;
  toggleKey: (key: string, wasOpen: boolean) => void;
}

function DeferredArtifactFiles({ taskId, artifact, ...props }: ArtifactFilesProps & { taskId: string }) {
  const { id, createdAt } = artifact;
  const [attempt, setAttempt] = useState(0);
  const [preview, setPreview] = useState<{ revision: string; diff: TaskArtifactDiffPayload } | null>(null);
  const [failure, setFailure] = useState<{ revision: string; missing: boolean } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void pegasApi.getTaskDiff(taskId, id, controller.signal)
      .then((reply) => {
        if (controller.signal.aborted) return;
        if (reply.id !== id) throw new Error('Unexpected artifact ID.');
        setPreview({ revision: createdAt, diff: reply.diff });
        setFailure(null);
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setFailure({ revision: createdAt, missing: error instanceof ApiError && error.status === 404 });
        }
      });
    return () => controller.abort();
  }, [taskId, id, createdAt, attempt]);

  const currentFailure = failure?.revision === createdAt ? failure : null;
  const status = currentFailure?.missing ? '该产物的 Diff 预览已不可用。'
    : currentFailure ? '暂时无法加载 Diff。' : preview ? '正在更新 Diff…' : '正在加载 Diff…';
  return (
    <>
      {preview && <ArtifactFiles {...props} taskId={taskId} artifact={{ ...artifact, diff: preview.diff }} />}
      {preview?.revision !== createdAt && (
        <div className="space-y-1 px-3 py-2 t-xs">
          <p role="status">{status}{preview && currentFailure ? '当前显示上一份快照。' : ''}</p>
          {currentFailure && !currentFailure.missing && <button type="button" className="btn-sec px-2 py-1" onClick={() => {
            setFailure(null);
            setAttempt((value) => value + 1);
          }}>重试 Diff</button>}
        </div>
      )}
    </>
  );
}

function ArtifactFiles({ taskId, artifact: art, openFirst, openKeys, toggleKey }: ArtifactFilesProps) {
  const [wideKey, setWideKey] = useState<string | null>(null);
  const diffFiles = art.kind === 'diff' ? art.diff?.files : undefined;
  const ownedSnapshot = art.diff?.ownedSnapshot;
  const fileEntries = diffFiles?.length
    ? diffFiles.map((file) => ({
      key: `${art.id}:${file.path}`,
      label: file.path,
      add: file.add,
      del: file.del,
      meta: ownedSnapshot ? undefined : art.diff?.branch || 'diff',
    }))
    : [{
      key: art.id,
      label: ownedSnapshot ? '工作区快照' : art.filePath || art.title,
      add: 0,
      del: 0,
      meta: ownedSnapshot ? undefined : art.kind,
    }];
  return (
    <>
      {art.diffDeferred && art.diff?.ownedSnapshot && art.diff.truncated && (
        <p className="m-0 px-3 py-1.5 t-xs" style={{ color: 'var(--ink-2)' }}>
          Diff 预览不完整，可在本地工作区查看其余改动。
        </p>
      )}
      {fileEntries.map((entry, index) => {
        const isOpen = openKeys[entry.key] ?? (openFirst && index === 0);
        const allLines = art.diff?.lines ?? [];
        const lines = isOpen && diffFiles?.length ? extractFileDiffLines(allLines, entry.label) : allLines;
        const visibleLines = lines?.slice(0, MAX_VISIBLE_DIFF_LINES) ?? null;
        const truncatedCount = Math.max(0, (lines?.length ?? 0) - MAX_VISIBLE_DIFF_LINES);
        const wideLines = wideKey === entry.key && diffFiles?.length ? extractFileDiffLines(allLines, entry.label) : allLines;
        return (
          <div key={entry.key}>
            <button
              type="button"
              aria-expanded={isOpen}
              onClick={() => toggleKey(entry.key, isOpen)}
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
                {entry.meta && <span>{entry.meta}</span>}
                {isOpen ? <ChevronDown size={12} strokeWidth={1.7} /> : <ChevronRight size={12} strokeWidth={1.7} />}
              </span>
            </button>
            {wideKey === entry.key && <StudioDialog open sidePanel onClose={() => setWideKey(null)} ariaLabel={'Diff 预览 · ' + entry.label}>
              <header className="flex justify-between gap-3 p-4"><h2 className="break-all">{entry.label}</h2>
                <form method="dialog"><button type="submit" autoFocus>关闭预览</button></form>
              </header>
              {taskId && art.runId && <DeliveryActions key={art.runId} taskId={taskId} runId={art.runId} />}
              <div className="overflow-auto px-4 pb-4">
                {art.diff?.truncated && <p>补丁预览已截断</p>}
                <pre className="t-xs t-mono">{wideLines?.length ? wideLines.join('\n') : '该文件暂无可显示的补丁。'}</pre>
              </div>
            </StudioDialog>}
            {isOpen && (
              <div
                className="py-2 px-3 t-xs t-mono overflow-x-auto max-h-64 overflow-y-auto clean-scroll border-t space-y-0.5"
                style={{ background: 'var(--code-bg)', color: 'var(--code-fg)', borderColor: 'var(--border)' }}
              >
                {art.kind === 'diff' && <button type="button" className="underline" onClick={() => setWideKey(entry.key)}>宽幅预览</button>}
                {visibleLines === null ? (
                  <div style={{ color: 'var(--warn)' }}>
                    该文件的补丁预览不可用{art.diff?.truncated ? '（超出前 400 行预览截断范围）' : ''}，请前往完整档案或本地分支查看净改动。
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
                        … 已截断其余 {truncatedCount} 行（共 {lines?.length} 行）
                      </div>
                    )}
                  </>
                ) : (
                  <div style={{ color: 'var(--ink-3)' }}>
                    {ownedSnapshot ? '当前快照没有可显示的补丁。' : `产物路径：${entry.label}`}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </>
  );
}

export const TurnArtifactDisclosure: React.FC<TurnArtifactDisclosureProps> = ({ taskId, artifacts, diffLabel }) => {
  const [listOpen, setListOpen] = useState(false);
  const [openKeys, setOpenKeys] = useState<Record<string, boolean>>({});

  if (artifacts.length === 0) return null;

  const toggleKey = (key: string, wasOpen: boolean) => {
    setOpenKeys((prev) => ({ ...prev, [key]: !wasOpen }));
  };
  const hasDeferred = artifacts.some((artifact) => artifact.diffDeferred && !artifact.diff);
  const previewLabels = artifacts.flatMap((artifact) => {
    if (artifact.diff?.files.length) return artifact.diff.files.map((file) => file.path);
    if (artifact.diff?.ownedSnapshot) return ['工作区快照'];
    if (artifact.diffDeferred && !artifact.diff) return [];
    return [artifact.filePath || artifact.title];
  });
  const hasIncompleteSnapshot = artifacts.some((artifact) => artifact.diff?.ownedSnapshot && artifact.diff.truncated);
  const previewNames = previewLabels.slice(0, 3).map((label) => label.split('/').pop() || label).join(' · ');

  return (
    <div className="rounded-[12px] border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
      {/* L0: Collapsed summary row */}
      <button
        type="button"
        onClick={() => setListOpen((open) => !open)}
        className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left t-xs hover-soft tr-fast"
        style={{ background: 'var(--bg-soft)' }}
        aria-expanded={listOpen}
      >
        <span className="flex items-center gap-1.5 min-w-0">
          <FileDiff size={13} strokeWidth={1.7} style={{ color: 'var(--brand)' }} className="shrink-0" />
          <span className="font-semibold shrink-0" style={{ color: 'var(--ink)' }}>
            {diffLabel ?? (hasDeferred ? '查看改动与产物' : `${previewLabels.length} 项改动与产物`)}
          </span>
          {previewNames && <span className="truncate t-mono" style={{ color: 'var(--ink-3)' }}>{previewNames}</span>}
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

      {listOpen && (
        <div className="divide-y border-t" style={{ borderColor: 'var(--border)', background: 'var(--bg-surface)' }}>
          {artifacts.map((artifact, index) => {
            const props = {
              artifact,
              openFirst: Boolean(diffLabel) && index === 0,
              openKeys,
              toggleKey,
            };
            const key = JSON.stringify([taskId, artifact.id]);
            return artifact.diffDeferred && !artifact.diff && taskId
              ? <DeferredArtifactFiles key={key} taskId={taskId} {...props} />
              : <ArtifactFiles key={key} taskId={taskId} {...props} />;
          })}
        </div>
      )}
    </div>
  );
};
