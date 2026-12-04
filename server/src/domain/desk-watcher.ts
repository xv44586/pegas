import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import { join } from 'node:path';
import type { DeskConfig, DeskDiff, DeskSnapshot } from '@pegas/contracts';
import type { DeskRepository } from '../storage/repositories/desk-repo.js';

export interface DeskDirScan {
  subdir: string;
  targetDir: string;
  ruleText: string;
  ruleHash: string;
  filesHash: string;
  manifest: Record<string, string>;
}

export interface DeskTriggerEvent {
  desk: DeskConfig;
  scan: DeskDirScan;
  prev: DeskSnapshot | null;
  diff: DeskDiff;
}

const IGNORED_NAMES = new Set(['node_modules', '.git', '.DS_Store']);

function sha256Hex16(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

export function scanSingleDeskDir(
  rootDir: string,
  subdir: string,
  rulesFilename: string,
  outputDirname: string,
): DeskDirScan | null {
  const targetDir = subdir === '.' ? rootDir : join(rootDir, subdir);
  if (!existsSync(targetDir)) return null;
  const st = lstatSync(targetDir);
  if (st.isSymbolicLink() || !st.isDirectory()) return null;

  const rulePath = join(targetDir, rulesFilename);
  if (!existsSync(rulePath)) return null;
  const ruleSt = lstatSync(rulePath);
  if (ruleSt.isSymbolicLink() || !ruleSt.isFile()) return null;
  const ruleText = readFileSync(rulePath, 'utf-8').trim();
  if (!ruleText) return null;

  const manifest: Record<string, string> = {};
  const entries = readdirSync(targetDir).sort();
  for (const name of entries) {
    if (name.startsWith('.') || name === rulesFilename || name === outputDirname || IGNORED_NAMES.has(name)) {
      continue;
    }
    const full = join(targetDir, name);
    try {
      const entrySt = lstatSync(full);
      if (entrySt.isSymbolicLink()) continue;
      manifest[name] = `${entrySt.size}:${Math.round(entrySt.mtimeMs)}`;
    } catch {
      continue;
    }
  }

  const serialized = Object.entries(manifest)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${v}`)
    .join('\n');

  return {
    subdir,
    targetDir,
    ruleText,
    ruleHash: sha256Hex16(ruleText),
    filesHash: sha256Hex16(serialized),
    manifest,
  };
}

export function scanDeskDirectoryTree(desk: DeskConfig): DeskDirScan[] {
  if (!existsSync(desk.dir_path)) return [];
  const rootSt = lstatSync(desk.dir_path);
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return [];

  const results: DeskDirScan[] = [];
  const rootScan = scanSingleDeskDir(desk.dir_path, '.', desk.rules_filename, desk.output_dirname);
  if (rootScan) results.push(rootScan);

  for (const name of readdirSync(desk.dir_path).sort()) {
    if (name.startsWith('.') || name === desk.output_dirname || IGNORED_NAMES.has(name)) continue;
    const subPath = join(desk.dir_path, name);
    try {
      const st = lstatSync(subPath);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
    } catch {
      continue;
    }
    const subScan = scanSingleDeskDir(desk.dir_path, name, desk.rules_filename, desk.output_dirname);
    if (subScan) results.push(subScan);
  }
  return results;
}

export function computeDeskDiff(prevManifestJson: string | null, nextManifest: Record<string, string>): DeskDiff {
  let prev: Record<string, string> = {};
  if (prevManifestJson) {
    try {
      prev = JSON.parse(prevManifestJson) as Record<string, string>;
    } catch {
      prev = {};
    }
  }
  const added: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];

  for (const [k, v] of Object.entries(nextManifest)) {
    if (!(k in prev)) added.push(k);
    else if (prev[k] !== v) modified.push(k);
  }
  for (const k of Object.keys(prev)) {
    if (!(k in nextManifest)) removed.push(k);
  }
  return { added, modified, removed };
}

export class DeskWatcher {
  readonly #runningKeys = new Set<string>();
  readonly #lastManualTrigger = new Map<string, number>();
  readonly #lastObservedFingerprint = new Map<string, string>();
  readonly #pollTimers = new Map<string, ReturnType<typeof setTimeout>>();
  readonly #fsWatchers = new Map<string, FSWatcher>();
  readonly #debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly repo: DeskRepository,
    private readonly onTrigger: (event: DeskTriggerEvent) => Promise<void>,
    private readonly manualCooldownMs = 120_000,
    private readonly onObserve?: (event: DeskTriggerEvent) => void,
  ) {}

  get activeScans(): number { return this.#runningKeys.size; }

  start(): number {
    const recovered = this.repo.recoverInterruptedSnapshots(Date.now());
    for (const desk of this.repo.listDesks()) {
      if (desk.enabled === 1 && desk.dispatch_mode !== 'off') this.#attachDesk(desk);
    }
    return recovered;
  }

  reloadDesk(deskId: string): void {
    this.#detachDesk(deskId);
    const desk = this.repo.getDesk(deskId);
    if (desk && desk.enabled === 1 && desk.dispatch_mode !== 'off') this.#attachDesk(desk);
  }

  stop(): void {
    for (const id of [...this.#pollTimers.keys(), ...this.#fsWatchers.keys()]) {
      this.#detachDesk(id);
    }
  }

  async triggerNow(deskId: string, options?: { force?: boolean }): Promise<{ ok: boolean; triggered: number; observed: number; reason?: string }> {
    const desk = this.repo.getDesk(deskId);
    if (!desk) return { ok: false, triggered: 0, observed: 0, reason: 'Desk not found' };
    if (desk.dispatch_mode === 'off') {
      return { ok: true, triggered: 0, observed: 0, reason: 'Desk dispatch_mode is off.' };
    }
    const now = Date.now();
    const last = this.#lastManualTrigger.get(deskId) ?? 0;
    if (!options?.force && now - last < this.manualCooldownMs) {
      return { ok: false, triggered: 0, observed: 0, reason: 'Manual trigger cooldown active (2m).' };
    }
    this.#lastManualTrigger.set(deskId, now);
    let observed = 0;
    const triggered = await this.scanDesk(desk, () => { observed += 1; }, Boolean(options?.force));
    return { ok: true, triggered, observed };
  }

  async scanDesk(desk: DeskConfig, onObservedHit?: () => void, forceObserve = false): Promise<number> {
    if (desk.dispatch_mode === 'off') return 0;
    const scans = scanDeskDirectoryTree(desk);
    let triggered = 0;
    const nowMs = Date.now();

    for (const scan of scans) {
      const lockKey = `${desk.id}:${scan.subdir}`;
      if (this.#runningKeys.has(lockKey)) continue;

      const prev = this.repo.getSnapshot(desk.id, scan.subdir);
      // Do not re-trigger while awaiting human approval on this Desk subdir (P0-1)
      if (prev && prev.status === 'in_progress' && prev.progress === 'waiting_approval') {
        this.repo.touchSnapshotChecked(desk.id, scan.subdir, nowMs);
        continue;
      }

      const ruleChanged = !prev || prev.rule_hash !== scan.ruleHash;
      const filesChanged = !prev || prev.files_hash !== scan.filesHash;

      // Deterministic 0-Token short-circuit when unchanged and not in_progress
      if (!ruleChanged && !filesChanged && prev.status !== 'in_progress' && prev.status !== 'interrupted') {
        this.repo.touchSnapshotChecked(desk.id, scan.subdir, nowMs);
        continue;
      }

      const diff = computeDeskDiff(prev?.files_manifest_json ?? null, scan.manifest);
      if (desk.dispatch_mode === 'observe') {
        const fp = `${scan.ruleHash}:${scan.filesHash}`;
        if (!forceObserve && this.#lastObservedFingerprint.get(lockKey) === fp) {
          if (prev) this.repo.touchSnapshotChecked(desk.id, scan.subdir, nowMs);
          continue;
        }
        this.#lastObservedFingerprint.set(lockKey, fp);
        if (prev) this.repo.touchSnapshotChecked(desk.id, scan.subdir, nowMs);
        onObservedHit?.();
        this.onObserve?.({ desk, scan, prev, diff });
        continue;
      }
      this.#lastObservedFingerprint.delete(lockKey);
      this.#runningKeys.add(lockKey);
      triggered += 1;
      try {
        await this.onTrigger({ desk, scan, prev, diff });
      } finally {
        this.#runningKeys.delete(lockKey);
      }
    }
    return triggered;
  }

  #attachDesk(desk: DeskConfig): void {
    if (desk.trigger_mode === 'fs_watch') {
      if (!existsSync(desk.dir_path)) return;
      try {
        const w = watch(desk.dir_path, { persistent: false }, (_ev, filename) => {
          const name = filename ? String(filename) : '';
          if (name.startsWith('.') || name === desk.output_dirname) return;
          const prevTimer = this.#debounceTimers.get(desk.id);
          if (prevTimer) clearTimeout(prevTimer);
          const t = setTimeout(() => {
            this.#debounceTimers.delete(desk.id);
            const latest = this.repo.getDesk(desk.id);
            if (latest && latest.enabled === 1) void this.scanDesk(latest);
          }, desk.debounce_ms);
          t.unref();
          this.#debounceTimers.set(desk.id, t);
        });
        this.#fsWatchers.set(desk.id, w);
      } catch {
        // Ignore watch errors on unsupported paths
      }
      return;
    }

    const scheduleNext = () => {
      const intervalMs = Math.max(60_000, desk.interval_min * 60_000);
      const delay = intervalMs - (Date.now() % intervalMs);
      const timer = setTimeout(async () => {
        const latest = this.repo.getDesk(desk.id);
        if (!latest || latest.enabled !== 1 || latest.dispatch_mode === 'off') return;
        try {
          await this.scanDesk(latest);
        } catch {
          // Keep poll schedule alive across transient scan errors
        } finally {
          if (this.#pollTimers.has(desk.id)) scheduleNext();
        }
      }, delay);
      timer.unref();
      this.#pollTimers.set(desk.id, timer);
    };
    scheduleNext();
  }

  #detachDesk(deskId: string): void {
    const pt = this.#pollTimers.get(deskId);
    if (pt) {
      clearTimeout(pt);
      this.#pollTimers.delete(deskId);
    }
    const dt = this.#debounceTimers.get(deskId);
    if (dt) {
      clearTimeout(dt);
      this.#debounceTimers.delete(deskId);
    }
    const fw = this.#fsWatchers.get(deskId);
    if (fw) {
      fw.close();
      this.#fsWatchers.delete(deskId);
    }
  }
}
