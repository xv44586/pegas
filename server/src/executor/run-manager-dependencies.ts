import type { SseHub } from '../api/sse-hub.js';
import type { LocalBridgeServer } from '../bridge/local-bridge.js';
import type { PegasConfig } from '../config.js';
import type { ContextAssembler } from '../domain/context-assembler.js';
import type { MemoryService } from '../domain/memory-service.js';
import type { RoleProfileLoader } from '../domain/profile-loader.js';
import type { SettingsService } from '../domain/settings-service.js';
import type { TaskWatchdog } from '../domain/task-watchdog.js';
import type { AlwaysOnRepository } from '../storage/repositories/always-on-repo.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import type { ProjectRepository } from '../storage/repositories/project-repo.js';
import type { TaskRepository } from '../storage/repositories/task-repo.js';
import type { SleepGuard } from './caffeinate.js';
import type { PortAllocator } from './port-allocator.js';
import type { ExecutorRegistry } from './registry.js';
import type { WorktreeManager } from './worktree-manager.js';

export interface RunManagerDependencies {
  stores: {
    projects: ProjectRepository;
    tasks: TaskRepository;
    ops: OpsRepository;
    settings?: SettingsService;
    alwaysOn?: AlwaysOnRepository;
    profiles?: RoleProfileLoader;
    memoryService?: MemoryService;
  };
  runtime: {
    config: PegasConfig;
    executors: ExecutorRegistry;
    contextAssembler?: ContextAssembler;
    bridge?: LocalBridgeServer;
  };
  workspace?: {
    ports?: PortAllocator;
    worktrees?: WorktreeManager;
  };
  control: {
    sse: SseHub;
    sleepGuard?: SleepGuard;
    onNotify?: (kind: 'approval' | 'delivery', text: string) => void;
    watchdog?: TaskWatchdog;
  };
}
