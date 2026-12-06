import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createWorkspaceFile, deleteWorkspaceFile, searchWorkspaceText } from '../server/src/bridge/workspace-fs-extras.js';
import { WorkspaceToolSession } from '../server/src/bridge/workspace-tools.js';
import { piWorkspaceTools } from '../server/src/executor/adapters/pi-workspace-extension.js';

function makeTempDir(prefix: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

describe('AO-05: Workspace FS tools (create_file, delete_file, search_text)', () => {
  it('supports create_file, search_text, and delete_file while blocking protected paths and symlinks', () => {
    const dir = makeTempDir('pegas-ao05-fs-');
    try {
      const created = createWorkspaceFile(dir, 'src/hello.ts', 'export const greeting = "hello pegas";\n', false);
      expect(created.path).toBe('src/hello.ts');
      expect(created.bytes).toBeGreaterThan(0);
      expect(readFileSync(join(dir, 'src/hello.ts'), 'utf8')).toContain('hello pegas');

      // Refuses overwrite
      expect(() => createWorkspaceFile(dir, 'src/hello.ts', 'overwrite', false)).toThrow(/already exists/);
      // Refuses protected .env
      expect(() => createWorkspaceFile(dir, '.env', 'SECRET=1', false)).toThrow();

      // Search finds match
      const found = searchWorkspaceText(dir, 'pegas', undefined, false);
      expect(found.matches).toEqual([
        { path: 'src/hello.ts', line: 1, preview: 'export const greeting = "hello pegas";' },
      ]);

      // Refuses deleting symlink
      const outside = makeTempDir('pegas-ao05-out-');
      try {
        writeFileSync(join(outside, 'secret.txt'), 'secret');
        symlinkSync(join(outside, 'secret.txt'), join(dir, 'link.txt'));
        expect(() => deleteWorkspaceFile(dir, 'link.txt', false)).toThrow();
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }

      // Deletes ordinary file cleanly
      expect(deleteWorkspaceFile(dir, 'src/hello.ts', false)).toEqual({ path: 'src/hello.ts', deleted: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects NUL bytes, secrets, and manual.md in create_file and delete_file', () => {
    const dir = makeTempDir('pegas-ao05-sec-');
    try {
      // NUL byte rejection
      expect(() => createWorkspaceFile(dir, 'bin.txt', 'hello\0world', false)).toThrow(/UTF-8 text only/);

      // Secret rejection aligned with edit_file PrivacyMasker invariant
      expect(() => createWorkspaceFile(dir, 'leak.txt', 'token = sk-1234567890abcdef1234567890abcdef', false)).toThrow();
      expect(() => createWorkspaceFile(dir, 'key.txt', '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0B\n-----END PRIVATE KEY-----', false)).toThrow();

      // manual.md blocked in create_file (root and nested, case-insensitive)
      expect(() => createWorkspaceFile(dir, 'manual.md', '# L1 manual', false)).toThrow();
      expect(() => createWorkspaceFile(dir, 'docs/MANUAL.MD', '# L1 manual', false)).toThrow();

      // manual.md blocked in delete_file
      writeFileSync(join(dir, 'manual.md'), 'user manual');
      expect(() => deleteWorkspaceFile(dir, 'manual.md', false)).toThrow();
      expect(readFileSync(join(dir, 'manual.md'), 'utf8')).toBe('user manual');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('wires search_text in read-only mode and create_file/delete_file in writable mode via WorkspaceToolSession', () => {
    expect(piWorkspaceTools(true)).toEqual(['list_dir', 'read_file', 'search_text', 'run_command']);
    expect(piWorkspaceTools(false)).toEqual(['list_dir', 'read_file', 'search_text', 'edit_file', 'create_file', 'delete_file', 'run_command']);

    const dir = makeTempDir('pegas-ao05-wt-');
    const ext = makeTempDir('pegas-ao05-ext-');
    try {
      let reserved = 0;
      let canEdit = true;
      let tainted = false;
      const tools = new WorkspaceToolSession({
        authorize: () => ({ root: dir, canEdit }),
        authorizeExternal: (alias) => (alias === 'ext' ? ext : ''),
        requiresReview: () => tainted,
        reserve: () => { reserved += 1; },
      });

      const resCreate = tools.run({ callId: 'c1', tool: 'create_file', args: { path: 'notes.txt', content: 'alpha beta' } });
      expect(resCreate.ok).toBe(true);
      const resSearch = tools.run({ callId: 'c2', tool: 'search_text', args: { query: 'beta' } });
      expect(resSearch.ok).toBe(true);

      // Tainted run blocks create_file and delete_file
      tainted = true;
      const resTaintedCreate = tools.run({ callId: 'c-taint-create', tool: 'create_file', args: { path: 'tainted.txt', content: 'x' } });
      expect(resTaintedCreate).toMatchObject({ ok: false, error: 'workspace_review_required' });
      const resTaintedDelete = tools.run({ callId: 'c-taint-delete', tool: 'delete_file', args: { path: 'notes.txt' } });
      expect(resTaintedDelete).toMatchObject({ ok: false, error: 'workspace_review_required' });
      tainted = false;

      // External root blocks create_file and delete_file
      const resExtCreate = tools.run({ callId: 'c-ext-create', tool: 'create_file', args: { root: 'ext', path: 'a.txt', content: 'x' } });
      expect(resExtCreate).toMatchObject({ ok: false, error: 'workspace_review_required' });

      // Read-only mode blocks create_file/delete_file but still allows search_text
      canEdit = false;
      expect(tools.run({ callId: 'c-ro-search', tool: 'search_text', args: { query: 'alpha' } }).ok).toBe(true);
      expect(tools.run({ callId: 'c-ro-create', tool: 'create_file', args: { path: 'ro.txt', content: 'x' } })).toMatchObject({ ok: false, error: 'workspace_read_only' });
      expect(tools.run({ callId: 'c-ro-delete', tool: 'delete_file', args: { path: 'notes.txt' } })).toMatchObject({ ok: false, error: 'workspace_read_only' });

      canEdit = true;
      const resDelete = tools.run({ callId: 'c3', tool: 'delete_file', args: { path: 'notes.txt' } });
      expect(resDelete.ok).toBe(true);
      expect(reserved).toBe(9);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(ext, { recursive: true, force: true });
    }
  });
});
