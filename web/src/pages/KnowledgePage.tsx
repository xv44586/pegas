import React, { useEffect, useId, useRef, useState } from 'react';
import { BookOpen, FolderGit2, Clock, Trash2, Plus } from 'lucide-react';
import type { MemoryItem, Project } from '@pegas/contracts';
import { pegasApi } from '../api/client.js';
import { ProjectCard } from '../components/studio/ProjectCard.js';
import { ManualMemoryEditor } from '../components/studio/ManualMemoryEditor.js';

export interface KnowledgePageProps {
  projects: Project[];
  embedded?: boolean;
  onRefresh: () => void;
  onOpenTask: (taskId: string) => void;
}

const memoryStatuses = [
  ['active', '已生效'], ['candidate', '待确认'], ['archived', '已过期'],
] as const;
type MemoryStatus = typeof memoryStatuses[number][0];
const memorySources: Record<MemoryItem['sourceType'], string> = {
  user_explicit: '用户录入',
  model_inferred: '助手提议',
  external_obs: '来自外部内容',
};
const emptyMemoryText: Record<MemoryStatus, string> = {
  active: '暂无已生效记忆',
  candidate: '暂无待确认的记忆',
  archived: '暂无已过期的记忆',
};

export const KnowledgePage: React.FC<KnowledgePageProps> = ({ projects, embedded = false, onRefresh, onOpenTask }) => {
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [memStatus, setMemStatus] = useState<MemoryStatus>('active');
  const [memoryProject, setMemoryProject] = useState('');
  const [memoryRevision, refreshMemories] = useState(0);
  const [memoryLoading, setMemoryLoading] = useState(true);
  const [memoryError, setMemoryError] = useState('');
  const [confirmingMemory, setConfirmingMemory] = useState<string | null>(null);
  const pendingFilter = useRef<HTMLButtonElement>(null);
  const memoryScopeId = useId();
  const [newMem, setNewMem] = useState('');
  const [newUntil, setNewUntil] = useState('');
  const [memNotice, setMemNotice] = useState('');
  const [projName, setProjName] = useState('');
  const [projPath, setProjPath] = useState('');
  const [projNotice, setProjNotice] = useState('');

  const projectScope = projects.find((project) => project.id === memoryProject && !project.archivedAt)?.id;
  useEffect(() => {
    let current = true;
    setMemoryLoading(true);
    setMemoryError('');
    pegasApi.listMemories({ status: memStatus, projectId: projectScope })
      .then((result) => { if (current) setMemories(result.items); })
      .catch((error) => {
        if (current) {
          setMemories([]);
          setMemoryError(error instanceof Error ? error.message : '无法读取记忆。');
        }
      })
      .finally(() => { if (current) setMemoryLoading(false); });
    return () => { current = false; };
  }, [memStatus, projectScope, memoryRevision]);

  const selectMemoryStatus = (status: MemoryStatus) => {
    if (status === memStatus) return;
    setMemoryLoading(true);
    setMemNotice('');
    setMemStatus(status);
  };

  const handleConfirmMemory = async (memory: MemoryItem, button: HTMLButtonElement) => {
    if (confirmingMemory) return;
    setConfirmingMemory(memory.id);
    setMemoryError('');
    setMemNotice('');
    try {
      const result = await pegasApi.confirmMemory(memory.id);
      setMemNotice(result.item.tier === 'archive' ? '记忆已生效，可按需检索。' : '记忆已生效，将进入后续事项的上下文。');
      if (document.activeElement === button) pendingFilter.current?.focus();
      refreshMemories((revision) => revision + 1);
    } catch (error) {
      setMemoryError(error instanceof Error ? error.message : '暂时无法确认记忆。');
    } finally {
      setConfirmingMemory(null);
    }
  };

  const handleDeleteMemory = async (id: string) => {
    setMemoryError('');
    setMemNotice('');
    try {
      await pegasApi.deleteMemory(id);
      refreshMemories((revision) => revision + 1);
    } catch (error) {
      setMemoryError(error instanceof Error ? error.message : '暂时无法移除记忆。');
    }
  };

  const handleAddMemory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newMem.trim()) return;
    setMemNotice('');
    setMemoryError('');
    try {
      await pegasApi.addMemory(newMem.trim(), projectScope ? 'project' : 'user', projectScope, newUntil.trim() || undefined);
      setNewMem('');
      setNewUntil('');
      setMemNotice('记忆已生效。');
      refreshMemories((revision) => revision + 1);
    } catch (err) {
      setMemoryError(err instanceof Error ? err.message : '暂时无法添加记忆。');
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
      defaultExecutor: 'pi',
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
        {!embedded && (
          <div>
            <h1 className="t-heading m-0" style={{ color: 'var(--ink)' }}>记忆与项目</h1>
            <p className="t-sm m-0 mt-0.5" style={{ color: 'var(--ink-3)' }}>
              幕后基础设施：常驻记忆（支持 until 时效自动归档）与已登记工作区由 Router 在后台自动匹配，不打扰日常开口。
            </p>
          </div>
        )}

        {/* Memories Section */}
        <section className="studio-card p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <BookOpen size={17} strokeWidth={1.6} style={{ color: 'var(--brand)' }} />
              <h2 className="t-body font-semibold m-0" style={{ color: 'var(--ink)' }}>记忆</h2>
            </div>
            <div className="inline-flex rounded-full p-0.5" style={{ background: 'var(--bg-soft)' }}>
              {memoryStatuses.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => selectMemoryStatus(id)}
                  aria-pressed={memStatus === id}
                  ref={id === 'candidate' ? pendingFilter : undefined}
                  className="min-h-8 px-3 py-1 rounded-full t-sm tr-fast"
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

          <ManualMemoryEditor />

          <label htmlFor={memoryScopeId} className="inline-flex items-center gap-2 t-xs" style={{ color: 'var(--ink-2)' }}>
            <span>应用范围</span>
            <select
              id={memoryScopeId}
              className="min-h-8 rounded-full border px-3 py-1 t-xs font-medium focus:outline-none cursor-pointer"
              style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)', color: 'var(--ink)' }}
              value={projectScope ?? ''}
              onChange={(event) => {
                setMemoryLoading(true);
                setMemNotice('');
                setMemoryProject(event.target.value);
              }}
            >
              <option value="">个人</option>
              {projects.filter((project) => !project.archivedAt).map((project) => (
                <option key={project.id} value={project.id}>{project.name}</option>
              ))}
            </select>
          </label>

          {memStatus === 'active' && <form onSubmit={(e) => void handleAddMemory(e)} className="flex flex-wrap gap-2">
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
          </form>}

          <div role="status" className="t-sm" style={{ color: memoryError ? 'var(--danger)' : 'var(--ink-2)' }}>
            {memoryError || memNotice}
          </div>

          <div aria-busy={memoryLoading} className="divide-y rounded-[14px] border overflow-hidden" style={{ borderColor: 'var(--border)' }}>
            {!memoryLoading && memories.map((m) => (
              <div key={m.id} className="px-4 py-3 flex items-center justify-between gap-3">
                <div className="min-w-0 space-y-0.5">
                  <div id={`memory-content-${m.id}`} className="t-body break-words whitespace-pre-wrap" style={{ color: 'var(--ink)' }}>{m.content}</div>
                  <div className="flex flex-wrap items-center gap-2 t-sm" style={{ color: 'var(--ink-3)' }}>
                    <span>{m.scope === 'user' ? '个人' : projects.find((p) => p.id === m.projectId)?.name ?? '项目'}</span>
                    <span>{memorySources[m.sourceType]}</span>
                    {m.sourceTaskId && (
                      <button type="button" className="min-h-6 underline underline-offset-2"
                        onClick={() => onOpenTask(m.sourceTaskId!)}>
                        来源事项
                      </button>
                    )}
                    {m.expiresAt && (
                      <span className="inline-flex items-center gap-1 t-num" style={{ color: memStatus === 'archived' ? 'var(--ink-3)' : 'var(--warn)' }}>
                        <Clock size={12} strokeWidth={1.6} />
                        until {m.expiresAt.slice(0, 10)}
                      </span>
                    )}
                    {m.archivedAt && <span className="t-num">归档于 {m.archivedAt.slice(0, 10)}</span>}
                  </div>
                </div>
                {memStatus === 'candidate' && (
                  <div className="flex shrink-0 flex-col items-end gap-1">
                    <span className="t-sm" id={`memory-effect-${m.id}`} style={{ color: 'var(--ink-3)' }}>
                      {m.tier === 'archive' ? '确认后可按需检索' : '确认后用于后续事项'}
                    </span>
                    <button
                      type="button"
                      aria-describedby={`memory-content-${m.id} memory-effect-${m.id}`}
                      aria-disabled={confirmingMemory !== null}
                      onClick={(event) => void handleConfirmMemory(m, event.currentTarget)}
                      className="btn-ink min-h-8 px-3 py-1 t-sm aria-disabled:opacity-50"
                    >
                      {confirmingMemory === m.id ? '正在确认' : '确认并启用'}
                    </button>
                  </div>
                )}
                {memStatus === 'active' && (
                  <button
                    type="button"
                    aria-label="移除记忆"
                    onClick={() => void handleDeleteMemory(m.id)}
                    className="p-1.5 rounded-full hover-soft shrink-0"
                    style={{ color: 'var(--ink-3)' }}
                  >
                    <Trash2 size={15} strokeWidth={1.6} />
                  </button>
                )}
              </div>
            ))}
            {(memoryLoading || memories.length === 0) && !memoryError && (
              <div className="px-4 py-8 text-center t-sm" style={{ color: 'var(--ink-3)' }}>
                {memoryLoading ? '正在读取记忆' : emptyMemoryText[memStatus]}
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

          {projNotice && <div className="t-sm" style={{ color: 'var(--ok)' }}>{projNotice}</div>}

          <div className="grid gap-3 sm:grid-cols-2">
            {projects.map((p) => (
              <ProjectCard
                key={p.id}
                project={p}
                onUpdated={(message) => {
                  setProjNotice(message);
                  onRefresh();
                }}
              />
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
