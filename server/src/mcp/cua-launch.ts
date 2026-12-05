import { spawn, type SpawnOptions } from 'node:child_process';

const waitForRecord = 'IFS= read -r launch <&3 && [ "$launch" = start ] || exit 1; exec 3<&-; exec "$@"';

export function startGatedCua(executable: string, args: string[], options: Pick<SpawnOptions, 'cwd' | 'env'>,
  stdio: ['ignore', 'ignore', 'ignore'] | ['pipe', 'pipe', 'ignore']) {
  // EOF before the grant leaves only the inert launcher. exec preserves the recorded process group.
  const child = spawn('/bin/sh', ['-c', waitForRecord, 'pegas-cua', executable, ...args], {
    ...options, detached: true, stdio: [...stdio, 'pipe'],
  });
  const gate = child.stdio[3];
  if (!gate || !('end' in gate)) throw new Error('CuaDriver launch channel could not be opened.');
  gate.on('error', () => {
    // The child exiting before it reads the gate is handled through the process or protocol failure.
  });
  return {
    child,
    release(record: (pid: number) => void) {
      try {
        if (!child.pid) throw new Error('CuaDriver process could not be started.');
        record(child.pid);
        gate.end('start\n');
      } catch (error) {
        gate.end();
        throw error;
      }
    },
  };
}
