import React, { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, RefreshCw, Sparkles } from 'lucide-react';
import { pegasApi } from '../../api/client.js';

interface SkillEntry {
  name: string;
  description: string;
  location: string;
  content: string;
}

export const CapabilitiesSkillsTab: React.FC = () => {
  const [skills, setSkills] = useState<SkillEntry[]>([]);
  const [skillsDir, setSkillsDir] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [expandedName, setExpandedName] = useState<string | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setError('');
    pegasApi.listSkills()
      .then((res) => {
        setSkills(res.skills);
        setSkillsDir(res.skillsDir);
      })
      .catch((err) => setError(err instanceof Error ? err.message : '暂时无法加载 Skills。'))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => { load(); }, [load]);

  return (
    <div className="h-full overflow-y-auto clean-scroll px-5 py-5">
      <div className="max-w-[820px] mx-auto space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="t-body font-semibold" style={{ color: 'var(--ink)' }}>已安装 Skills</div>
            <p className="t-xs m-0 mt-0.5" style={{ color: 'var(--ink-3)' }}>
              存放目录：<span className="t-mono">{skillsDir || '~/.pegas/skills'}</span>。在主对话直接告诉 Pegas 沉淀新 Skill，审批确认后自动落盘生效。
            </p>
          </div>
          <button type="button" onClick={load} disabled={loading} className="inline-flex items-center gap-1.5 px-3 py-1.5 btn-sec t-xs">
            <RefreshCw size={12} className={loading ? 'spin-subtle' : ''} />
            <span>刷新</span>
          </button>
        </div>

        {error && <p role="alert" className="t-sm" style={{ color: 'var(--danger)' }}>{error}</p>}

        {loading && skills.length === 0 ? (
          <div className="studio-well py-10 text-center t-sm" style={{ color: 'var(--ink-3)' }}>正在扫描 Skills 目录…</div>
        ) : skills.length === 0 ? (
          <div className="studio-well py-10 px-6 text-center space-y-2">
            <Sparkles size={20} className="mx-auto" style={{ color: 'var(--ink-3)' }} />
            <div className="t-sm font-medium" style={{ color: 'var(--ink)' }}>尚未安装自定义 Skill</div>
            <p className="t-xs m-0" style={{ color: 'var(--ink-3)' }}>
              可以在主对话中让 Pegas 起草可复用流程（调用 <span className="t-mono">propose_skill</span> 走 L1 审批落盘），或直接在 <span className="t-mono">{skillsDir || '~/.pegas/skills'}</span> 下添加 <span className="t-mono">SKILL.md</span>。
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {skills.map((skill) => {
              const open = expandedName === skill.name;
              return (
                <div key={skill.name} className="rounded-[14px] border overflow-hidden" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}>
                  <button
                    type="button"
                    onClick={() => setExpandedName(open ? null : skill.name)}
                    aria-expanded={open}
                    className="w-full px-4 py-3 flex items-start justify-between gap-3 text-left hover-soft tr-fast"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2">
                        <span className="t-sm font-semibold t-mono" style={{ color: 'var(--ink)' }}>{skill.name}</span>
                        <span className="px-1.5 py-0.5 rounded-full text-[11px]" style={{ background: 'var(--ok-soft)', color: 'var(--ok)' }}>已加载</span>
                      </div>
                      {skill.description && <p className="t-xs m-0" style={{ color: 'var(--ink-2)' }}>{skill.description}</p>}
                      <div className="text-[11px] t-mono truncate" style={{ color: 'var(--ink-3)' }}>{skill.location}</div>
                    </div>
                    <span className="shrink-0 mt-1" style={{ color: 'var(--ink-3)' }}>
                      {open ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
                    </span>
                  </button>
                  {open && (
                    <div className="px-4 pb-3 pt-2 border-t" style={{ borderColor: 'var(--border)', background: 'var(--bg-soft)' }}>
                      <pre className="m-0 t-xs t-mono whitespace-pre-wrap break-words max-h-64 overflow-y-auto clean-scroll" style={{ color: 'var(--ink-2)' }}>
                        {skill.content}
                      </pre>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
