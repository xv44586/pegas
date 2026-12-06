import React, { useEffect, useState } from 'react';
import { pegasApi, type PublicTelegramSettings } from '../api/client.js';

export const TelegramSettingsCard: React.FC = () => {
  const [cfg, setCfg] = useState<PublicTelegramSettings | null>(null);
  const [botToken, setBotToken] = useState('');
  const [allowedUserId, setAllowedUserId] = useState('');
  const [proxyUrl, setProxyUrl] = useState('');
  const [apiBaseUrl, setApiBaseUrl] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [notifyBriefing, setNotifyBriefing] = useState(true);
  const [notifyApproval, setNotifyApproval] = useState(true);
  const [notifyDelivery, setNotifyDelivery] = useState(true);
  const [statusMsg, setStatusMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);

  const load = () => {
    pegasApi.getTelegramSettings().then((r) => {
      setCfg(r.telegram);
      setAllowedUserId(r.telegram.allowedUserId);
      setProxyUrl(r.telegram.proxyUrl ?? '');
      setApiBaseUrl(r.telegram.apiBaseUrl ?? '');
      setEnabled(r.telegram.enabled);
      setNotifyBriefing(r.telegram.notifyBriefing);
      setNotifyApproval(r.telegram.notifyApproval);
      setNotifyDelivery(r.telegram.notifyDelivery);
    }).catch(() => setStatusMsg({ ok: false, text: 'Telegram 配置加载失败，请检查服务连接并重新打开设置。' }));
  };

  useEffect(() => {
    load();
  }, []);

  const handleSave = async () => {
    setStatusMsg(null);
    try {
      const res = await pegasApi.updateTelegramSettings({
        enabled,
        ...(botToken.trim() ? { botToken: botToken.trim() } : {}),
        allowedUserId: allowedUserId.trim(),
        proxyUrl: proxyUrl.trim(),
        apiBaseUrl: apiBaseUrl.trim(),
        notifyBriefing,
        notifyApproval,
        notifyDelivery,
      });
      setCfg(res.telegram);
      setBotToken('');
      setStatusMsg({ ok: true, text: 'Telegram 配置已保存' });
    } catch (err) {
      setStatusMsg({ ok: false, text: err instanceof Error ? err.message : '保存失败' });
    }
  };

  const handleTest = async () => {
    setTesting(true);
    setStatusMsg(null);
    try {
      const res = await pegasApi.testTelegramSettings({
        ...(botToken.trim() ? { botToken: botToken.trim() } : {}),
        allowedUserId: allowedUserId.trim(),
        proxyUrl: proxyUrl.trim(),
        apiBaseUrl: apiBaseUrl.trim(),
      });
      setStatusMsg({ ok: res.ok, text: res.detail });
    } catch (err) {
      setStatusMsg({ ok: false, text: err instanceof Error ? err.message : '测试失败' });
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-4 space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="font-semibold text-sm">Telegram 手机端接入</div>
          <div className="text-[11px] text-slate-500 mt-0.5">配置后可在手机端接收每日简报、权限审批提醒与任务交付通知，无需手改 .env。</div>
        </div>
        <label className="inline-flex items-center gap-1.5 text-xs cursor-pointer select-none">
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} className="rounded border-slate-300" />
          <span className={enabled ? 'text-emerald-600 font-medium' : 'text-slate-500'}>{enabled ? '已启用' : '未启用'}</span>
        </label>
      </div>

      <div className="grid gap-2.5 md:grid-cols-2">
        <label className="space-y-1">
          <span className="text-[11px] text-slate-500">Bot Token {cfg?.hasBotToken ? `(已保存: ${cfg.botTokenMasked})` : ''}</span>
          <input
            type="password"
            value={botToken}
            onChange={(e) => setBotToken(e.target.value)}
            placeholder={cfg?.hasBotToken ? '留空保持已保存 Token，或输入新 Token' : '从 @BotFather 获取的 Bot Token'}
            className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-1.5 font-mono text-xs"
          />
        </label>
        <label className="space-y-1">
          <span className="text-[11px] text-slate-500">Allowed User / Chat ID（白名单）</span>
          <input
            value={allowedUserId}
            onChange={(e) => setAllowedUserId(e.target.value)}
            placeholder="你的数字 Telegram User ID，如 123456789"
            className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-1.5 font-mono text-xs"
          />
        </label>
        <label className="space-y-1">
          <span className="text-[11px] text-slate-500">代理地址（可选，支持 HTTP / SOCKS5）</span>
          <input
            value={proxyUrl}
            onChange={(e) => setProxyUrl(e.target.value)}
            placeholder="留空自动读取 HTTPS_PROXY，如 http://127.0.0.1:7890"
            className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-1.5 font-mono text-xs"
          />
        </label>
        <label className="space-y-1">
          <span className="text-[11px] text-slate-500">Telegram API 地址（可选反代镜像）</span>
          <input
            value={apiBaseUrl}
            onChange={(e) => setApiBaseUrl(e.target.value)}
            placeholder="默认 https://api.telegram.org"
            className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-transparent px-3 py-1.5 font-mono text-xs"
          />
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-4 text-[11px] text-slate-600 dark:text-slate-300">
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <input type="checkbox" checked={notifyBriefing} onChange={(e) => setNotifyBriefing(e.target.checked)} />
          <span>推送每日简报</span>
        </label>
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <input type="checkbox" checked={notifyApproval} onChange={(e) => setNotifyApproval(e.target.checked)} />
          <span>推送权限审批提醒</span>
        </label>
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <input type="checkbox" checked={notifyDelivery} onChange={(e) => setNotifyDelivery(e.target.checked)} />
          <span>推送任务交付结果</span>
        </label>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <div className="flex items-center gap-2">
          <button type="button" disabled={!cfg || testing} onClick={() => void handleSave()} className="px-3.5 py-1.5 rounded-lg bg-slate-900 dark:bg-indigo-500 text-white text-xs font-medium hover:opacity-90 disabled:opacity-50">
            保存 Telegram 配置
          </button>
          <button type="button" disabled={!cfg || testing} onClick={() => void handleTest()} className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-slate-700 text-xs hover:bg-slate-50 dark:hover:bg-slate-800 disabled:opacity-50">
            {testing ? '发送中…' : '发送测试消息'}
          </button>
        </div>
        {statusMsg && (
          <span className={`text-[11px] ${statusMsg.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
            {statusMsg.text}
          </span>
        )}
      </div>
    </div>
  );
};
