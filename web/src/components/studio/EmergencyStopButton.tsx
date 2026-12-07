import React, { useEffect, useState } from 'react';
import { Square } from 'lucide-react';
import type { Task } from '@pegas/contracts';
import { pegasApi, type EmergencyStatus } from '../../api/client.js';

export interface EmergencyStopButtonProps {
  tasks: Task[];
  onRefresh: () => void;
}

export const EmergencyStopButton: React.FC<EmergencyStopButtonProps> = ({ tasks, onRefresh }) => {
  const [emergency, setEmergency] = useState<EmergencyStatus | null>(null);
  const [stopping, setStopping] = useState(false);
  const [stopUnconfirmed, setStopUnconfirmed] = useState(false);

  const runningCount = tasks.filter((t) => t.status === 'running' || t.status === 'queued').length;
  const cuaActive = Boolean(emergency?.cuaOccupied) || emergency?.phase === 'stop_failed';
  const paused = Boolean(emergency && emergency.phase !== 'running');

  useEffect(() => {
    if (runningCount === 0 && !cuaActive && !paused) return;
    const ctrl = new AbortController();
    pegasApi.getEmergencyStatus(ctrl.signal).then((next) => {
      setEmergency(next);
      if (next.phase !== 'running') setStopUnconfirmed(false);
    }).catch((err) => {
      console.warn('[pegas] getEmergencyStatus failed:', err);
    });
    return () => ctrl.abort();
  }, [runningCount, cuaActive, paused]);

  if (runningCount === 0 && !cuaActive && !paused && !stopUnconfirmed) return null;

  if (paused && emergency) {
    return (
      <span
        role="status"
        data-testid="emergency-stop-button"
        className="inline-flex items-center px-2.5 py-1 rounded-full t-xs font-medium shrink-0"
        style={{ background: 'var(--danger-soft)', color: 'var(--danger)' }}
      >
        {emergency.message || '已触发全局急停'}
      </span>
    );
  }

  const handleStop = async () => {
    setStopping(true);
    setStopUnconfirmed(false);
    try {
      const next = await pegasApi.emergencyStop();
      setEmergency(next);
      onRefresh();
    } catch (err) {
      setStopUnconfirmed(true);
      console.warn('[pegas] emergencyStop failed:', err);
    } finally {
      setStopping(false);
    }
  };

  return (
    <button
      type="button"
      disabled={stopping}
      onClick={() => void handleStop()}
      title={cuaActive ? '桌面操控活跃中，点击全部急停 (⌘⇧.)' : `停止正在进行的 ${runningCount} 项任务 (⌘⇧.)`}
      aria-label={cuaActive ? '桌面操控全部急停' : '全部停止'}
      data-testid="emergency-stop-button"
      className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-full t-xs font-medium tr-fast tactile shrink-0 disabled:opacity-50"
      style={{
        background: 'var(--danger-soft)',
        color: 'var(--danger)',
        boxShadow: cuaActive || stopUnconfirmed ? '0 0 0 1px var(--danger)' : undefined,
      }}
    >
      <Square size={11} strokeWidth={2} className="shrink-0" />
      <span>{stopping ? '停止中' : stopUnconfirmed ? '急停未确认，重试' : cuaActive ? '急停' : `停止 (${runningCount})`}</span>
    </button>
  );
};
