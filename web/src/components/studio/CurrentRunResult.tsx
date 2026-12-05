import type { TaskDetailPayload } from '../../api/client.js';
import { hasDiffPreview, type ExternalWriteReceipt } from '../../api/task-types.js';
import { TurnArtifactDisclosure } from './TurnArtifactDisclosure.js';

export function readCurrentRunResult(detail: TaskDetailPayload | null, runId: string | null) {
  if (!detail || !runId) return null;
  const check = detail.audit.find((row) => row.entryType === 'project_check' && row.runId === runId);
  const diffs = detail.artifacts.filter((artifact) => artifact.runId === runId && hasDiffPreview(artifact));
  if (!check && diffs.length === 0) return null;

  let output = '';
  let hasFailedCheck = false;
  if (check?.detailJson) {
    try {
      const report = JSON.parse(check.detailJson) as { status?: unknown; outputPreview?: unknown } | null;
      if (typeof report?.outputPreview === 'string') output = report.outputPreview.trim();
      hasFailedCheck = report?.status === 'failed';
    } catch {
      // Older audit records can still show the stored check summary and captured Diff.
    }
  }
  const lines = output.split('\n').map((line) => line.trim()).filter(Boolean);
  const errorLine = lines.find((line) => /^(?:fail(?:ed|ure)?|error|[a-z]+(?:error|exception)|失败|错误)(?:[\s:：]|$)/i.test(line));
  const singleLineDiagnostic = lines.length === 1 && !/^(?:pass(?:ed)?|ok|成功|通过)(?:[\s:：]|$)/i.test(lines[0]!) ? lines[0] : undefined;
  const failedCheck = hasFailedCheck ? (errorLine ?? singleLineDiagnostic)?.slice(0, 180) : undefined;
  return { check: check?.summary, output, failedCheck, diffs };
}

export function ExternalWriteReceiptDisclosure({ receipt }: { receipt: ExternalWriteReceipt }) {
  return <details className="t-sm">
    <summary className="cursor-pointer">查看外部操作回执</summary>
    <p className="mt-2 t-sm break-words">{receipt.tool} 已执行</p>
    {receipt.result && <pre aria-label="外部操作回执" tabIndex={0}
      className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--bg-soft)] p-2 t-mono t-xs">
      <code>{receipt.result}</code>
    </pre>}
  </details>;
}

export function CurrentRunResult({ detail, runId, headline, deliveryLabel = '查看本轮交付', onOpenDelivery }: {
  detail: TaskDetailPayload | null;
  runId: string | null;
  headline: string;
  deliveryLabel?: string;
  onOpenDelivery?: () => void;
}) {
  const result = readCurrentRunResult(detail, runId);
  const receipt = detail?.externalWriteReceipt;
  const externalWrite = receipt?.runId === runId ? receipt : undefined;
  if (!result && !onOpenDelivery && !externalWrite) return null;
  return (
    <section aria-label="事项结果" className="space-y-2 text-[var(--ink-2)]">
      {result?.check && !headline.startsWith(result.check) && <p className="t-sm">{result.check}</p>}
      {result?.failedCheck && <p className="break-words t-sm text-[var(--danger)]">检查输出 · {result.failedCheck}</p>}
      {result?.output && (
        <details className="t-sm">
          <summary className="cursor-pointer">查看本轮检查输出</summary>
          <pre aria-label="本轮检查输出" role="region" tabIndex={0}
            className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-[var(--bg-soft)] p-2 t-mono t-xs">
            <code>{result.output}</code>
          </pre>
        </details>
      )}
      {result && detail && result.diffs.length > 0 && <TurnArtifactDisclosure taskId={detail.task.id} artifacts={result.diffs} diffLabel="查看本轮 Diff" />}
      {externalWrite && <ExternalWriteReceiptDisclosure receipt={externalWrite} />}
      {onOpenDelivery && <button type="button" className="btn-sec px-3 py-1 t-sm" onClick={onOpenDelivery}>{deliveryLabel}</button>}
    </section>
  );
}
