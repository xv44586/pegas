import React from 'react';
import type { TaskDetailPayload } from '../../api/client.js';
import { ContextInspector } from '../ContextInspector.js';
import { ExternalWriteReceiptDisclosure } from './CurrentRunResult.js';

export const ArchiveAuditView: React.FC<{ detail: TaskDetailPayload | null }> = ({ detail }) => (
  <div className="space-y-4">
    <ContextInspector snapshot={detail?.contextSnapshot} audit={detail?.audit ?? []} />
    <div className="space-y-2">
      <div className="t-sm font-semibold" style={{ color: 'var(--ink-2)' }}>多轮 Run 历史（{detail?.runs.length ?? 0}）</div>
      {(detail?.runs ?? []).map((r) => (
        <div key={r.id} className="studio-well p-3 space-y-1 t-sm">
          <div className="flex items-center justify-between gap-2 t-mono">
            <span style={{ color: 'var(--ink)' }}>{r.id} · {r.executorId}</span>
            <span style={{ color: r.status === 'failed' ? 'var(--danger)' : 'var(--ok)' }}>{r.status}</span>
          </div>
          {r.summary && <div style={{ color: 'var(--ink-2)' }}>{r.summary}</div>}
          {r.errorMessage && <div className="t-mono" style={{ color: 'var(--danger)' }}>{r.errorMessage}</div>}
        </div>
      ))}
    </div>
    <div className="space-y-2">
      <div className="t-sm font-semibold" style={{ color: 'var(--ink-2)' }}>审计日志（{detail?.audit.length ?? 0}）</div>
      {(detail?.audit ?? []).map((a) => {
        const receipt = a.externalWriteReceipt ?? (a.entryType === 'mcp_write_applied' && detail?.externalWriteReceipt?.runId === a.runId
          ? detail.externalWriteReceipt : undefined);
        return (
          <div key={a.id} className="studio-well px-3 py-2 space-y-1">
            <div className="flex items-center justify-between gap-2 t-xs t-mono">
              <span className="truncate" style={{ color: 'var(--ink-2)' }}>[{a.entryType}] {a.summary}</span>
              <span className="shrink-0" style={{ color: 'var(--ink-3)' }}>{a.createdAt.slice(11, 19)}</span>
            </div>
            {receipt && <ExternalWriteReceiptDisclosure receipt={receipt} />}
          </div>
        );
      })}
    </div>
  </div>
);
