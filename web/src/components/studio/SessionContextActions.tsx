import React, { useState } from 'react';
import { pegasApi } from '../../api/client.js';
export function SessionContextActions({ task, run, high }: { task: string; run: string; high: boolean }) {
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [trace, setTrace] = useState('');
  async function act(copy: boolean) {
    if (busy) return;
    setBusy(true); setTrace(''); setNotice('');
    try {
      if (copy) {
        const text = JSON.stringify(await pegasApi.runTrace(task, run), null, 2);
        try { await navigator.clipboard.writeText(text); setNotice('已复制脱敏诊断 Trace。'); }
        catch { setTrace(text); setNotice('请选择并复制诊断文本。'); }
      } else {
        await pegasApi.compactContext(task, run);
        setNotice('已保存 progress.md。后续上下文从此检查点继续，Session 历史可回查。');
      }
    } catch (e) { setNotice(e instanceof Error ? e.message : '操作未完成。'); }
    finally { setBusy(false); }
  }
  return <section className="space-y-2 mb-3">
    {high && <p>上下文已达到压缩阈值。</p>}
    <div className="flex gap-3"><button disabled={busy} onClick={() => void act(false)}>压缩上下文</button>
      <button disabled={busy} onClick={() => void act(true)}>复制诊断 Trace</button></div>
    {notice && <p role="status">{notice}</p>}
    {trace && <textarea aria-label="脱敏诊断 Trace" readOnly value={trace} onFocus={e => e.currentTarget.select()} />}
  </section>;
}
