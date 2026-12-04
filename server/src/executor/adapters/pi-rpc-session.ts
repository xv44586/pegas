import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import type { ExecutorLlmBinding } from '../adapter.js';
import { PiRpcRecordError, readRpcLines } from './pi-rpc-lines.js';
import type { SkillSnapshot } from '../../domain/skill-store.js';

const SESSION_ID = /^[a-z0-9-]{8,80}$/i;

export function piTaskDirectory(stateDir: string, taskId: string): string {
  return join(stateDir, 'rpc', createHash('sha256').update(taskId).digest('hex'));
}

type SkillCatalogue = ReadonlyArray<Pick<SkillSnapshot, 'name' | 'version'>>;

function sessionBinding(binding: ExecutorLlmBinding, skills: SkillCatalogue): string {
  const values = [binding.protocol, binding.baseUrl, binding.model];
  if (skills.length) {
    values.push(createHash('sha256').update(JSON.stringify(skills.map(({ name, version }) => [name, version]))).digest('hex'));
  }
  return JSON.stringify(values);
}

export async function findPiResumeFile(
  sessionDir: string, sessionId: string, binding: ExecutorLlmBinding, skills: SkillCatalogue = [],
): Promise<string | null> {
  if (!SESSION_ID.test(sessionId)) return null;
  try {
    const entries = await readdir(sessionDir, { withFileTypes: true });
    const matches = entries.filter((entry) => entry.isFile() && entry.name.endsWith(`_${sessionId}.jsonl`));
    if (matches.length !== 1) return null;
    const [entry] = matches;
    if (!entry) return null;
    const path = join(sessionDir, entry.name);
    if (await readFile(`${path}.pegas-binding`, 'utf8') !== sessionBinding(binding, skills)) return null;
    let isExpectedSession = false;
    let hasMessage = false;
    for await (const line of readRpcLines(createReadStream(path))) {
      const record = JSON.parse(line);
      if (!isExpectedSession) {
        if (record?.type !== 'session' || record.id !== sessionId) return null;
        isExpectedSession = true;
      } else if (record?.type === 'message') {
        const message = record.message;
        if (!message || typeof message.role !== 'string'
          || (typeof message.content !== 'string' && !Array.isArray(message.content))) return null;
        hasMessage = true;
      }
    }
    if (hasMessage) return path;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError || error instanceof PiRpcRecordError)) throw error;
  }
  return null;
}

export async function recordPiSessionBinding(
  sessionDir: string, sessionId: string, sessionFile: string, binding: ExecutorLlmBinding, skills: SkillCatalogue = [],
): Promise<void> {
  const name = relative(sessionDir, sessionFile);
  if (!SESSION_ID.test(sessionId) || !isAbsolute(sessionFile) || isAbsolute(name) || name.includes('/') || name.includes('\\')
    || !name.endsWith(`_${sessionId}.jsonl`)) {
    throw new Error('Pi returned a session outside the current task.');
  }
  try {
    await writeFile(join(sessionDir, `${name}.pegas-binding`), sessionBinding(binding, skills), { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST'
      || await readFile(join(sessionDir, `${name}.pegas-binding`), 'utf8') !== sessionBinding(binding, skills)) throw error;
  }
}
