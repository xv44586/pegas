import React, { useState } from 'react';
import { Pencil, Trash2, Check, X, Plus } from 'lucide-react';
import type { Project } from '@pegas/contracts';
import { pegasApi } from '../../api/client.js';

export interface ProjectCardProps {
  project: Project;
  onUpdated: (message: string) => void;
}

export const ProjectCard: React.FC<ProjectCardProps> = ({ project, onUpdated }) => {
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description);
  const [mergePolicy, setMergePolicy] = useState<Project['mergePolicy']>(project.mergePolicy);
  const [paths, setPaths] = useState<Array<{ alias: string; path: string; isPrimary: boolean }>>(
    project.workspacePaths.length > 0
      ? project.workspacePaths.map((w) => ({ ...w }))
      : [{ alias: 'main', path: '', isPrimary: true }],
  );

  const startEdit = () => {
    setName(project.name);
    setDescription(project.description);
    setMergePolicy(project.mergePolicy);
    setPaths(
      project.workspacePaths.length > 0
        ? project.workspacePaths.map((w) => ({ ...w }))
        : [{ alias: 'main', path: '', isPrimary: true }],
    );
    setError('');
    setConfirmDelete(false);
    setEditing(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('项目名称不能为空');
      return;
    }
    const cleanPaths = paths
      .map((w, idx) => ({
        alias: w.alias.trim() || (idx === 0 ? 'main' : `dir-${idx + 1}`),
        path: w.path.trim(),
        isPrimary: w.isPrimary,
      }))
      .filter((w) => Boolean(w.path));

    if (cleanPaths.length > 0 && !cleanPaths.some((w) => w.isPrimary)) {
      cleanPaths[0]!.isPrimary = true;
    }

    setSaving(true);
    setError('');
    try {
      await pegasApi.upsertProject({
        ...project,
        name: trimmedName,
        description: description.trim(),
        mergePolicy,
        workspacePaths: cleanPaths,
        updatedAt: new Date().toISOString(),
      });
      setEditing(false);
      onUpdated(`已更新项目「${trimmedName}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const handleArchive = async () => {
    setSaving(true);
    setError('');
    try {
      await pegasApi.archiveProject(project.id);
      setConfirmDelete(false);
      onUpdated(`已删除项目「${project.name}」`);
    } catch (err) {
      setError(err instanceof Error ? err.message : '删除失败');
    } finally {
      setSaving(false);
    }
  };

  if (editing) {
    return (
      <form onSubmit={(e) => void handleSave(e)} className="studio-well p-4 space-y-3 sm:col-span-2">
        <div className="flex items-center justify-between gap-2">
          <span className="t-sm font-semibold" style={{ color: 'var(--ink)' }}>
            编辑项目 · <span className="t-mono opacity-75">{project.id}</span>
          </span>
          <button type="button" onClick={() => setEditing(false)} className="p-1 rounded-full hover-soft" style={{ color: 'var(--ink-3)' }}>
            <X size={15} strokeWidth={1.6} />
          </button>
        </div>

        <div className="grid gap-2 sm:grid-cols-2">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="项目名称"
            className="px-3.5 py-2 rounded-full t-sm focus:outline-none"
            style={{ background: 'var(--bg-surface)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' }}
          />
          <select
            value={mergePolicy}
            onChange={(e) => setMergePolicy(e.target.value as Project['mergePolicy'])}
            className="px-3.5 py-2 rounded-full t-sm focus:outline-none"
            style={{ background: 'var(--bg-surface)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' }}
          >
            <option value="manual">合并策略：manual（人工验收合并）</option>
            <option value="auto_on_green">合并策略：auto_on_green（门禁全绿自动合并）</option>
          </select>
        </div>

        <input
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="可选简介（帮助 Router 更准确匹配项目）"
          className="w-full px-3.5 py-2 rounded-full t-sm focus:outline-none"
          style={{ background: 'var(--bg-surface)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' }}
        />

        <div className="space-y-2">
          <div className="flex items-center justify-between t-sm" style={{ color: 'var(--ink-3)' }}>
            <span>绑定目录路径（支持修改或删去旧路径）</span>
            <button
              type="button"
              onClick={() => setPaths((prev) => [...prev, { alias: `dir-${prev.length + 1}`, path: '', isPrimary: prev.length === 0 }])}
              className="inline-flex items-center gap-1 hover:underline"
              style={{ color: 'var(--brand)' }}
            >
              <Plus size={13} strokeWidth={1.7} />
              <span>新增路径</span>
            </button>
          </div>
          {paths.map((ws, idx) => (
            <div key={idx} className="flex flex-wrap items-center gap-2">
              <input
                value={ws.path}
                onChange={(e) => setPaths((prev) => prev.map((it, i) => (i === idx ? { ...it, path: e.target.value } : it)))}
                placeholder="/Users/ming/Project/..."
                className="flex-1 min-w-[200px] px-3.5 py-1.5 rounded-full t-sm t-mono focus:outline-none"
                style={{ background: 'var(--bg-surface)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' }}
              />
              <button
                type="button"
                onClick={() => setPaths((prev) => prev.map((it, i) => ({ ...it, isPrimary: i === idx })))}
                className="px-2.5 py-1 rounded-full t-sm tr-fast"
                style={{
                  background: ws.isPrimary ? 'var(--brand-soft)' : 'var(--bg-surface)',
                  color: ws.isPrimary ? 'var(--brand)' : 'var(--ink-3)',
                }}
              >
                {ws.isPrimary ? '主路径' : '设为主路径'}
              </button>
              <button
                type="button"
                aria-label="移除该路径"
                onClick={() => setPaths((prev) => prev.filter((_, i) => i !== idx))}
                className="p-1.5 rounded-full hover-soft"
                style={{ color: 'var(--danger)' }}
              >
                <Trash2 size={14} strokeWidth={1.6} />
              </button>
            </div>
          ))}
        </div>

        {error && <div className="t-sm" style={{ color: 'var(--danger)' }}>{error}</div>}

        <div className="flex items-center justify-end gap-2 pt-1">
          <button type="button" onClick={() => setEditing(false)} className="px-3.5 py-1.5 btn-sec t-sm">取消</button>
          <button type="submit" disabled={saving} className="px-4 py-1.5 btn-ink t-sm font-medium inline-flex items-center gap-1.5">
            <Check size={14} strokeWidth={1.8} />
            <span>{saving ? '保存中…' : '保存更改'}</span>
          </button>
        </div>
      </form>
    );
  }

  return (
    <div className="studio-well p-4 space-y-2">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="t-body font-semibold truncate" style={{ color: 'var(--ink)' }}>{project.name}</span>
            <span className="px-2 py-0.5 rounded-full t-sm t-mono" style={{ background: 'var(--bg-surface)', color: 'var(--ink-3)' }}>
              {project.mergePolicy}
            </span>
          </div>
          {project.description && (
            <div className="t-sm mt-0.5 truncate" style={{ color: 'var(--ink-2)' }}>{project.description}</div>
          )}
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {confirmDelete ? (
            <>
              <button
                type="button"
                disabled={saving}
                onClick={() => void handleArchive()}
                className="px-2.5 py-1 rounded-full t-sm font-medium"
                style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}
              >
                确认删除
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                className="px-2 py-1 rounded-full hover-soft t-sm"
                style={{ color: 'var(--ink-3)' }}
              >
                取消
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                onClick={startEdit}
                aria-label={`编辑项目 ${project.name}`}
                title="编辑名称与路径"
                className="p-1.5 rounded-full hover-soft tr-fast"
                style={{ color: 'var(--ink-2)' }}
              >
                <Pencil size={14} strokeWidth={1.6} />
              </button>
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                aria-label={`删除项目 ${project.name}`}
                title="删除/归档此项目"
                className="p-1.5 rounded-full hover-soft tr-fast"
                style={{ color: 'var(--danger)' }}
              >
                <Trash2 size={14} strokeWidth={1.6} />
              </button>
            </>
          )}
        </div>
      </div>

      <div className="space-y-1">
        {project.workspacePaths.length > 0 ? (
          project.workspacePaths.map((w, i) => (
            <div key={`${w.alias}-${i}`} className="t-sm t-mono truncate" style={{ color: 'var(--ink-3)' }}>
              {w.isPrimary ? '主: ' : `${w.alias}: `}{w.path}
            </div>
          ))
        ) : (
          <div className="t-sm" style={{ color: 'var(--ink-3)' }}>未绑定本地路径</div>
        )}
      </div>

      {error && <div className="t-sm" style={{ color: 'var(--danger)' }}>{error}</div>}
    </div>
  );
};
