import { Check } from 'lucide-react';
import type { ApprovalPolicy } from '../../api/client.js';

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

export function ComposerRuntimeMenu({ routingV3, approvalPolicy, onSelectPolicy }: {
  routingV3: boolean;
  approvalPolicy: ApprovalPolicy;
  onSelectPolicy: (id: ApprovalPolicy, label: string) => void;
}) {
  return (
    <div
      className="absolute bottom-full left-10 mb-2 w-80 max-w-[calc(100vw-32px)] rounded-[18px] p-3 z-30 space-y-3"
      style={{ background: 'var(--bg-surface)', boxShadow: 'var(--shadow-sheet)' }}
    >
      <div className="space-y-1">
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
