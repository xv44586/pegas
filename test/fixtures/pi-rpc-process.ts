import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function createPiFixture(
  directory: string,
  outcome: 'complete' | 'truncated' | 'exit-early' | 'defer-then-fail',
  reply?: { text: string; expectedPrompt: string; registeredTools: string[] },
) {
  const binary = join(directory, 'pi-fixture');
  const trace = join(directory, 'rpc-commands.jsonl');
  writeFileSync(binary, `#!/usr/bin/env node
const { appendFileSync, readFileSync, writeFileSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { dirname, join } = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('1.7.0');
  process.exit(0);
}
const trace = ${JSON.stringify(trace)};
const outcome = ${JSON.stringify(outcome)};
const reply = ${JSON.stringify(reply)};
appendFileSync(trace, JSON.stringify({ args, hasProviderKey: Boolean(process.env.OPENAI_API_KEY) }) + '\\n');
const resumed = args.includes('--session') ? args[args.indexOf('--session') + 1] : null;
const sessionId = resumed ? JSON.parse(readFileSync(resumed, 'utf8').split('\\n')[0]).id : randomUUID();
const sessionFile = resumed || join(args[args.indexOf('--session-dir') + 1], 'fixture_' + sessionId + '.jsonl');
const emit = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
let pending = '';
const queue = [];
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  pending += chunk;
  let end;
  while ((end = pending.indexOf('\\n')) >= 0) {
    const { id, type, message } = JSON.parse(pending.slice(0, end));
    pending = pending.slice(end + 1);
    appendFileSync(trace, JSON.stringify({ type }) + '\\n');
    if (type === 'get_state') {
      if (reply?.registeredTools.length) {
        const agentDir = args[args.indexOf('--agent-dir') + 1];
        writeFileSync(join(agentDir, 'pegas-workspace-ready.json'), JSON.stringify([...reply.registeredTools].sort()));
      }
      if (outcome === 'defer-then-fail') {
        const extension = args.find((arg) => arg.endsWith('/pegas-steering.mjs'));
        writeFileSync(join(dirname(extension), 'pegas-steering-ready'), '1');
      }
      emit({ type: 'response', id, command: type, success: true, data: { sessionId, sessionFile } });
      continue;
    }
    if (type === 'steer') {
      queue.push(message);
      emit({ type: 'response', id, command: type, success: true, data: { disposition: 'queued' } });
      emit({ type:'message_end', message:{ role:'assistant', stopReason:'stop', content:[{type:'text',text:'  '}] } });
      emit({ type: 'agent_settled', aborted: false });
      continue;
    }
    if (type === 'clear_queue') {
      emit({ type: 'response', id, command: type, success: true, data: { steering: queue.splice(0) } });
      continue;
    }
    if (type !== 'prompt') continue;
    if (reply?.expectedPrompt && !message.includes(reply.expectedPrompt)) process.exit(2);
    emit({ type: 'response', id, command: type, success: true, data: { disposition: 'started' } });
    if (outcome === 'truncated') {
      process.stdout.end('{"type":', () => process.exit(0));
      return;
    }
    if (!resumed) writeFileSync(sessionFile, JSON.stringify({ type: 'session', id: sessionId }) + '\\n');
    appendFileSync(sessionFile, JSON.stringify({ type: 'message', message: { role: 'user', content: message } }) + '\\n');
    if (outcome === 'defer-then-fail') continue;
    const part1 = 'sk-abcdefghij';
    const part2 = 'klmnopqrstuvwxyz';
    for (const delta of [part1, part2]) {
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta } });
    }
    emit({ type: 'message_end', message: {
      role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: reply?.text ?? ('Answer ' + part1 + part2) }],
      usage: { input: 20, output: 7, cacheRead: 10, cacheWrite: 2, cost: { total: 0, totalFromProvider: false } },
    } });
    emit({ type: 'agent_end' });
    if (outcome === 'exit-early') {
      process.stdout.end(() => process.exit(0));
      return;
    }
    emit({ type: 'agent_settled', aborted: false });
  }
});
`, { mode: 0o700 });
  return { binary, trace };
}
