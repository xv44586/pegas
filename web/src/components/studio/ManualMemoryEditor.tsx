import React, { useEffect, useState } from 'react';
import { FileText, Save } from 'lucide-react';
import { pegasApi } from '../../api/client.js';

export const ManualMemoryEditor: React.FC = () => {
  const [content, setContent] = useState('');
  const [savedContent, setSavedContent] = useState('');
  const [filePath, setFilePath] = useState('');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  useEffect(() => {
    let active = true;
    pegasApi.getManualMemory()
      .then((res) => {
        if (!active) return;
        setContent(res.content);
        setSavedContent(res.content);
        setFilePath(res.path);
      })
      .catch(() => {
        if (active) setNotice({ kind: 'err', text: '读取 manual.md 失败' });
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => { active = false; };
  }, []);

  const dirty = content !== savedContent;

  const handleSave = async () => {
    if (saving || !dirty) return;
    setSaving(true);
    setNotice(null);
    try {
      const res = await pegasApi.saveManualMemory(content);
      setSavedContent(content);
      setNotice({ kind: 'ok', text: `已保存 (${res.bytes} bytes)` });
    } catch (err) {
      setNotice({ kind: 'err', text: err instanceof Error ? err.message : '保存失败' });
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
