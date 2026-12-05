import React, { useEffect, useState } from 'react';
import { pegasApi } from '../../api/client.js';
import { collectCumulativeFiles, type CumulativeFileItem } from './turn-aggregator.js';

export interface CumulativeFilesDrawerProps {
  files: CumulativeFileItem[];
  taskId?: string;
  revision?: string;
  onClose: () => void;
}

export const CumulativeFilesDrawer: React.FC<CumulativeFilesDrawerProps> = ({ files, taskId, revision, onClose }) => {
  const [result, setResult] = useState<CumulativeFileItem[] | 'failed' | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!taskId) return;
    const controller = new AbortController();
    void pegasApi.getTaskChanges(taskId, controller.signal)
      .then(({ artifacts }) => {
        if (!controller.signal.aborted) setResult(collectCumulativeFiles(artifacts));
      })
      .catch(() => { if (!controller.signal.aborted) setResult('failed'); });
    return () => controller.abort();
  }, [taskId, revision, attempt]);
  const shownFiles = taskId ? result : files;
  return (
    <div
      className="shrink-0 border-b px-4 sm:px-6 py-3 max-h-56 overflow-y-auto clean-scroll"
      role="region"
      aria-label="累计改动"
      style={{ borderColor: 'var(--border)', background: 'var(--bg-soft)' }}
    >
      <div className="max-w-[740px] mx-auto space-y-2">
        <div className="flex items-center justify-between t-xs" style={{ color: 'var(--ink-3)' }}>
          <span>按各轮捕获的产物与 Diff 汇总（非 Git 分支实时净差）</span>
          <button type="button" onClick={onClose} className="hover:underline">收起</button>
        </div>
        {!shownFiles ? (
          <p role="status" className="t-xs">正在加载累计改动…</p>
        ) : shownFiles === 'failed' ? (
          <div className="flex items-center gap-2 t-xs">
            <span role="status">暂时无法加载累计改动。</span>
            <button type="button" className="btn-sec px-2 py-1" onClick={() => {
              setResult(null);
              setAttempt((value) => value + 1);
            }}>重试累计改动</button>
          </div>
        ) : shownFiles.length === 0 ? (
          <div className="t-xs py-1" style={{ color: 'var(--ink-3)' }}>暂无记录到的文件改动或产物。</div>
        ) : (
          <div className="space-y-1">
            {shownFiles.map((f) => (
              <div
                key={JSON.stringify([f.workspace, f.path])}
                className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[8px] t-xs t-mono"
                style={{ background: 'var(--bg-surface)', color: 'var(--ink)' }}
              >
                <span className="truncate">{f.path}</span>
                <span className="flex items-center gap-2 shrink-0 t-num" style={{ color: 'var(--ink-3)' }}>
                  {f.add > 0 && <span style={{ color: 'var(--ok)' }}>+{f.add}</span>}
                  {f.del > 0 && <span style={{ color: 'var(--danger)' }}>-{f.del}</span>}
                  {f.branch && <span>{f.branch}</span>}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
