import { ProjectCheckRuleSettings } from './ProjectCheckRules.js';
import React, { useEffect, useRef, useState } from 'react';
import { X, Sun, Moon, Monitor, Cpu, Shield, BarChart3 } from 'lucide-react';
import {
  getApiToken,
  getDesktopBridge,
  pegasApi,
  setApiToken,
  type ExecutorHealthItem,
  type PublicRuntimeSettings,
  type UsageBreakdownRow,
} from '../../api/client.js';
import type { ResolvedTheme, ThemePreference } from '../../hooks/useTheme.js';
import { ProviderPoolPanel } from '../ProviderPoolPanel.js';
import { TelegramSettingsCard } from '../TelegramSettingsCard.js';
import { SetupDoctorCard } from './SetupDoctorCard.js';
import { StudioDialog } from './StudioDialog.js';

export type PrefSection = 'appearance' | 'models' | 'channels' | 'usage';

export interface PreferencesModalProps {
  open: boolean;
  initialSection?: PrefSection;
  themePreference: ThemePreference;
  systemTheme: ResolvedTheme;
  onThemeChange: (pref: ThemePreference) => void;
  onClose: () => void;
  liveLogVisible?: boolean;
  onToggleLiveLog?: () => void;
  onSettingsSaved: () => void;
}

