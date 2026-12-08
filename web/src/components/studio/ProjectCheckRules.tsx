import React, { useEffect, useRef, useState } from 'react';
import type { ProjectCheckRule, ProjectCheckRuleScope } from '@pegas/contracts';
import { pegasApi, type PendingApprovalItem } from '../../api/client.js';
import { StudioDialog } from './StudioDialog.js';

function RuleDetails({ scope }: { scope: ProjectCheckRuleScope }) {
  return <div className="space-y-2 t-sm">
    <p>项目 <code>{scope.projectId}</code></p>
    <p className="break-all">工作目录 <code>{scope.root}</code></p>
    <p>工具 <code>{scope.tool}</code> · 断网容器内运行</p>
    <ul className="space-y-3">{scope.checks.map((check, index) =>
      <li key={index} className="studio-well p-2">
        <div>{check.name} · {check.timeoutSeconds} 秒</div>
        <pre className="whitespace-pre-wrap break-all">{JSON.stringify(check.command)}</pre>
        <code className="break-all">{check.image}</code>
      </li>)}</ul>
  </div>;
}

export function RememberProjectCheck({ approval, onRefresh }: { approval: PendingApprovalItem; onRefresh: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inFlight = useRef(false);
  const scope = approval.ruleScope;
  if (!scope || !approval.payloadDigest || approval.approvalLockMissing || approval.taintSource) return null;
  const save = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      await pegasApi.resolveApproval(approval.id, 'approved', undefined, approval.payloadDigest, scope.digest);
      setOpen(false);
      onRefresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败，请重试。');
      onRefresh();
    } finally { inFlight.current = false; setBusy(false); }
  };
  return <>
    <button type="button" className="btn-sec px-2 py-1 t-xs" onClick={() => { setError(''); setOpen(true); }}>本项目始终允许…</button>
    <StudioDialog open={open} onClose={() => setOpen(false)} ariaLabel="确认项目检查规则" maxWidthClass="w-[min(560px,calc(100vw-24px))]">
      <div className="p-5 space-y-3 overflow-y-auto">
        <h2 className="font-semibold">确认项目检查规则</h2>
        <p className="t-sm">保存后批准本次检查。相同工作目录、镜像和参数再次匹配时可自动运行，可在设置的「通道与安全」撤销。</p>
        <RuleDetails scope={scope} />
        {error && <p role="alert">{error}</p>}
        <div className="flex justify-end gap-3">
          <button type="button" autoFocus disabled={busy} className="btn-sec px-3 py-1" onClick={() => setOpen(false)}>取消</button>
          <button type="button" disabled={busy} className="btn-brand px-3 py-1" onClick={() => void save()}>保存规则并批准本次</button>
        </div>
      </div>
    </StudioDialog>
  </>;
}

export function ProjectCheckRuleSettings() {
  const [rules, setRules] = useState<ProjectCheckRule[] | null>(null);
  const [error, setError] = useState('');
  const [version, setVersion] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    pegasApi.listProjectCheckRules(controller.signal).then(({ rules: next }) => {
      if (!controller.signal.aborted) { setRules(next); setError(''); }
    }).catch(() => { if (!controller.signal.aborted) setError('暂时无法读取项目检查规则。'); });
    return () => controller.abort();
  }, [version]);
  const revoke = async (id: string) => {
    setBusy(id);
    try { await pegasApi.revokeProjectCheckRule(id); setVersion(v => v + 1); }
    catch { setError('撤销失败，请重试。'); }
    finally { setBusy(null); }
  };
  return <section aria-label="项目检查规则" className="studio-well p-4 space-y-2">
    <h3 className="font-semibold">项目检查规则</h3>
    {error && <p role="alert">{error} <button onClick={() => setVersion(v => v + 1)}>重新读取</button></p>}
    {rules === null && !error && <p role="status" className="t-sm">正在读取规则…</p>}
    {rules?.length === 0 && <p className="t-sm">尚未保存规则。</p>}
    {rules?.map(rule => <div key={rule.id} className="flex items-start justify-between gap-2">
      <details className="min-w-0"><summary className="cursor-pointer">{rule.projectId} · {rule.checks.map(c => c.name).join('、')}</summary>
        <RuleDetails scope={rule} /></details>
      <button type="button" className="btn-sec shrink-0 px-2 py-1 t-xs" disabled={busy !== null} onClick={() => void revoke(rule.id)}>撤销规则</button>
    </div>)}
  </section>;
}
