import React, { useId, useRef, useState } from 'react';
import { WorkerClarificationSchema, type Task, type TimelineEvent } from '@pegas/contracts';
import { ApiError, pegasApi, type UploadedAttachment } from '../../api/client.js';

export function workerClarificationState(event: TimelineEvent) {
  if (event.kind !== 'clarification_question') return null;
  const state = WorkerClarificationSchema.safeParse(event.metadata.workerClarification);
  return state.success ? state.data : null;
}

export function WorkerClarificationCard({ event, task, onRefresh }: {
  event: TimelineEvent; task?: Task; onRefresh: () => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState('');
  const [attachments, setAttachments] = useState<UploadedAttachment[]>([]);
  const [uploading, setUploading] = useState(false);
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<'answered' | 'closed' | null>(null);
  const [error, setError] = useState('');
  const request = useRef<{ signature: string; id: string } | null>(null);
  const state = workerClarificationState(event);
  if (!state) return null;
  const answered = Boolean(state.resolution || result === 'answered');
  const closed = result === 'closed' || (task && (task.status !== 'clarifying' || task.activeRunId !== event.runId));
  const title = task ? `「${task.title}」${answered || closed ? '的澄清' : '等你答复'}` : '事项澄清';
  const status = answered ? '答复已提交，Pegas 将继续这件事项。' : closed ? '这项澄清已结束。' : '';

  const addFiles = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    const capacity = 12 - attachments.length;
    if (files.length > capacity) {
      setError('每次最多附带 12 个文件。');
      return;
    }
    setUploading(true);
    setError('');
    const uploads = await Promise.allSettled(files.map((file) => pegasApi.uploadAttachment(file)));
    const added = uploads.flatMap((upload) => upload.status === 'fulfilled' ? [upload.value.attachment] : []);
    setAttachments((current) => [...current, ...added]);
    if (added.length !== files.length) setError('有文件上传失败，可以重新选择。');
    setUploading(false);
  };

  const answer = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const text = draft.trim();
    if (sending || uploading) return;
    if (!text) {
      setError('请填写答复。');
      return;
    }
    const refs = attachments.map(({ id }) => ({ id }));
    const signature = JSON.stringify([text, refs]);
    if (request.current?.signature !== signature) request.current = { signature, id: crypto.randomUUID() };
    setSending(true);
    setError('');
    try {
      await pegasApi.answerWorkerClarification(event.id, { text, attachments: refs, clientMessageId: request.current.id });
      setResult('answered');
      onRefresh();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'worker_clarification_closed') {
        setResult('closed');
        onRefresh();
      } else setError(err instanceof Error ? err.message : '答复暂时无法发送，可以重试。');
    } finally {
      setSending(false);
    }
  };

  return <section className="studio-card p-4 space-y-3" aria-labelledby={`${id}-title`}>
    <h3 id={`${id}-title`} className="t-sm font-medium">{title}</h3>
    <div role="region" aria-label="澄清问题" tabIndex={0}
      className="max-h-[min(6rem,15vh)] overflow-auto overscroll-contain">
      <p id={`${id}-question`} className="t-body m-0 whitespace-pre-wrap break-words">{event.content}</p>
    </div>
    {!answered && !closed && <details className="t-sm text-[var(--ink-2)]">
      <summary className="cursor-pointer" aria-label="查看完整澄清原因">
        <span className="inline-block max-w-[calc(100%-1.5em)] truncate align-bottom">{state.reason}</span>
      </summary>
      <p tabIndex={0} className="mt-1 mb-0 max-h-28 overflow-auto overscroll-contain whitespace-pre-wrap break-words">{state.reason}</p>
    </details>}
    {task && !answered && !closed && (
      <form aria-labelledby={`${id}-title`} onSubmit={(e) => void answer(e)} className="space-y-2">
        <label htmlFor={`${id}-reply`} className="t-sm">你的答复</label>
        <textarea id={`${id}-reply`} name="reply" value={draft} required maxLength={6000} rows={2}
          disabled={sending} onChange={(e) => setDraft(e.target.value)} aria-describedby={`${id}-question`}
          className="studio-well block w-full p-2.5 t-body resize-y" />
        {attachments.length > 0 && <ul className="space-y-1">
          {attachments.map((attachment) => <li key={attachment.id} className="t-xs flex items-center gap-2">
            <span className="truncate">{attachment.originalName}</span>
            <button type="button" className="hover:underline" disabled={sending || uploading}
              aria-label={`移除附件 ${attachment.originalName}`}
              onClick={() => setAttachments((items) => items.filter((item) => item.id !== attachment.id))}>移除</button>
          </li>)}
        </ul>}
        <div className="flex flex-wrap items-center gap-2">
          <button type="submit" className="btn-sec px-3 py-1.5 t-sm" disabled={sending || uploading}>
            {sending ? '正在提交…' : '答复并继续'}
          </button>
          <label className="btn-sec px-2.5 py-1.5 t-xs focus-within:ring-2">
            {uploading ? '正在上传…' : '添加附件'}
            <input type="file" name="attachments" multiple className="sr-only" disabled={sending || uploading} onChange={(e) => void addFiles(e)} />
          </label>
        </div>
      </form>
    )}
    <p role="status" className={status ? 't-xs m-0' : 'sr-only'} style={{ color: 'var(--ink-3)' }}>{status}</p>
    {error && <p role="alert" className="t-sm m-0" style={{ color: 'var(--danger)' }}>{error}</p>}
  </section>;
}
