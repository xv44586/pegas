import { HttpError } from '../domain/errors.js';
import { PrivacyMasker } from '../domain/privacy-masker.js';
import type { ApprovalPolicy } from '../domain/workspace-policy.js';

export type CommandTier = 'read_only' | 'workspace_local' | 'approval_required';

export interface CommandClassification {
  tier: CommandTier;
  riskLevel: 'low' | 'medium' | 'high';
  summary: string;
}

const MAX_COMMAND_LEN = 2000;
const masker = new PrivacyMasker();

const SHELL_CHAIN_OR_REDIRECT = /[;&|`<>]|\$\(|\n|\r/;
const L0_BLOCKED_PATTERNS = [
  /(?:^|[\s"'=/:])(?:\.pegas|\.ssh|\.aws|\.gnupg|\.kube)(?:\/|\b)/i,
  /(?:^|[\s"'=])(?:\/etc\/|\/private\/etc\/|\/System\/|\/Library\/Keychains\/)/i,
  /(?:^|[\s"'=/])(?:\.env(?:\.|$)|manual\.md\b|id_rsa\b|id_ed25519\b)/i,
  /\brm\s+-[^\s]*r[^\s]*f[^\s]*\s+(?:\/|~|\$HOME)\b/i,
  /\bsudo\b/i,
];

const READ_ONLY_GIT_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'describe', 'remote']);
const READ_ONLY_BINARIES = new Set(['ls', 'pwd', 'which', 'whoami', 'uname', 'wc', 'head', 'tail', 'cat', 'rg', 'grep', 'find']);
const LOCAL_GIT_SUBCOMMANDS = new Set(['add', 'commit', 'checkout', 'switch', 'stash', 'restore', 'merge', 'rebase', 'fetch', 'branch']);
const LOCAL_TEST_RUNNERS = new Set(['pnpm', 'npm', 'npx', 'yarn', 'vitest', 'jest', 'tsc', 'tsx', 'node', 'pytest', 'python3', 'cargo', 'go']);

export function validateCommandInput(rawCommand: string): string {
  const command = rawCommand.trim();
  if (!command || command.length > MAX_COMMAND_LEN || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(command)) {
    throw new HttpError(400, 'command_invalid', '请提供合法的单行工作区命令（不超过 2000 字符）。');
  }
  if (masker.mask(command) !== command) {
    throw new HttpError(403, 'command_secret_denied', '命令中包含疑似敏感凭据，已拦截。');
  }
  if (L0_BLOCKED_PATTERNS.some((re) => re.test(command))) {
    throw new HttpError(403, 'command_l0_denied', '命令触及受保护的系统、凭据或 Pegas 数据目录，已拦截。');
  }
  return command;
}

export function classifyCommand(rawCommand: string): CommandClassification {
  const command = validateCommandInput(rawCommand);
  if (SHELL_CHAIN_OR_REDIRECT.test(command)) {
    return { tier: 'approval_required', riskLevel: 'high', summary: '包含管道、重定向或复合子句的命令' };
  }
  const tokens = command.split(/\s+/);
  const bin = tokens[0] ?? '';
  const sub = tokens[1] ?? '';

  if (bin === 'git') {
    const subIdx = tokens[1] === '-C' ? 3 : 1;
    const gitSub = tokens[subIdx] ?? '';
    const rest = tokens.slice(subIdx + 1);
    if (READ_ONLY_GIT_SUBCOMMANDS.has(gitSub) && !rest.some((t) => /^(?:set-url|add|remove|rename)$/i.test(t))) {
      return { tier: 'read_only', riskLevel: 'low', summary: `只读 Git 查询（git ${gitSub}）` };
    }
    if (gitSub === 'branch' && !rest.some((t) => /^-(?:d|D|m|M|f|c|C)|^--(?:delete|move|force)/.test(t))) {
      return { tier: 'read_only', riskLevel: 'low', summary: '只读 Git 分支查询' };
    }
    if (gitSub === 'push') {
      return { tier: 'approval_required', riskLevel: 'high', summary: '推送代码到远端仓库（git push）' };
    }
    if (LOCAL_GIT_SUBCOMMANDS.has(gitSub)) {
      return { tier: 'workspace_local', riskLevel: 'medium', summary: `本地 Git 工作区操作（git ${gitSub}）` };
    }
    return { tier: 'approval_required', riskLevel: 'medium', summary: `Git 命令（git ${gitSub || '...'}）` };
  }

  if (READ_ONLY_BINARIES.has(bin) && !(bin === 'find' && /\s-(?:delete|exec|execdir)\b/.test(command))) {
    return { tier: 'read_only', riskLevel: 'low', summary: `只读工作区命令（${bin}）` };
  }
  if ((bin === 'node' || bin === 'pnpm' || bin === 'npm' || bin === 'python3') && /^--?v(?:ersion)?$/.test(sub)) {
    return { tier: 'read_only', riskLevel: 'low', summary: `查询工具版本（${bin}）` };
  }
  if (LOCAL_TEST_RUNNERS.has(bin)) {
    if ((bin === 'pnpm' || bin === 'npm' || bin === 'yarn') && /^(?:publish|login|adduser|unpublish)$/.test(sub)) {
      return { tier: 'approval_required', riskLevel: 'high', summary: `外部发布命令（${bin} ${sub}）` };
    }
    return { tier: 'workspace_local', riskLevel: 'medium', summary: `工作区构建/测试命令（${bin}${sub ? ` ${sub}` : ''}）` };
  }
  return { tier: 'approval_required', riskLevel: 'high', summary: `外部或自定义命令（${bin}）` };
}

export function decideCommandExecution(params: {
  classification: CommandClassification;
  policy: ApprovalPolicy;
  tainted: boolean;
  nonGitWorkspace: boolean;
}): 'allow' | 'approve' | 'deny' {
  const { classification, policy, tainted, nonGitWorkspace } = params;
  if (classification.tier === 'read_only') return 'allow';
  if (policy === 'read_only') return 'deny';
  if (tainted || nonGitWorkspace) return 'approve';
  if (policy === 'workspace_auto' && classification.tier === 'workspace_local') return 'allow';
  return 'approve';
}