export const PreferencesModal: React.FC<PreferencesModalProps> = ({
  open,
  initialSection = 'appearance',
  themePreference,
  systemTheme,
  onThemeChange,
  liveLogVisible = false,
  onToggleLiveLog,
  onClose,
  onSettingsSaved,
}) => {
  const setupDoctor = getDesktopBridge()?.setupDoctor;
  const [section, setSection] = useState<PrefSection>(initialSection);
  const [settings, setSettings] = useState<PublicRuntimeSettings | null>(null);
  const [piHealth, setPiHealth] = useState<ExecutorHealthItem | null>();
  const settingsRequest = useRef(0);
  const [token, setToken] = useState(getApiToken());
  const [days, setDays] = useState<1 | 7 | 30>(7);
  const [dim, setDim] = useState<'model' | 'project' | 'source' | 'executor'>('model');
  const [usageRows, setUsageRows] = useState<UsageBreakdownRow[]>([]);

  const loadSettings = () => {
    const request = ++settingsRequest.current;
    setPiHealth(undefined);
    pegasApi.getSettings().then((r) => {
      if (request !== settingsRequest.current) return;
      setSettings(r.settings);
      setPiHealth(r.executors.find((executor) => executor.id === 'pi') ?? null);
    }).catch(() => {
      if (request === settingsRequest.current) setPiHealth(null);
    });
  };

  useEffect(() => {
    if (!open) return;
    setSection(initialSection);
    loadSettings();
  }, [open, initialSection]);

  useEffect(() => {
    if (!open || section !== 'usage') return;
    pegasApi.getUsage(days, dim).then((r) => setUsageRows(r.rows ?? [])).catch(() => setUsageRows([]));
  }, [open, section, days, dim]);

  const totalTokens = usageRows.reduce((sum, r) => sum + Number(r.totalTokens ?? (r.inputTokens + r.outputTokens)), 0);
  const totalCost = usageRows.reduce((sum, r) => sum + Number(r.estimatedCostUsd ?? 0), 0);
  const piStatus = piHealth ? (piHealth.ok ? '可用' : '不可用') : (piHealth === null ? '未能确认' : '正在检查');
  const piStatusColor = piHealth ? (piHealth.ok ? 'var(--ok)' : 'var(--warn)') : 'var(--ink-2)';
  const piDetail = piHealth?.detail || (piHealth?.ok === false ? '请核对 Pi 的安装和版本。' : undefined);

  return (
    <StudioDialog open={open} onClose={onClose} ariaLabel="偏好设置" maxWidthClass="w-[min(880px,calc(100vw-24px))]">
      <div className="flex flex-col sm:flex-row h-[min(680px,calc(100dvh-40px))]">
        {/* Left Navigation Column */}
        <aside className="sm:w-[200px] border-b sm:border-b-0 sm:border-r p-3 flex sm:flex-col gap-1 shrink-0 overflow-x-auto" style={{ borderColor: 'var(--border)', background: 'var(--bg-rail)' }}>
          <div className="hidden sm:block px-2.5 py-1.5 t-body font-semibold" style={{ color: 'var(--ink)' }}>偏好设置</div>
          {([
            ['appearance', '外观与主题', Sun],
            ['models', '模型与运行状态', Cpu],
            ['channels', '通道与安全', Shield],
            ['usage', '用量账本', BarChart3],
          ] as const).map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              onClick={() => setSection(id)}
              className="flex items-center gap-2 px-3 py-2 rounded-[12px] t-sm font-medium whitespace-nowrap tr-fast"
              style={
                section === id
                  ? { background: 'var(--bg-surface)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' }
                  : { color: 'var(--ink-2)' }
              }
            >
              <Icon size={15} strokeWidth={1.6} />
              <span>{label}</span>
            </button>
          ))}
        </aside>

        {/* Right Detail Column */}
        <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
          <div className="px-5 py-3.5 border-b flex items-center justify-between shrink-0" style={{ borderColor: 'var(--border)' }}>
            <span className="t-body font-semibold" style={{ color: 'var(--ink)' }}>
              {section === 'appearance' ? '外观与主题' : section === 'models' ? '模型与运行状态' : section === 'channels' ? '通道与安全' : 'Token 用量账本'}
            </span>
            <form method="dialog">
              <button type="submit" aria-label="关闭设置" className="p-1.5 rounded-full hover-soft" style={{ color: 'var(--ink-2)' }}>
                <X size={16} strokeWidth={1.6} />
              </button>
            </form>
          </div>

          <div className="flex-1 overflow-y-auto clean-scroll p-5 space-y-5">
            {section === 'appearance' && (
              <div className="space-y-4">
                <div className="t-sm" style={{ color: 'var(--ink-2)' }}>
                  Tactile Studio 材质体系支持浅色、暗色与跟随系统三档模式，跨标签页自动同步。
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  {([
                    ['light', '浅色（Studio Light）', '温润单色锌灰，默认日间首选', Sun],
                    ['dark', '暗色（Studio Dark）', '低眩光深炭灰表面，夜间护眼', Moon],
                    ['system', `跟随系统（当前${systemTheme === 'dark' ? '暗色' : '浅色'}）`, '随操作系统外观自动切换', Monitor],
                  ] as const).map(([id, label, desc, Icon]) => {
                    const active = themePreference === id;
                    return (
                      <button
                        key={id}
                        type="button"
                        onClick={() => onThemeChange(id)}
                        className="p-4 rounded-[16px] text-left space-y-1.5 tr-fast tactile"
                        style={{
                          background: active ? 'var(--brand-soft)' : 'var(--bg-soft)',
                          boxShadow: active ? '0 0 0 2px var(--brand)' : 'var(--shadow-btn-secondary)',
                        }}
                      >
                        <Icon size={18} strokeWidth={1.6} style={{ color: active ? 'var(--brand)' : 'var(--ink-2)' }} />
                        <div className="t-sm font-semibold" style={{ color: 'var(--ink)' }}>{label}</div>
                        <div className="t-sm" style={{ color: 'var(--ink-3)' }}>{desc}</div>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {section === 'models' && (
              <div className="space-y-4">
                <div className="studio-well p-4 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-x-3 t-sm">
                    <h3 className="font-semibold" style={{ color: 'var(--ink)' }}>Pi 运行时</h3>
                    <span role="status" style={{ color: piStatusColor }}>{piStatus}</span>
                  </div>
                  {piDetail && <p className="t-sm break-words" style={{ color: 'var(--ink-2)' }}>{piDetail}</p>}
                </div>
                <ProviderPoolPanel settings={settings} onUpdated={(s) => { setSettings(s); onSettingsSaved(); }} />
              </div>
            )}

            {section === 'channels' && (
              <div className="space-y-4">
                {open && setupDoctor && <SetupDoctorCard doctor={setupDoctor} />}
                <ProjectCheckRuleSettings />
                <TelegramSettingsCard />
                <div className="studio-well p-4 space-y-2.5">
                  <div className="t-sm font-semibold" style={{ color: 'var(--ink)' }}>本地控制面 API Token</div>
                  <div className="flex gap-2">
                    <input
                      type="password"
                      value={token}
                      onChange={(e) => setToken(e.target.value)}
                      placeholder="粘贴 .env 中的 PEGAS_API_TOKEN"
                      className="flex-1 min-w-0 px-3.5 py-2 rounded-full t-sm t-mono focus:outline-none"
                      style={{ background: 'var(--bg-surface)', color: 'var(--ink)', boxShadow: 'var(--shadow-btn-secondary)' }}
                    />
                    <button type="button" onClick={() => { setApiToken(token); loadSettings(); onSettingsSaved(); }} className="px-4 py-2 btn-ink t-sm font-medium shrink-0">
                      保存并重连
                    </button>
                  </div>
                </div>
              </div>
            )}

            {section === 'usage' && (
              <div className="space-y-4">
              {onToggleLiveLog && (
                <div className="studio-card p-3.5 flex items-center justify-between gap-3">
                  <div>
                    <div className="t-sm font-medium" style={{ color: 'var(--ink)' }}>开发者观测条（Live Log Ticker）</div>
                    <div className="t-xs" style={{ color: 'var(--ink-3)' }}>默认隐藏；开启后在窗口底部展示最近 40 条实时 SSE 事件流</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={liveLogVisible}
                    onClick={onToggleLiveLog}
                    className="px-3 py-1 rounded-full text-xs font-medium tr-fast shrink-0"
                    style={liveLogVisible ? { background: 'var(--brand)', color: '#fff' } : { background: 'var(--bg-soft)', color: 'var(--ink-2)' }}
                  >
                    {liveLogVisible ? '已开启' : '已隐藏'}
                  </button>
                </div>
              )}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="inline-flex rounded-full p-0.5" style={{ background: 'var(--bg-soft)' }}>
                    {([1, 7, 30] as const).map((d) => (
                      <button
                        key={d}
                        type="button"
                        onClick={() => setDays(d)}
                        className="px-3 py-1 rounded-full t-sm tr-fast"
                        style={days === d ? { background: 'var(--bg-surface)', color: 'var(--ink)', fontWeight: 500, boxShadow: 'var(--shadow-btn-secondary)' } : { color: 'var(--ink-2)' }}
                      >
                        近 {d} 天
                      </button>
                    ))}
                  </div>
                  <div className="inline-flex rounded-full p-0.5" style={{ background: 'var(--bg-soft)' }}>
                    {([['model', '模型'], ['project', '项目'], ['source', '来源'], ['executor', '执行器']] as const).map(([d, lbl]) => (
                      <button
                        key={d}
                        type="button"
                        onClick={() => setDim(d)}
                        className="px-3 py-1 rounded-full t-sm tr-fast"
                        style={dim === d ? { background: 'var(--bg-surface)', color: 'var(--ink)', fontWeight: 500, boxShadow: 'var(--shadow-btn-secondary)' } : { color: 'var(--ink-2)' }}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div className="studio-well p-3.5">
                    <div className="t-sm" style={{ color: 'var(--ink-3)' }}>总 Token</div>
                    <div className="t-heading t-num mt-0.5" style={{ color: 'var(--ink)' }}>{totalTokens.toLocaleString()}</div>
                  </div>
                  <div className="studio-well p-3.5">
                    <div className="t-sm" style={{ color: 'var(--ink-3)' }}>预估费用 (USD)</div>
                    <div className="t-heading t-num mt-0.5" style={{ color: 'var(--ink)' }}>${totalCost.toFixed(4)}</div>
                  </div>
                </div>

                <div className="rounded-[14px] border overflow-x-auto" style={{ borderColor: 'var(--border)' }}>
                  <table className="w-full text-left t-sm">
                    <thead style={{ background: 'var(--bg-soft)', color: 'var(--ink-3)' }}>
                      <tr>
                        <th className="px-3.5 py-2 font-medium">维度</th>
                        <th className="px-3.5 py-2 font-medium">Input</th>
                        <th className="px-3.5 py-2 font-medium">Output</th>
                        <th className="px-3.5 py-2 font-medium">费用 (USD)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y t-num" style={{ borderColor: 'var(--border)' }}>
                      {usageRows.map((r) => (
                        <tr key={r.key}>
                          <td className="px-3.5 py-2 font-medium" style={{ color: 'var(--ink)' }}>{r.label ?? r.key}</td>
                          <td className="px-3.5 py-2 t-mono">{Number(r.inputTokens ?? 0).toLocaleString()}</td>
                          <td className="px-3.5 py-2 t-mono">{Number(r.outputTokens ?? 0).toLocaleString()}</td>
                          <td className="px-3.5 py-2 t-mono">${Number(r.estimatedCostUsd ?? 0).toFixed(4)}</td>
                        </tr>
                      ))}
                      {usageRows.length === 0 && (
                        <tr><td colSpan={4} className="px-3.5 py-6 text-center" style={{ color: 'var(--ink-3)' }}>暂无用量记录</td></tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </StudioDialog>
  );
};
