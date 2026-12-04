import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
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
  piRpcEntry?: string;
  projectCheckEngine?: { socket: string; binary: string };
  maxConcurrentWorkers: number;
  maxRunUsd: number;
  maxRunToolSteps: number;
  maxDailyUsd: number;
}

export function pegasHomeDir(env: NodeJS.ProcessEnv) {
  const rawHome = (env.PEGAS_HOME ?? '').trim();
  if (!rawHome) return join(homedir(), '.pegas');
  if (rawHome.startsWith('~/')) return join(homedir(), rawHome.slice(2));
  return rawHome;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): PegasConfig {
  const apiToken = (env.PEGAS_API_TOKEN ?? '').trim();
  if (!apiToken) {
    throw new Error('PEGAS_API_TOKEN is required (Fail-Closed auth policy).');
  }
  const maxRunToolSteps = Number(env.PEGAS_MAX_RUN_STEPS ?? '200');
  if (!Number.isSafeInteger(maxRunToolSteps) || maxRunToolSteps < 1) {
    throw new Error('PEGAS_MAX_RUN_STEPS must be a positive integer.');
  }
  const homeDir = pegasHomeDir(env);
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  const checkSocket = env.PEGAS_V3_CHECKS_SOCKET?.trim();
  const checkBinary = env.PEGAS_V3_CHECKS_DOCKER_BIN?.trim();
  const piRpcEnabled = env.PEGAS_V3_PI_RPC === '1';
  const piRpcEntry = piRpcEnabled ? env.PEGAS_V3_PI_ENTRY?.trim() : undefined;
  if (piRpcEntry && (!isAbsolute(piRpcEntry) || !process.versions.electron || env.ELECTRON_RUN_AS_NODE !== '1')) {
    throw new Error('Bundled Pi requires an absolute CLI entry and the desktop Node runtime.');
  }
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
    piRpcBinary: piRpcEnabled ? (piRpcEntry ? process.execPath : env.PEGAS_V3_PI_BIN?.trim() || 'pi') : undefined,
    piRpcEntry,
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
