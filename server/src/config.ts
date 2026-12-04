import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getBridgeAddress } from './bridge/transport.js';

export interface PegasConfig {
  homeDir: string;
  dbPath: string;
  bridgeSocketPath: string;
  chatWorkspaceDir: string;
  executorsDir: string;
  memoryDir: string;
  projectsDir: string;
  toolsDir: string;
  inboxFilesDir: string;
  artifactsDir: string;
  worktreesDir: string;
  tmpDir: string;
  host: string;
  port: number;
  apiToken: string;
  piRpcBinary?: string;
  projectCheckEngine?: { socket: string; binary: string };
  maxConcurrentWorkers: number;
  maxRunUsd: number;
  maxRunToolSteps: number;
  maxDailyUsd: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): PegasConfig {
  const apiToken = (env.PEGAS_API_TOKEN ?? '').trim();
  if (!apiToken) {
    throw new Error('PEGAS_API_TOKEN is required (Fail-Closed auth policy).');
  }
  const rawHome = (env.PEGAS_HOME ?? '').trim();
  const maxRunToolSteps = Number(env.PEGAS_MAX_RUN_STEPS ?? '200');
  if (!Number.isSafeInteger(maxRunToolSteps) || maxRunToolSteps < 1) {
    throw new Error('PEGAS_MAX_RUN_STEPS must be a positive integer.');
  }
  const homeDir = !rawHome ? join(homedir(), '.pegas') : rawHome.startsWith('~/') ? join(homedir(), rawHome.slice(2)) : rawHome;
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const checkSocket = env.PEGAS_V3_CHECKS_SOCKET?.trim();
  const checkBinary = env.PEGAS_V3_CHECKS_DOCKER_BIN?.trim();
  const cfg: PegasConfig = {
    homeDir,
    dbPath: join(homeDir, 'pegas.sqlite'),
    bridgeSocketPath: getBridgeAddress(homeDir),
    chatWorkspaceDir: join(homeDir, 'chat-workspace'),
    executorsDir: join(homeDir, 'executors'),
    memoryDir: join(homeDir, 'memory'),
    projectsDir: join(homeDir, 'projects'),
    toolsDir: join(homeDir, 'tools'),
    inboxFilesDir: join(homeDir, 'inbox-files'),
    artifactsDir: join(homeDir, 'artifacts'),
    worktreesDir: join(homeDir, 'worktrees'),
    tmpDir: join(homeDir, 'tmp'),
    host: env.PEGAS_HOST ?? '127.0.0.1',
    port: Number(env.PEGAS_PORT ?? '4310'),
    apiToken,
    piRpcBinary: env.PEGAS_V3_PI_RPC === '1' ? env.PEGAS_V3_PI_BIN?.trim() || 'pi' : undefined,
    projectCheckEngine: checkSocket && checkBinary ? { socket: checkSocket, binary: checkBinary } : undefined,
    maxConcurrentWorkers: Number(env.PEGAS_MAX_WORKERS ?? '3'),
    maxRunUsd: Number(env.PEGAS_MAX_RUN_USD ?? '1.5'),
    maxRunToolSteps,
    maxDailyUsd: Number(env.PEGAS_MAX_DAILY_USD ?? '5.0'),
  };
  for (const dir of [
    cfg.chatWorkspaceDir,
    cfg.executorsDir,
    cfg.memoryDir,
    cfg.projectsDir,
    cfg.toolsDir,
    cfg.inboxFilesDir,
    cfg.artifactsDir,
    cfg.worktreesDir,
    cfg.tmpDir,
  ]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return cfg;
}
