import type { ExecutorId } from '@pegas/contracts';
import type { ExecutorAdapter } from './adapter.js';

export class ExecutorRegistry {
  readonly #adapters = new Map<ExecutorId, ExecutorAdapter>();

  register(adapter: ExecutorAdapter): void {
    this.#adapters.set(adapter.id, adapter);
  }

  get(id: ExecutorId): ExecutorAdapter {
    const adapter = this.#adapters.get(id);
    if (!adapter) throw new Error(`Executor adapter not registered: ${id}`);
    return adapter;
  }

  listIds(): ExecutorId[] {
    return [...this.#adapters.keys()];
  }

  async anyHealthy(): Promise<boolean> {
    for (const adapter of this.#adapters.values()) {
      const status = await adapter.healthCheck();
      if (status.ok) return true;
    }
    return false;
  }
}
