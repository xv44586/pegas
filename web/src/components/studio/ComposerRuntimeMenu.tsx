import { useMemo } from 'react';
import { Check } from 'lucide-react';
import type { ApprovalPolicy, ExecutorHealthItem } from '../../api/client.js';

const POLICY_OPTIONS: Array<{ id: ApprovalPolicy; label: string; desc: string }> = [
  { id: 'read_only', label: '只读探索', desc: '仅允许读取与检索，写入拦截' },
  { id: 'ask', label: '常规审批', desc: '常规读写放行，高危与越界挂起确认' },
  { id: 'workspace_auto', label: '工作区自动', desc: '工作区内自动执行（污点外发仍强审）' },
];

const V3_POLICY_DESCRIPTIONS: Record<ApprovalPolicy, string> = {
  read_only: '读取项目与已登记的只读工具，阻止写入',
  ask: '工作区读写和标准检查可直接运行，额外命令与外部写入需确认',
  workspace_auto: '自动运行项目已授权的额外检查，外部写入仍需确认',
};

export function policyLabel(id: ApprovalPolicy): string {
  return POLICY_OPTIONS.find((policy) => policy.id === id)?.label ?? POLICY_OPTIONS[1]!.label;
}

export function ComposerRuntimeMenu({ routingV3, executors, defaultExecutor, approvalPolicy, onSelectExecutor, onSelectPolicy }: {
  routingV3: boolean;
  executors: ExecutorHealthItem[];
  defaultExecutor: string;
  approvalPolicy: ApprovalPolicy;
  onSelectExecutor: (id: string) => void;
  onSelectPolicy: (id: ApprovalPolicy, label: string) => void;
}) {
  const sortedExecutors = useMemo(
    () =>
      [...executors].sort((a, b) => {
        const rank = (x: ExecutorHealthItem) => (x.id === 'builtin' ? 2 : x.ok ? 0 : 1);
        return rank(a) - rank(b);
      }),
    [executors],
  );

  return (
    <div
      className="absolute bottom-full left-10 mb-2 w-80 max-w-[calc(100vw-32px)] rounded-[18px] p-3 z-30 space-y-3"
      style={{ background: 'var(--bg-surface)', boxShadow: 'var(--shadow-sheet)' }}
    >
      {!routingV3 && <div className="space-y-1">
        <div className="px-2 t-sm font-medium" style={{ color: 'var(--ink-3)' }}>默认执行器</div>
        <div className="grid grid-cols-2 gap-1">
          {sortedExecutors.map((ex) => {
            const active = defaultExecutor === ex.id;
            return (
              <button
                key={ex.id}
                type="button"
                onClick={() => onSelectExecutor(ex.id)}
                className="px-2.5 py-1.5 rounded-[10px] flex items-center justify-between gap-1.5 t-sm tr-fast"
                style={{
                  background: active ? 'var(--brand-soft)' : 'var(--bg-soft)',
                  color: active ? 'var(--brand)' : 'var(--ink)',
                }}
              >
                <span className="t-mono truncate flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full shrink-0" style={{ background: ex.ok ? 'var(--ok)' : 'var(--border-strong)' }} />
                  {ex.id}
                </span>
                {active && <Check size={13} strokeWidth={2} />}
              </button>
            );
          })}
        </div>
      </div>}

      <div className={routingV3 ? 'space-y-1' : 'space-y-1 pt-2 border-t'} style={{ borderColor: 'var(--border)' }}>
        <div className="px-2 t-sm font-medium" style={{ color: 'var(--ink-3)' }}>权限策略档位</div>
        {POLICY_OPTIONS.map((opt) => {
          const active = approvalPolicy === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              onClick={() => onSelectPolicy(opt.id, opt.label)}
              className="w-full px-2.5 py-1.5 rounded-[10px] text-left tr-fast hover-soft"
              style={active ? { background: 'var(--brand-soft)' } : undefined}
            >
              <div className="flex items-center justify-between t-sm font-medium" style={{ color: active ? 'var(--brand)' : 'var(--ink)' }}>
                <span>{opt.label}</span>
                {active && <Check size={13} strokeWidth={2} />}
              </div>
              <div className="t-sm" style={{ color: 'var(--ink-3)' }}>{routingV3 ? V3_POLICY_DESCRIPTIONS[opt.id] : opt.desc}</div>
            </button>
          );
        })}
      </div>
    </div>
  );
}
