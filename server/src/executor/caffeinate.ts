import { spawn, type ChildProcess } from 'node:child_process';

// Keeps macOS awake while active runs are executing; releases immediately when idle
export class SleepGuard {
  #proc: ChildProcess | null = null;
  #activeCount = 0;

  acquire(): void {
    this.#activeCount += 1;
    if (this.#activeCount === 1 && process.platform === 'darwin' && !this.#proc) {
      this.#proc = spawn('caffeinate', ['-i', '-s'], { stdio: 'ignore' });
      this.#proc.on('error', () => {
        this.#proc = null;
      });
      this.#proc.on('exit', () => {
        this.#proc = null;
      });
    }
  }

  release(): void {
    this.#activeCount = Math.max(0, this.#activeCount - 1);
    if (this.#activeCount === 0 && this.#proc) {
      this.#proc.kill('SIGTERM');
      this.#proc = null;
    }
  }
}
