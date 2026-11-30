import React, { useEffect, useState } from 'react';
import { BookOpen, FolderGit2, Clock, Trash2, Plus } from 'lucide-react';
import type { MemoryItem, Project } from '@pegas/contracts';
import { pegasApi } from '../api/client.js';

export interface KnowledgePageProps {
  projects: Project[];
  onRefresh: () => void;
}

export const KnowledgePage: React.FC<KnowledgePageProps> = ({ projects, onRefresh }) => {
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [memStatus, setMemStatus] = useState<'active' | 'archived'>('active');
  const [newMem, setNewMem] = useState('');
  const [newUntil, setNewUntil] = useState('');
  const [memNotice, setMemNotice] = useState('');
  const [projName, setProjName] = useState('');
  const [projPath, setProjPath] = useState('');

  const loadMemories = (status: 'active' | 'archived') => {
    pegasApi
      .listMemories({ status })
      .then((r) => setMemories(r.items ?? []))
      .catch(() => setMemories([]));
  };

  useEffect(() => {
    loadMemories(memStatus);
  }, [memStatus]);

  const handleAddMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newMem.trim()) return;
    setMemNotice('');
    try {
      await pegasApi.addMemory(newMem.trim(), 'user', undefined, newUntil.trim() || undefined);
      setNewMem('');
      setNewUntil('');
      setMemNotice('已原子同步至 pinned.md');
      setMemStatus('active');
      loadMemories('active');
    } catch (err) {
      setMemNotice(err instanceof Error ? err.message : '添加失败');
    }
  };

  const handleAddProject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!projName.trim()) return;
    const now = new Date().toISOString();
    await pegasApi.upsertProject({
      id: `proj-${Date.now().toString(36)}`,
      name: projName.trim(),
      description: '',
      workspacePaths: projPath.trim() ? [{ alias: 'main', path: projPath.trim(), isPrimary: true }] : [],
      worktreeBootstrapCmd: null,
      defaultExecutor: 'builtin',
      mergePolicy: 'manual',
      allowedConnectionIds: [],
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    setProjName('');
    setProjPath('');
    onRefresh();
  };

  return (
    <div className="h-full overflow-y-auto clean-scroll px-4 sm:px-6 py-6">
      <div className="max-w-[880px] mx-auto space-y-6">
        <div>
          <h1 className="t-heading m-0" style={{ color: 'var(--ink)' }}>记忆与项目</h1>
          <p className="t-sm m-0 mt-0.5" style={{ color: 'var(--ink-3)' }}>
            幕后基础设施：常驻记忆（支持 `until` 时效自动归档）与已登记工作区由 Router 在后台自动匹配，不打扰日常开口。
          </p>
        </div>

        {/* Memories Section */}
        <section className="studio-card p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <BookOpen size={17} strokeWidth={1.6} style={{ color: 'var(--brand)' }} />
              <span className="t-body font-semibold" style={{ color: 'var(--ink)' }}>常驻与时效记忆（pinned.md）</span>
            </div>
            <div className="inline-flex rounded-full p-0.5" style={{ background: 'var(--bg-soft)' }}>
              {([['active', '活跃生效'], ['archived', '已过期归档']] as const).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setMemStatus(id)}
                  className="px-3 py-1 rounded-full t-sm tr-fast"
                  style={
                    memStatus === id
                      ? { background: 'var(--bg-surface)', color: 'var(--ink)', fontWeight: 500, boxShadow: 'var(--shadow-btn-secondary)' }
                      : { color: 'var(--ink-2)' }
                  }
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <form onSubmit={(e) => void handleAddMemory(e)} className="flex flex-wrap gap-2">
            <input
              value={newMem}
              onChange={(e) => setNewMem(e.target.value)}
              placeholder="新增偏好或临时约束（如：本周出差，晚间暂停非紧急推送）"
              className="flex-1 min-w-[220px] px-3.5 py-2 rounded-full t-sm focus:outline-none"
              style={{ background: 'var(--bg-soft)', color: 'var(--ink)' }}
            />
            <input
              type="date"
              value={newUntil}
              onChange={(e) => setNewUntil(e.target.value)}
              aria-label="可选有效期截止日"
              title="可选：设置有效期，到期自动归档不写墓碑"
              className="px-3 py-2 rounded-full t-sm t-num focus:outline-none"
              style={{ background: 'var(--bg-soft)', color: 'var(--ink-2)' }}
            />
            <button type="submit" className="px-4 py-2 btn-ink t-sm font-medium inline-flex items-center gap-1.5 shrink-0">
              <Plus size={14} strokeWidth={1.8} />
              <span>添加记忆</span>
            </button>
          </form>

          {memNotice && <div className="t-sm" style={{ color: 'var(--ok)' }}>{memNotice}</div>}

          <div className="divide-y rounded-[14px] border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
            {memories.map((m) => (
              <div key={m.id} className="px-4 py-3 flex items-center justify-between gap-3">
                <div className="min-w-0 space-y-0.5">
                  <div className="t-body" style={{ color: 'var(--ink)' }}>{m.content}</div>
                  <div className="flex flex-wrap items-center gap-2 t-sm" style={{ color: 'var(--ink-3)' }}>
                    <span className="t-mono">[{m.category}]</span>
                    {m.expiresAt && (
                      <span className="inline-flex items-center gap-1 t-num" style={{ color: memStatus === 'archived' ? 'var(--ink-3)' : 'var(--warn)' }}>
                        <Clock size={12} strokeWidth={1.6} />
                        until {m.expiresAt.slice(0, 10)}
                      </span>
                    )}
                    {m.archivedAt && <span className="t-num">归档于 {m.archivedAt.slice(0, 10)}</span>}
                  </div>
                </div>
                {memStatus === 'active' && (
                  <button
                    type="button"
                    aria-label="移除记忆"
                    onClick={() => void pegasApi.deleteMemory(m.id).then(() => loadMemories('active'))}
                    className="p-1.5 rounded-full hover-soft shrink-0"
                    style={{ color: 'var(--ink-3)' }}
                  >
                    <Trash2 size={15} strokeWidth={1.6} />
                  </button>
                )}
              </div>
            ))}
            {memories.length === 0 && (
              <div className="px-4 py-8 text-center t-sm" style={{ color: 'var(--ink-3)' }}>
                {memStatus === 'active' ? '暂无常驻记忆' : '暂无已过期归档的时效记忆'}
              </div>
            )}
          </div>
        </section>

        {/* Registered Projects Section */}
        <section className="studio-card p-5 space-y-4">
          <div className="flex items-center gap-2">
            <FolderGit2 size={17} strokeWidth={1.6} style={{ color: 'var(--brand)' }} />
            <span className="t-body font-semibold" style={{ color: 'var(--ink)' }}>已登记工作区项目（{projects.length}）</span>
          </div>

          <form onSubmit={(e) => void handleAddProject(e)} className="flex flex-wrap gap-2">
            <input
              value={projName}
              onChange={(e) => setProjName(e.target.value)}
              placeholder="项目名称（如 pegas）"
              className="flex-1 min-w-[160px] px-3.5 py-2 rounded-full t-sm focus:outline-none"
              style={{ background: 'var(--bg-soft)', color: 'var(--ink)' }}
            />
            <input
              value={projPath}
              onChange={(e) => setProjPath(e.target.value)}
              placeholder="本地主仓库路径（如 ~/Project/pegas）"
              className="flex-[2] min-w-[220px] px-3.5 py-2 rounded-full t-sm t-mono focus:outline-none"
              style={{ background: 'var(--bg-soft)', color: 'var(--ink)' }}
            />
            <button type="submit" className="px-4 py-2 btn-ink t-sm font-medium shrink-0">登记项目</button>
          </form>

          <div className="grid gap-3 sm:grid-cols-2">
            {projects.map((p) => (
              <div key={p.id} className="studio-well p-4 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <span className="t-body font-semibold truncate" style={{ color: 'var(--ink)' }}>{p.name}</span>
                  <span className="px-2 py-0.5 rounded-full t-sm t-mono" style={{ background: 'var(--bg-surface)', color: 'var(--ink-3)' }}>{p.mergePolicy}</span>
                </div>
                <div className="t-sm t-mono truncate" style={{ color: 'var(--ink-3)' }}>
                  {p.workspacePaths.map((w) => w.path).join(', ') || '未绑定本地路径'}
                </div>
              </div>
            ))}
            {projects.length === 0 && (
              <div className="sm:col-span-2 py-6 text-center t-sm" style={{ color: 'var(--ink-3)' }}>
                暂无已登记项目；不登记也可随时在对话流直接派发独立任务。
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
};
