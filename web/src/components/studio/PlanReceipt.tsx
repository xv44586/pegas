import React, { useState } from 'react';
import { pegasApi } from '../../api/client.js';
export function PlanReceipt({ task, run, digest, markdown, current, onRefresh }: {
  task: string; run: string; digest: string; markdown: string; current: boolean; onRefresh: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [started, setStarted] = useState(false);
  const [error, setError] = useState('');
  async function execute() {
    if (busy || started) return;
    setBusy(true); setError('');
    try { await pegasApi.implementPlan(task, run, digest); setStarted(true); onRefresh(); }
    catch (e) { setError(e instanceof Error ? e.message : '启动实施失败。'); }
    finally { setBusy(false); }
  }
  return <section className="p-2 space-y-2" aria-label="实施方案">
    <div className="flex gap-3"><button aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>{expanded ? '收起方案' : '方案详情'}</button>
      {current && <button className="btn-brand px-2" disabled={busy || started} onClick={() => void execute()}>按此方案执行</button>}</div>
    {expanded && <div className="whitespace-pre-wrap">{markdown}</div>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
