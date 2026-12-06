import React, { useCallback, useEffect, useState } from 'react';
import { FileText, RefreshCw, Save } from 'lucide-react';
import { ApiError, pegasApi } from '../../api/client.js';

export const ManualMemoryEditor: React.FC = () => {
  const [content, setContent] = useState('');
  const [savedContent, setSavedContent] = useState('');
  const [version, setVersion] = useState('');
  const [filePath, setFilePath] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const loadManual = useCallback(() => {
    setLoading(true);
    setConflict(false);
    pegasApi.getManualMemory()
      .then((res) => {
        setContent(res.content);
        setSavedContent(res.content);
        setVersion(res.version ?? '');
        setFilePath(res.path);
        setNotice(null);
      })
      .catch(() => setNotice({ kind: 'err', text: '读取 manual.md 失败' }))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    loadManual();
  }, [loadManual]);

  const dirty = content !== savedContent;

  const handleSave = async () => {
    if (saving || !dirty) return;
    setSaving(true);
    setConflict(false);
    setNotice(null);
    try {
      const res = await pegasApi.saveManualMemory(content, version);
      setSavedContent(content);
      setVersion(res.version);
      setNotice({ kind: 'ok', text: `已保存 (${res.bytes} bytes)` });
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setConflict(true);
        setNotice({ kind: 'err', text: '检测到其他位置已更新 manual.md，请重新加载最新内容后再保存。' });
      } else {
        setNotice({ kind: 'err', text: err instanceof Error ? err.message : '保存失败' });
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="studio-card p-3.5 space-y-2.5" aria-label="用户手册 manual.md 编辑器">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <FileText size={14} style={{ color: 'var(--brand)' }} className="shrink-0" />
          <span className="t-sm font-semibold" style={{ color: 'var(--ink)' }}>个人手册（manual.md）</span>
          {filePath && <span className="t-xs t-mono truncate" style={{ color: 'var(--ink-3)' }}>{filePath}</span>}
        </div>
        <div className="flex items-center gap-1.5">
          {conflict && (
            <button
              type="button"
              onClick={loadManual}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg btn-sec t-xs font-medium"
            >
              <RefreshCw size={12} />
              <span>重新加载最新内容</span>
            </button>
          )}
          <button
            type="button"
            disabled={loading || saving || !dirty}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg btn-ink t-xs font-medium disabled:opacity-40"
          >
            <Save size={12} />
            <span>{saving ? '保存中…' : '保存 manual.md'}</span>
          </button>
        </div>
      </div>

      <textarea
        value={content}
        onChange={(e) => setContent(e.target.value)}
        disabled={loading}
        rows={6}
        placeholder="# 个人长期偏好与协作规则（上限 64 KiB）…"
        className="w-full rounded-xl studio-well p-2.5 t-xs t-mono resize-y focus:outline-none"
        style={{ color: 'var(--ink)' }}
      />

      {notice && (
        <div className="t-xs" style={{ color: notice.kind === 'ok' ? 'var(--ok)' : 'var(--danger)' }}>
          {notice.text}
        </div>
      )}
    </section>
  );
};
