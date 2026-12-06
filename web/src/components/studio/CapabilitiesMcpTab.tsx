import React, { useCallback, useEffect, useState } from 'react';
import { Cpu, Plug, RefreshCw, ShieldAlert } from 'lucide-react';
import { pegasApi } from '../../api/client.js';

interface McpServerEntry {
  id: string;
  transport: string;
  builtin: boolean;
  taintsRun: boolean;
  exclusiveResource: string;
  description: string;
  readTools: string[];
  writeTools: string[];
}

interface CapabilityEntry {
  name: string;
  status: string;
  path: string | null;
}

export const CapabilitiesMcpTab: React.FC = () => {
  const [servers, setServers] = useState<McpServerEntry[]>([]);
  const [capabilities, setCapabilities] = useState<CapabilityEntry[]>([]);
  const [registryPath, setRegistryPath] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(() => {
    setLoading(true);
    setError('');
    pegasApi.listMcpServers()
      .then((res) => {
        setServers(res.servers);
        setCapabilities(res.capabilities);
        setRegistryPath(res.registryPath);
      })
      .catch((err) => setError(err instanceof Error ? err.message : '暂时无法加载 MCP 与工具状态。'))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => { load(); }, [load]);

  return (
    <div className="h-full overflow-y-auto clean-scroll px-5 py-5">
      <div className="max-w-[820px] mx-auto space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="t-body font-semibold" style={{ color: 'var(--ink)' }}>外部 MCP 服务</div>
            <p className="t-xs m-0 mt-0.5" style={{ color: 'var(--ink-3)' }}>
              配置文件：<span className="t-mono">{registryPath || '~/.pegas/registry.yaml'}</span>（权限须为当前用户独占读写，外部工具调用自动标记污点与写审批）。
            </p>
          </div>
          <button type="button" onClick={load} disabled={loading} className="inline-flex items-center gap-1.5 px-3 py-1.5 btn-sec t-xs">
            <RefreshCw size={12} className={loading ? 'spin-subtle' : ''} />
            <span>刷新</span>
          </button>
        </div>

        {error && <p role="alert" className="t-sm" style={{ color: 'var(--danger)' }}>{error}</p>}

        {loading && servers.length === 0 ? (
          <div className="studio-well py-8 text-center t-sm" style={{ color: 'var(--ink-3)' }}>正在读取 MCP 注册表…</div>
        ) : servers.length === 0 ? (
          <div className="studio-well py-8 px-6 text-center space-y-1.5">
            <Plug size={19} className="mx-auto" style={{ color: 'var(--ink-3)' }} />
            <div className="t-sm font-medium" style={{ color: 'var(--ink)' }}>尚未登记外部 MCP 服务</div>
            <p className="t-xs m-0" style={{ color: 'var(--ink-3)' }}>
              可在 <span className="t-mono">{registryPath || '~/.pegas/registry.yaml'}</span> 中配置 <span className="t-mono">mcpServers</span>、<span className="t-mono">playwright</span> 或 <span className="t-mono">cua</span>。
            </p>
          </div>
        ) : (
          <div className="space-y-2.5">
            {servers.map((srv) => (
              <div key={srv.id} className="rounded-[14px] border px-4 py-3 space-y-2" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="t-sm font-semibold t-mono" style={{ color: 'var(--ink)' }}>{srv.id}</span>
                    <span className="px-2 py-0.5 rounded-full text-[11px] t-mono studio-well" style={{ color: 'var(--ink-2)' }}>{srv.transport}</span>
                    {srv.builtin && (
                      <span className="px-2 py-0.5 rounded-full text-[11px]" style={{ background: 'var(--brand-soft)', color: 'var(--brand)' }}>内置</span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {srv.taintsRun && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px]" style={{ background: 'var(--warn-soft)', color: 'var(--warn)' }}>
                        <ShieldAlert size={11} />
                        <span>taintsRun</span>
                      </span>
                    )}
                    {srv.exclusiveResource !== 'none' && (
                      <span className="px-2 py-0.5 rounded-full text-[11px] studio-well" style={{ color: 'var(--ink-3)' }}>
                        单槽锁: {srv.exclusiveResource}
                      </span>
                    )}
                  </div>
                </div>
                {srv.description && <p className="t-xs m-0" style={{ color: 'var(--ink-2)' }}>{srv.description}</p>}
                <div className="flex flex-wrap gap-1.5 text-[11px] t-mono">
                  {srv.readTools.map((t) => (
                    <span key={`r:${t}`} className="px-1.5 py-0.5 rounded studio-well" style={{ color: 'var(--ink-2)' }}>读: {t}</span>
                  ))}
                  {srv.writeTools.map((t) => (
                    <span key={`w:${t}`} className="px-1.5 py-0.5 rounded" style={{ background: 'var(--warn-soft)', color: 'var(--warn)' }}>写: {t}</span>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}

        <div className="pt-2 space-y-2.5">
          <div className="flex items-center gap-2 t-body font-semibold" style={{ color: 'var(--ink)' }}>
            <Cpu size={15} style={{ color: 'var(--brand)' }} />
            <span>本机运行时与内置工具探针</span>
          </div>
          {capabilities.length === 0 ? (
            <div className="studio-well py-6 text-center t-xs" style={{ color: 'var(--ink-3)' }}>暂无探针记录</div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {capabilities.map((cap) => {
                const ok = cap.status === 'ready' || cap.status === 'available' || cap.status === 'ok';
                return (
                  <div key={cap.name} className="rounded-[12px] border px-3.5 py-2.5 flex items-center justify-between gap-2" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}>
                    <div className="min-w-0">
                      <div className="t-xs font-semibold truncate" style={{ color: 'var(--ink)' }}>{cap.name}</div>
                      {cap.path && <div className="text-[11px] t-mono truncate" style={{ color: 'var(--ink-3)' }}>{cap.path}</div>}
                    </div>
                    <span
                      className="px-2 py-0.5 rounded-full text-[11px] font-medium shrink-0"
                      style={ok ? { background: 'var(--ok-soft)', color: 'var(--ok)' } : { background: 'var(--bg-soft)', color: 'var(--ink-3)' }}
                    >
                      {cap.status}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
