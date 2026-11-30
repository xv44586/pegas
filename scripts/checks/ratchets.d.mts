export interface RatchetViolation {
  rule: string;
  file: string;
  current: number;
  baseline: number;
  lines: number[];
  message: string;
}

export interface RatchetTightenableEntry {
  rule: string;
  file: string;
  current: number;
  baseline: number;
  deleted: boolean;
}

export interface RatchetsCheckResult {
  ok: boolean;
  rulesChecked: number;
  filesScanned: number;
  violations: RatchetViolation[];
  tightenable: RatchetTightenableEntry[];
  durationMs: number;
  report: string;
}

export interface RatchetsFreezeResult {
  ok: boolean;
  rule: string;
  baselinePath: string;
  entries: Record<string, number>;
  fileCount: number;
  totalCount: number;
  written: boolean;
  removedEmpty: boolean;
  report: string;
}

export interface RatchetTightenChange {
  file: string;
  from: number;
  to: number;
  deleted: boolean;
}

export interface RatchetTightenedRule {
  rule: string;
  baselinePath: string;
  entries: Record<string, number>;
  changes: RatchetTightenChange[];
  removedEmpty: boolean;
}

export interface RatchetsTightenResult {
  ok: boolean;
  violations: RatchetViolation[];
  updatedRules: RatchetTightenedRule[];
  report: string;
}

export interface RatchetOptions {
  rulesDir?: string;
  ruleName?: string;
}

export function globToRegExp(glob: string): RegExp;
export function lineNumberAt(text: string, index: number): number;
export function stripStringsAndComments(text: string, options?: { keepComments?: boolean }): string;
export function runRatchetsCheck(rootDir?: string, options?: RatchetOptions): Promise<RatchetsCheckResult>;
export function runRatchetsFreeze(
  rootDir: string,
  ruleName: string,
  options?: Pick<RatchetOptions, 'rulesDir'>,
): Promise<RatchetsFreezeResult>;
export function runRatchetsTighten(
  rootDir?: string,
  ruleName?: string,
  options?: Pick<RatchetOptions, 'rulesDir'>,
): Promise<RatchetsTightenResult>;
