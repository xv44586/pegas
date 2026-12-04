import { setTimeout as delay } from 'node:timers/promises';

export function processGroupExists(pid: number, signal: 0 | 'SIGKILL' = 0) {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
}

export async function confirmProcessGroupStopped(pid: number) {
  if (!processGroupExists(pid, 'SIGKILL')) return;
  for (let i = 0; i < 12; i++) {
    if (!processGroupExists(pid)) return;
    await delay(50);
  }
  throw new Error('Could not confirm the process group stopped.');
}
