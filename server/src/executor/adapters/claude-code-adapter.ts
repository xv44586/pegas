import { CliSubprocessAdapter } from './cli-subprocess-adapter.js';

export function createClaudeCodeAdapter(binary = 'claude'): CliSubprocessAdapter {
  return new CliSubprocessAdapter({
    id: 'claude_code',
    binary,
    buildArgs: (req) => [
      '-p',
      req.context.taskBrief,
      '--output-format',
      'stream-json',
      ...(req.resumeSessionRef ? ['--resume', req.resumeSessionRef] : []),
    ],
    parseLine: () => null,
  });
}
