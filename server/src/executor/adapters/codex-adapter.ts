import { CliSubprocessAdapter } from './cli-subprocess-adapter.js';

export function createCodexAdapter(binary = 'codex'): CliSubprocessAdapter {
  return new CliSubprocessAdapter({
    id: 'codex',
    binary,
    buildArgs: (req) => ['exec', '--json', req.context.taskBrief],
    parseLine: () => null,
  });
}
