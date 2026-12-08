import React from 'react';
import { CircleAlert, CircleCheck, CircleMinus } from 'lucide-react';
import type { deriveTaskUiState } from '@pegas/contracts';

export type TaskProjection = ReturnType<typeof deriveTaskUiState>;

export function TaskUiIndicator({ projection }: { projection: TaskProjection }) {
  const { state, label, reason, description } = projection;
  const Icon = state === 'blocked' ? CircleAlert : reason === 'completed' ? CircleCheck : CircleMinus;
  return <span role="img" aria-label={label + ' · ' + description} title={description} className="inline-flex shrink-0"
    style={{ color: state === 'blocked' ? 'var(--warn)' : state === 'running' ? 'var(--brand)' : reason === 'completed' ? 'var(--ok)' : 'var(--ink-3)' }}>
    {state === 'running' ? <span aria-hidden="true" className="grid grid-cols-2 gap-0.5 motion-safe:animate-pulse">
      {[0, 1, 2, 3].map((i) => <i key={i} className="h-1 w-1 rounded-full bg-current" />)}
    </span> : <Icon size={14} />}
  </span>;
}
