import React, { useEffect, useState } from 'react';
import { pegasApi } from '../../api/client.js';
import { StudioDialog } from './StudioDialog.js';

export function DeliveryActions({ taskId, runId }: { taskId: string; runId: string }) {
  const [scope, setScope] = useState<Awaited<ReturnType<typeof pegasApi.deliveryScope>>>();
  const [intent, setIntent] = useState<'undo' | 'pr'>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [url, setUrl] = useState('');
  useEffect(() => {
    const stop = new AbortController();
    pegasApi.deliveryScope(taskId, runId, stop.signal).then(setScope).catch(e => {
      if (!stop.signal.aborted) setNotice(e.message);
    });
    return () => stop.abort();
  }, [taskId, runId]);
  async function act(action: 'undo' | 'pr' | 'editor') {
    if (!scope || busy) return;
    setBusy(true);
    setNotice('');
    try {
      const result = await pegasApi.actOnDelivery(taskId, runId, action, scope.digest);
      if (action === 'undo') { setScope({ ...scope, undone: true }); setNotice('本轮改动已撤销。'); }
      if (action === 'editor') setNotice('已请求编辑器打开工作区。');
      if (result.url) setUrl(result.url);
      setIntent(undefined);
    } catch (e) { setIntent(undefined); setNotice(e instanceof Error ? e.message : '操作未完成。'); }
    finally { setBusy(false); }
  }
  return <div className="px-4 pb-2 t-xs space-y-2">
    {scope && <div className="flex flex-wrap gap-3">
      <button disabled={busy} onClick={() => void act('editor')}>编辑器打开</button>
      <button disabled={busy || !scope.writable || scope.undone} onClick={() => setIntent('undo')}>{scope.undone ? '已撤销' : '撤销改动'}</button>
      {url ? <a target="_blank" rel="noreferrer" href={url}>查看 PR</a>
        : <button disabled={busy || !scope.writable || !scope.canPublish || scope.undone} title={scope.target ?? '需要 GitHub origin 和目标分支'} onClick={() => setIntent('pr')}>创建 PR</button>}
    </div>}
    {notice && <p role="status">{notice}</p>}
    <StudioDialog open={Boolean(intent)} onClose={() => { if (!busy) setIntent(undefined); }} ariaLabel="确认交付操作">
      <div className="p-4 space-y-3 overflow-auto">
        <h2>{intent === 'undo' ? '确认撤销本轮改动' : '将以下改动发布为草稿 PR'}</h2>
        {intent === 'undo' && <p>将还原工作区文件，保留 Git 提交和暂存记录。</p>}
        <p>Run {runId}</p>
        {intent === 'pr' && <p>{scope?.target}</p>}
        <ul>{scope?.paths.map(p => <li key={p}><code>{p}</code></li>)}</ul>
        <div className="flex gap-3"><button autoFocus disabled={busy} onClick={() => setIntent(undefined)}>取消</button>
          <button disabled={busy} onClick={() => intent && void act(intent)}>{intent === 'undo' ? '确认撤销' : '确认创建 PR'}</button></div>
      </div>
    </StudioDialog>
  </div>;
}
