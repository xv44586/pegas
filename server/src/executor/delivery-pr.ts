import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import type { Manifest } from './delivery-manifest.js';
import type { OpsRepository } from '../storage/repositories/ops-repo.js';
import { HttpError } from '../domain/errors.js';
import { readLocalGit } from './controlled-git.js';

export function githubRepo(root: string) {
  const urls = readLocalGit(root, ['config', '--get-all', 'remote.origin.url']).trim();
  const repo = /^(?:https:\/\/github\.com\/|git@github\.com:)([a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_.-]+?)(?:\.git)?$/.exec(urls)?.[1];
  if (repo && !['.', '..'].includes(repo.split('/')[1]!)) return repo;
}
type GitTree = { sha: string; tree: { path: string; mode: string; sha: string }[]; truncated: boolean };
type Pull = { html_url: string; head: { sha: string } };
type Request = <T>(path: string, body?: unknown) => Promise<T>;
const request: Request = <T>(path: string, body?: unknown) => new Promise<T>((resolve, reject) => {
  const args = ['api', '--hostname', 'github.com', path];
  if (body) args.push('--method', 'POST', '--input', '-');
  const child = execFile('gh', args, { cwd: homedir(), timeout: 25000, maxBuffer: 12 * 1024 * 1024,
    env: { ...process.env, GH_PROMPT_DISABLED: '1' } }, (error, stdout) => {
    if (error) return reject(new HttpError(502, 'github_unavailable', 'GitHub 请求未确认，请检查 gh 登录、仓库权限及网络后重试。'));
    try { resolve(JSON.parse(stdout) as T); } catch { reject(new Error('GitHub 返回无法核对的结果。')); }
  });
  child.stdin?.on('error', () => {});
  child.stdin?.end(body && JSON.stringify(body));
});
const drift = () => new HttpError(409, 'pr_drift', '目标分支或交付分支已变化，已停止创建 PR。');
export async function publishDeliveryPR(ops: OpsRepository, m: Manifest, repo: string, base: string, authorize: () => void, api: Request = request) {
  const prefix = 'repos/' + repo;
  const receiptKey = 'delivery.pr.' + createHash('sha256').update(JSON.stringify([m.digest, repo, base])).digest('hex');
  let receipt = ops.getKv<{ sha: string; baseSha: string; url?: string }>(receiptKey);
  if (receipt?.url) return receipt.url;
  const head = 'pegas/delivery-' + m.digest.slice(0, 24);
  const branch = await api<{ commit: { sha: string; commit: { tree: { sha: string } } } }>(prefix + '/branches/' + encodeURIComponent(base));
  const baseSha = branch.commit.sha;
  if (!receipt) {
    const tree = await api<GitTree>(prefix + '/git/trees/' + branch.commit.commit.tree.sha + '?recursive=1');
    if (tree.truncated) throw drift();
    const entries = [];
    for (const c of m.changes) {
      const item = tree.tree.find(i => i.path === c.path);
      const before = c.before && Buffer.from(c.before.data, 'base64');
      const blob = before && createHash('sha1').update('blob ' + before.length + '\0').update(before).digest('hex');
      if (item ? item.mode !== c.before?.mode || (item.mode !== '040000' && item.sha !== blob) : c.before !== null) throw drift();
      authorize();
      if (item?.mode === '040000' && c.after?.mode !== '040000') {
        const paths = new Set(m.changes.map(change => change.path));
        if (tree.tree.some(entry => entry.path.startsWith(c.path + '/') && entry.mode !== '040000' && !paths.has(entry.path))) throw drift();
      }
      if (c.after?.mode === '040000') continue; // The Git tree is materialized by its children.
      if (m.changes.some(parent => c.path.startsWith(parent.path + '/') && parent.before?.mode === '040000' && parent.after?.mode !== '040000')) continue;
      const next = c.after && await api<{ sha: string }>(prefix + '/git/blobs', { content: c.after.data, encoding: 'base64' });
      entries.push({ path: c.path, type: 'blob', mode: c.after?.mode ?? c.before!.mode, sha: next?.sha ?? null });
    }
    authorize();
    const nextTree = await api<{ sha: string }>(prefix + '/git/trees', { base_tree: tree.sha, tree: entries });
    const commit = await api<{ sha: string }>(prefix + '/git/commits', { message: 'Pegas delivery ' + m.runId, tree: nextTree.sha, parents: [baseSha] });
    receipt = { sha: commit.sha, baseSha };
    ops.setKv(receiptKey, receipt);
  }
  const verifyBase = async () => {
    const latest = await api<{ commit: { sha: string } }>(prefix + '/branches/' + encodeURIComponent(base));
    if (latest.commit.sha !== receipt!.baseSha) throw drift();
    authorize();
  };
  await verifyBase();
  const remote = await api<{ ref: string; object: { sha: string } }[]>(prefix + '/git/matching-refs/heads/' + head);
  const exists = remote.find(r => r.ref === 'refs/heads/' + head);
  if (exists && exists.object.sha !== receipt.sha) throw drift();
  authorize();
  if (!exists) await api(prefix + '/git/refs', { ref: 'refs/heads/' + head, sha: receipt.sha });
  const list = await api<Pull[]>(prefix + '/pulls?state=all&base=' + encodeURIComponent(base) + '&head=' + encodeURIComponent(repo.split('/')[0] + ':' + head));
  authorize();
  if (!list.length) await verifyBase();
  const pr = list[0] ?? await api<Pull>(prefix + '/pulls', { title: 'Pegas 交付 ' + m.runId, base, head, draft: true, body: '交付 Run ' + m.runId });
  if (pr.head.sha !== receipt.sha || !pr.html_url.startsWith('https://github.com/' + repo + '/pull/')) throw drift();
  ops.setKv(receiptKey, { ...receipt, url: pr.html_url });
  return pr.html_url;
}
