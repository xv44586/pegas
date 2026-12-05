import { useCallback, useEffect, useRef, useState } from 'react';
import type { CuaSetupStatus } from '@pegas/contracts';
import type { PegasDesktopBridge } from '../../api/client.js';

const driverVersion = '0.67.0';
const driverArchive = `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${driverVersion}/cua-driver-rs-${driverVersion}-darwin-universal.tar.gz`;

const statusText: Record<CuaSetupStatus['state'], string> = {
  missing: '尚未安装独立版 CuaDriver。',
  untrusted: '无法验证 CuaDriver 的签名。',
  incompatible: `当前 Pegas 仅支持 CuaDriver ${driverVersion}。`,
  unreachable: '暂时无法检查 CuaDriver。请重试。',
  unknown: '暂时无法确认 CuaDriver 的系统权限。',
  missing_permissions: '请在 macOS 系统设置中开启所缺的权限。',
  granted: 'CuaDriver 的两项系统权限已授权。',
};

type Doctor = NonNullable<PegasDesktopBridge['setupDoctor']>;

export function SetupDoctorCard({ doctor }: { doctor: Doctor }) {
  const [status, setStatus] = useState<CuaSetupStatus>();
  const [operation, setOperation] = useState<keyof Doctor>();
  const active = useRef(false);
  const busy = useRef(false);

  const request = useCallback(async (action: keyof Doctor) => {
    if (busy.current) return;
    busy.current = true;
    setOperation(action);
    try {
      const next = await doctor[action]();
      if (active.current) setStatus(next);
    } catch {
      if (active.current) setStatus({ state: 'unreachable' });
    } finally {
      busy.current = false;
      if (active.current) setOperation(undefined);
    }
  }, [doctor]);

  useEffect(() => {
    const refresh = () => { void request('status'); };
    active.current = true;
    refresh();
    window.addEventListener('focus', refresh);
    return () => {
      active.current = false;
      window.removeEventListener('focus', refresh);
    };
  }, [request]);

  const showGuide = status && 'version' in status;
  const showInstall = status?.state === 'missing' || status?.state === 'incompatible' || status?.state === 'untrusted';

  return (
    <section className="studio-well p-4 space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="t-sm font-semibold">桌面操控权限</h2>
        {status && 'version' in status && <span className="t-sm" style={{ color: 'var(--ink-3)' }}>CuaDriver {status.version}</span>}
      </div>
      <p role="status" className="t-sm" style={{ color: 'var(--ink-2)' }}>
        {status ? statusText[status.state] : ''}
      </p>
      {!status && operation === 'status' && <p className="t-sm" style={{ color: 'var(--ink-3)' }}>正在检查权限…</p>}
      {status && 'accessibility' in status && (
        <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 t-sm">
          <dt>辅助功能</dt>
          <dd style={{ color: status.accessibility ? 'var(--ok)' : 'var(--err)' }}>{status.accessibility ? '已授权' : '待授权'}</dd>
          <dt>屏幕录制</dt>
          <dd style={{ color: status.screenRecording ? 'var(--ok)' : 'var(--err)' }}>{status.screenRecording ? '已授权' : '待授权'}</dd>
        </dl>
      )}
      {operation === 'grant' && (
        <p className="t-sm" style={{ color: 'var(--ink-2)' }}>在系统设置完成授权后，回到 Pegas 查看结果。</p>
      )}
      {showInstall && (
        <p className="t-sm" style={{ color: 'var(--ink-2)' }}>解压后，将 CuaDriver.app 移到「应用程序」。</p>
      )}
      <div className="flex flex-wrap gap-2">
        {showGuide && (
          <button type="button" className="btn-sec px-3 py-1.5 t-sm" aria-disabled={Boolean(operation)}
            onClick={() => { void request('grant'); }}>
            {operation === 'grant' ? '正在引导授权…' : '打开授权引导'}
          </button>
        )}
        {showInstall && (
          <a className="btn-sec px-3 py-1.5 t-sm" href={driverArchive}
            target="_blank" rel="noreferrer">下载 CuaDriver {driverVersion}</a>
        )}
        <button type="button" className="btn-sec px-3 py-1.5 t-sm" aria-disabled={Boolean(operation)}
          onClick={() => { void request('status'); }}>重新检查权限</button>
      </div>
    </section>
  );
}
