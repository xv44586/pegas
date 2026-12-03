import React, { useId, useRef, useState } from 'react';
import { pegasApi, type TaskArtifactPayload } from '../../api/client.js';

export function ProjectArtifactRegistration({ taskId, onRegistered }: {
  taskId: string;
  onRegistered: (artifact: TaskArtifactPayload) => void;
}) {
  const id = useId();
  const pathInput = useRef<HTMLInputElement>(null);
  const [path, setPath] = useState('');
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<{ text: string; error: boolean }>();

  async function register(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setFeedback(undefined);
    try {
      const { artifact } = await pegasApi.registerProjectArtifact(taskId, path.trim());
      onRegistered(artifact);
      setPath('');
      setFeedback({ text: '项目已登记。', error: false });
    } catch (error) {
      const cause = error instanceof Error ? error.cause : undefined;
      const message = cause && typeof cause === 'object' && 'message' in cause && typeof cause.message === 'string' ? cause.message : undefined;
      setFeedback({ text: message ?? '登记失败，请检查目录后重试。', error: true });
      pathInput.current?.focus();
    } finally {
      setPending(false);
    }
  }

  return (
    <details className="studio-well p-3 text-sm">
      <summary className="cursor-pointer font-medium">登记已有项目</summary>
      <form aria-labelledby={`${id}-label`} method="post" action={pegasApi.projectArtifactPath(taskId)} onSubmit={register} className="mt-3 space-y-2">
        <label id={`${id}-label`} htmlFor={id} className="block text-xs font-medium">Git 仓库根目录的绝对路径（必填）</label>
        <input ref={pathInput} id={id} name="path" required maxLength={4096} spellCheck={false} autoCorrect="off" autoCapitalize="none" autoComplete="off" value={path}
          readOnly={pending} aria-invalid={feedback?.error || undefined} aria-describedby={`${id}-feedback`}
          onChange={(event) => { setPath(event.target.value); setFeedback(undefined); }}
          className="w-full rounded-lg border border-current/20 bg-transparent px-2 py-2 font-mono text-base" />
        <button type="submit" className="btn-ink px-3.5 py-2 text-xs font-medium disabled:opacity-40" disabled={pending}>{pending ? '登记中…' : '登记项目'}</button>
        <div id={`${id}-feedback`} aria-live="polite" className="text-xs">{feedback?.text}</div>
      </form>
    </details>
  );
}
