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
  const [checking, setChecking] = useState(false);
  const [guideFailed, setGuideFailed] = useState(false);
  const active = useRef(false);
  const pendingCheck = useRef<Promise<CuaSetupStatus> | undefined>(undefined);
  const guidePending = useRef(false);

  const refresh = useCallback(async () => {
    await pendingCheck.current;
    if (!active.current || pendingCheck.current) return;
    setChecking(true);
    const check = Promise.resolve().then(() => doctor.status())
      .catch((): CuaSetupStatus => ({ state: 'unreachable' }));
    pendingCheck.current = check;
    const next = await check;
    pendingCheck.current = undefined;
    if (active.current) {
      setStatus(next);
      setChecking(false);
    }
  }, [doctor]);

  async function openGuide() {
    if (guidePending.current) return;
    guidePending.current = true;
    setGuideFailed(false);
    try {
      // The native driver can keep waiting after the user closes its guide.
      await doctor.grant();
    } catch {
      if (active.current) setGuideFailed(true);
    } finally {
      guidePending.current = false;
      void refresh();
    }
  }

  useEffect(() => {
    const refreshOnFocus = () => { void refresh(); };
    active.current = true;
    refreshOnFocus();
    window.addEventListener('focus', refreshOnFocus);
    return () => {
      active.current = false;
      window.removeEventListener('focus', refreshOnFocus);
    };
  }, [refresh]);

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
      {!status && checking && <p className="t-sm" style={{ color: 'var(--ink-3)' }}>正在检查权限…</p>}
      {status && 'accessibility' in status && (
        <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 t-sm">
          <dt>辅助功能</dt>
          <dd style={{ color: status.accessibility ? 'var(--ok)' : 'var(--err)' }}>{status.accessibility ? '已授权' : '待授权'}</dd>
          <dt>屏幕录制</dt>
          <dd style={{ color: status.screenRecording ? 'var(--ok)' : 'var(--err)' }}>{status.screenRecording ? '已授权' : '待授权'}</dd>
        </dl>
      )}
      {guideFailed && (
        <p role="alert" className="t-sm" style={{ color: 'var(--err)' }}>暂时无法打开授权引导。请重试。</p>
      )}
      {showInstall && (
        <p className="t-sm" style={{ color: 'var(--ink-2)' }}>解压后，将 CuaDriver.app 移到「应用程序」。</p>
      )}
      <div className="flex flex-wrap gap-2">
        {showGuide && (
          <button type="button" className="btn-sec px-3 py-1.5 t-sm" onClick={() => { void openGuide(); }}>打开授权引导</button>
        )}
        {showInstall && (
          <a className="btn-sec px-3 py-1.5 t-sm" href={driverArchive}
            target="_blank" rel="noreferrer">下载 CuaDriver {driverVersion}</a>
        )}
        <button type="button" className="btn-sec px-3 py-1.5 t-sm" aria-disabled={checking}
          onClick={() => { if (!checking) void refresh(); }}>重新检查权限</button>
      </div>
    </section>
  );
}
