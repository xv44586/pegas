#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage', '.next', 'release']);
const REGEX_PRECEDER_RE = /(?:^|[\s=([,!&|?:;{}~+\-*/%^<>]|\b(?:return|case|throw|in|of|typeof|void|delete|yield|await))$/;

function toPosix(relPath) {
  return relPath.split(path.sep).join('/');
}

function compareCodeUnit(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortRecord(record) {
  const sorted = {};
  for (const key of Object.keys(record).sort(compareCodeUnit)) {
    sorted[key] = record[key];
  }
  return sorted;
}

function escapeRegExpChar(ch) {
  return /[.+^$()[\]|\\]/.test(ch) ? `\\${ch}` : ch;
}

/**
 * Compile a POSIX glob pattern supporting **, *, ?, and {a,b} brace alternatives.
 * @param {string} glob
 * @returns {RegExp}
 */
export function globToRegExp(glob) {
  function convert(pattern) {
    let out = '';
    for (let i = 0; i < pattern.length; i += 1) {
      const ch = pattern[i];
      if (ch === '*') {
        if (pattern[i + 1] === '*') {
          if (pattern[i + 2] === '/') {
            out += '(?:.*/)?';
            i += 2;
          } else {
            out += '.*';
            i += 1;
          }
        } else {
          out += '[^/]*';
        }
      } else if (ch === '?') {
        out += '[^/]';
      } else if (ch === '{') {
        let depth = 1;
        let j = i + 1;
        const parts = [];
        let partStart = j;
        while (j < pattern.length && depth > 0) {
          if (pattern[j] === '{') depth += 1;
          else if (pattern[j] === '}') {
            depth -= 1;
            if (depth === 0) {
              parts.push(pattern.slice(partStart, j));
              break;
            }
          } else if (pattern[j] === ',' && depth === 1) {
            parts.push(pattern.slice(partStart, j));
            partStart = j + 1;
          }
          j += 1;
        }
        if (depth === 0 && parts.length > 0) {
          out += `(?:${parts.map((p) => convert(p)).join('|')})`;
          i = j;
        } else {
          out += '\\{';
        }
      } else {
        out += escapeRegExpChar(ch);
      }
    }
    return out;
  }

  return new RegExp(`^${convert(toPosix(glob))}$`);
}

function extractStaticRootPrefix(glob) {
  const normalized = toPosix(glob);
  const segments = normalized.split('/');
  const staticSegments = [];
  for (const seg of segments) {
    if (/[*?{[\]]/.test(seg)) break;
    staticSegments.push(seg);
  }
  return staticSegments.join('/');
}

function walkFiles(rootDir, startSubdir) {
  const startDir = startSubdir ? path.join(rootDir, startSubdir) : rootDir;
  if (!existsSync(startDir)) return [];
  const stat = statSync(startDir);
  if (stat.isFile()) return [toPosix(path.relative(rootDir, startDir))];

  const out = [];
  const stack = [startDir];
  while (stack.length > 0) {
    const current = stack.pop();
    const entries = readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        stack.push(path.join(current, entry.name));
      } else if (entry.isFile()) {
        out.push(toPosix(path.relative(rootDir, path.join(current, entry.name))));
      }
    }
  }
  return out;
}

function collectMatchedFiles(rootDir, includeGlobs, excludeGlobs = []) {
  const includeRegexes = includeGlobs.map(globToRegExp);
  const excludeRegexes = excludeGlobs.map(globToRegExp);

  const prefixes = includeGlobs.map(extractStaticRootPrefix);
  const scanRoots = prefixes.some((p) => p === '')
    ? ['']
    : Array.from(new Set(prefixes)).sort(compareCodeUnit);

  const candidateSet = new Set();
  for (const prefix of scanRoots) {
    for (const relPath of walkFiles(rootDir, prefix)) {
      candidateSet.add(relPath);
    }
  }

  const matched = [];
  for (const relPath of candidateSet) {
    if (!includeRegexes.some((re) => re.test(relPath))) continue;
    if (excludeRegexes.some((re) => re.test(relPath))) continue;
    matched.push(relPath);
  }
  matched.sort(compareCodeUnit);
  return matched;
}

/**
 * Compute 1-based line number for a 0-based character index in text.
 * @param {string} text
 * @param {number} index
 * @returns {number}
 */
export function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * Blank out JS/TS string literals, regex literals, and optionally comments with spaces,
 * preserving every newline so match indices map 1:1 to original 1-based line numbers.
 * @param {string} text
 * @param {{ keepComments?: boolean }} [options]
 * @returns {string}
 */
export function stripStringsAndComments(text, options = {}) {
  const keepComments = Boolean(options.keepComments);
  const chars = Array.from(text);
  const n = chars.length;
  const templateBraceDepths = [];
  let inTemplateText = false;

  let i = 0;
  while (i < n) {
    const ch = chars[i];
    const next = i + 1 < n ? chars[i + 1] : '';

    if (inTemplateText) {
      if (ch === '\\') {
        chars[i] = ' ';
        if (i + 1 < n && chars[i + 1] !== '\n') chars[i + 1] = ' ';
        i += 2;
        continue;
      }
      if (ch === '`') {
        chars[i] = ' ';
        inTemplateText = false;
        i += 1;
        continue;
      }
      if (ch === '$' && next === '{') {
        chars[i] = ' ';
        chars[i + 1] = ' ';
        templateBraceDepths.push(1);
        inTemplateText = false;
        i += 2;
        continue;
      }
      if (ch !== '\n') chars[i] = ' ';
      i += 1;
      continue;
    }

    // Line comment
    if (ch === '/' && next === '/') {
      const start = i;
      i += 2;
      while (i < n && chars[i] !== '\n') i += 1;
      if (!keepComments) {
        for (let k = start; k < i; k += 1) chars[k] = ' ';
      }
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      const start = i;
      i += 2;
      while (i < n && !(chars[i] === '*' && chars[i + 1] === '/')) i += 1;
      if (i < n) i += 2;
      if (!keepComments) {
        for (let k = start; k < i; k += 1) {
          if (chars[k] !== '\n') chars[k] = ' ';
        }
      }
      continue;
    }

    // Single or double quoted string (bounded to current line to stay safe on JSX apostrophes)
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let j = i + 1;
      let closed = false;
      while (j < n && chars[j] !== '\n') {
        if (chars[j] === '\\') {
          j += 2;
          continue;
        }
        if (chars[j] === quote) {
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (closed) {
        for (let k = i; k < j; k += 1) {
          if (chars[k] !== '\n') chars[k] = ' ';
        }
        i = j;
        continue;
      }
      // Unclosed quote on same line (e.g. JSX text "Don't"): leave untouched and advance 1 char
      i += 1;
      continue;
    }

    // Template literal start
    if (ch === '`') {
      chars[i] = ' ';
      inTemplateText = true;
      i += 1;
      continue;
    }

    // Regex literal heuristic (single-line)
    if (ch === '/' && next !== '/' && next !== '*') {
      const lookbehind = text.slice(Math.max(0, i - 24), i);
      if (REGEX_PRECEDER_RE.test(lookbehind)) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < n && chars[j] !== '\n') {
          if (chars[j] === '\\') {
            j += 2;
            continue;
          }
          if (chars[j] === '[') inClass = true;
          else if (chars[j] === ']') inClass = false;
          else if (chars[j] === '/' && !inClass) {
            closed = true;
            j += 1;
            break;
          }
          j += 1;
        }
        if (closed) {
          for (let k = i; k < j; k += 1) chars[k] = ' ';
          i = j;
          continue;
        }
      }
    }

    if (templateBraceDepths.length > 0) {
      if (ch === '{') {
        templateBraceDepths[templateBraceDepths.length - 1] += 1;
      } else if (ch === '}') {
        templateBraceDepths[templateBraceDepths.length - 1] -= 1;
        if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
          templateBraceDepths.pop();
          chars[i] = ' ';
          inTemplateText = true;
          i += 1;
          continue;
        }
      }
    }

    i += 1;
  }

  return chars.join('');
}

function getRulesDir(rootDir, options = {}) {
  return options.rulesDir ?? path.join(rootDir, 'scripts', 'checks', 'ratchets');
}

function getBaselinePath(rulesDir, ruleName) {
  return path.join(rulesDir, `${ruleName}.baseline.json`);
}

function readBaseline(baselinePath) {
  if (!existsSync(baselinePath)) return {};
  const raw = JSON.parse(readFileSync(baselinePath, 'utf-8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Invalid baseline JSON (expected object): ${baselinePath}`);
  }
  const out = {};
  for (const [file, value] of Object.entries(raw)) {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      throw new Error(`Invalid baseline count for "${file}" in ${baselinePath}: ${String(value)}`);
    }
    out[toPosix(file)] = value;
  }
  return out;
}

function writeBaseline(baselinePath, entries) {
  const sorted = sortRecord(entries);
  const keys = Object.keys(sorted);
  if (keys.length === 0) {
    if (existsSync(baselinePath)) {
      unlinkSync(baselinePath);
      return { written: false, removed: true };
    }
    return { written: false, removed: false };
  }
  const serialized = `${JSON.stringify(sorted, null, 2)}\n`;
  if (existsSync(baselinePath) && readFileSync(baselinePath, 'utf-8') === serialized) {
    return { written: false, removed: false };
  }
  writeFileSync(baselinePath, serialized, 'utf-8');
  return { written: true, removed: false };
}

async function discoverRules(rulesDir, filterRuleName) {
  if (!existsSync(rulesDir)) {
    if (filterRuleName) {
      throw new Error(`Ratchets rules directory does not exist: ${rulesDir}`);
    }
    return [];
  }

  const ruleFiles = readdirSync(rulesDir)
    .filter((name) => name.endsWith('.mjs'))
    .sort(compareCodeUnit);

  const loaded = [];
  for (const filename of ruleFiles) {
    const filePath = path.join(rulesDir, filename);
    const stem = filename.slice(0, -4);
    const mtimeMs = statSync(filePath).mtimeMs;
    const mod = await import(`${pathToFileURL(filePath).href}?mtime=${mtimeMs}`);
    const rule = mod.default ?? mod.rule;
    if (!rule || typeof rule !== 'object') {
      throw new Error(`Ratchet rule ${filePath} must default-export a rule object.`);
    }
    const name = rule.name || stem;
    if (!Array.isArray(rule.include) || rule.include.length === 0) {
      throw new Error(`Ratchet rule "${name}" must define a non-empty include array.`);
    }
    if (typeof rule.count !== 'function' && !(rule.pattern instanceof RegExp)) {
      throw new Error(`Ratchet rule "${name}" must define either pattern (RegExp) or count(text, relPath).`);
    }
    if (typeof rule.message !== 'string' || rule.message.trim().length === 0) {
      throw new Error(`Ratchet rule "${name}" must define a non-empty message string.`);
    }
    if (!filterRuleName || name === filterRuleName || stem === filterRuleName) {
      loaded.push({
        ...rule,
        name,
        filePath,
        baselinePath: getBaselinePath(rulesDir, name),
      });
    }
  }

  if (filterRuleName && loaded.length === 0) {
    throw new Error(`Unknown ratchet rule: "${filterRuleName}" (searched in ${rulesDir})`);
  }

  return loaded;
}

function evaluateRuleOnFile(rule, text, relPath) {
  if (typeof rule.count === 'function') {
    const raw = rule.count(text, relPath);
    if (typeof raw === 'number') {
      return { count: Math.max(0, Math.floor(raw)), lines: [] };
    }
    if (raw && typeof raw === 'object') {
      const count = typeof raw.count === 'number' ? Math.max(0, Math.floor(raw.count)) : 0;
      const lines = Array.isArray(raw.lines) ? raw.lines.filter((n) => typeof n === 'number') : [];
      return { count, lines };
    }
    throw new Error(`Ratchet rule "${rule.name}" count() returned invalid result for ${relPath}`);
  }

  const flags = rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`;
  const re = new RegExp(rule.pattern.source, flags);
  const lines = [];
  let match;
  while ((match = re.exec(text)) !== null) {
    lines.push(lineNumberAt(text, match.index));
    if (match[0].length === 0) {
      re.lastIndex += 1;
    }
  }
  return { count: lines.length, lines };
}

function formatViolationsReport(violations) {
  const blocks = [];
  for (const v of violations) {
    const lineInfo = v.lines.length > 0 ? ` | lines: ${v.lines.join(', ')}` : '';
    blocks.push(
      `[ratchet:${v.rule}] ${v.file}: current=${v.current} > baseline=${v.baseline}${lineInfo}\n  -> ${v.message}`,
    );
  }
  return blocks.join('\n');
}

/**
 * Run ratchets check across all discovered rules (read-only).
 * @param {string} [rootDir]
 * @param {{ rulesDir?: string, ruleName?: string }} [options]
 */
export async function runRatchetsCheck(rootDir = process.cwd(), options = {}) {
  const startedAt = Date.now();
  const absRoot = path.resolve(rootDir);
  const rulesDir = getRulesDir(absRoot, options);
  const rules = await discoverRules(rulesDir, options.ruleName);

  const violations = [];
  const tightenable = [];
  let filesScanned = 0;

  for (const rule of rules) {
    const baseline = readBaseline(rule.baselinePath);
    const files = collectMatchedFiles(absRoot, rule.include, rule.exclude);
    const matchedSet = new Set(files);
    filesScanned += files.length;

    for (const relPath of files) {
      const text = readFileSync(path.join(absRoot, relPath), 'utf-8');
      const { count, lines } = evaluateRuleOnFile(rule, text, relPath);
      const allowed = Object.prototype.hasOwnProperty.call(baseline, relPath) ? baseline[relPath] : 0;

      if (count > allowed) {
        violations.push({
          rule: rule.name,
          file: relPath,
          current: count,
          baseline: allowed,
          lines,
          message: rule.message,
        });
      } else if (allowed > 0 && count < allowed) {
        tightenable.push({
          rule: rule.name,
          file: relPath,
          current: count,
          baseline: allowed,
          deleted: false,
        });
      }
    }

    for (const [relPath, allowed] of Object.entries(baseline)) {
      if (!matchedSet.has(relPath) && allowed > 0) {
        tightenable.push({
          rule: rule.name,
          file: relPath,
          current: 0,
          baseline: allowed,
          deleted: true,
        });
      }
    }
  }

  const durationMs = Date.now() - startedAt;
  const ok = violations.length === 0;
  let report;
  if (ok) {
    report = `[ratchets] OK: ${rules.length} rule(s), ${filesScanned} file check(s) in ${durationMs}ms`;
    if (tightenable.length > 0) {
      report += ` (${tightenable.length} baseline entry can be tightened via "pnpm ratchets:tighten")`;
    }
  } else {
    report = `[ratchets] FAILED with ${violations.length} violation(s) (${durationMs}ms):\n${formatViolationsReport(violations)}`;
  }

  return {
    ok,
    rulesChecked: rules.length,
    filesScanned,
    violations,
    tightenable,
    durationMs,
    report,
  };
}

/**
 * Freeze baseline for a single named rule. Omits zero-violation files and never writes empty baseline files.
 * @param {string} rootDir
 * @param {string} ruleName
 * @param {{ rulesDir?: string }} [options]
 */
export async function runRatchetsFreeze(rootDir, ruleName, options = {}) {
  if (!ruleName || typeof ruleName !== 'string') {
    throw new Error('Missing required rule name for --freeze <rule>.');
  }
  const absRoot = path.resolve(rootDir);
  const rulesDir = getRulesDir(absRoot, options);
  const [rule] = await discoverRules(rulesDir, ruleName);
  const files = collectMatchedFiles(absRoot, rule.include, rule.exclude);

  const entries = {};
  let totalCount = 0;
  for (const relPath of files) {
    const text = readFileSync(path.join(absRoot, relPath), 'utf-8');
    const { count } = evaluateRuleOnFile(rule, text, relPath);
    if (count > 0) {
      entries[relPath] = count;
      totalCount += count;
    }
  }

  const sortedEntries = sortRecord(entries);
  const { written, removed } = writeBaseline(rule.baselinePath, sortedEntries);
  const fileCount = Object.keys(sortedEntries).length;
  const report = fileCount > 0
    ? `[ratchets] Froze "${rule.name}": ${fileCount} file(s), ${totalCount} total -> ${toPosix(path.relative(absRoot, rule.baselinePath))}`
    : `[ratchets] Froze "${rule.name}": 0 violations across ${files.length} file(s) (no baseline file written${removed ? ', removed stale empty baseline' : ''})`;

  return {
    ok: true,
    rule: rule.name,
    baselinePath: rule.baselinePath,
    entries: sortedEntries,
    fileCount,
    totalCount,
    written,
    removedEmpty: removed,
    report,
  };
}

/**
 * Tighten baselines monotonically (lower counts, remove zeroed/deleted files).
 * Refuses to raise any baseline: fails without writing if any file currently exceeds its baseline.
 * @param {string} [rootDir]
 * @param {string} [ruleName]
 * @param {{ rulesDir?: string }} [options]
 */
export async function runRatchetsTighten(rootDir = process.cwd(), ruleName = undefined, options = {}) {
  const absRoot = path.resolve(rootDir);
  const rulesDir = getRulesDir(absRoot, options);
  const rules = await discoverRules(rulesDir, ruleName);

  // Phase 1: check all target rules first (fail-closed: never write if any file exceeds baseline)
  const violations = [];
  const plannedUpdates = [];

  for (const rule of rules) {
    const existing = readBaseline(rule.baselinePath);
    const files = collectMatchedFiles(absRoot, rule.include, rule.exclude);
    const nextBaseline = {};
    const changes = [];
    const matchedSet = new Set(files);

    for (const relPath of files) {
      const text = readFileSync(path.join(absRoot, relPath), 'utf-8');
      const { count, lines } = evaluateRuleOnFile(rule, text, relPath);
      const allowed = Object.prototype.hasOwnProperty.call(existing, relPath) ? existing[relPath] : 0;

      if (count > allowed) {
        violations.push({
          rule: rule.name,
          file: relPath,
          current: count,
          baseline: allowed,
          lines,
          message: rule.message,
        });
        continue;
      }

      if (count > 0) {
        nextBaseline[relPath] = count;
      }
      if (allowed > 0 && count < allowed) {
        changes.push({ file: relPath, from: allowed, to: count, deleted: false });
      }
    }

    for (const [relPath, allowed] of Object.entries(existing)) {
      if (!matchedSet.has(relPath)) {
        changes.push({ file: relPath, from: allowed, to: 0, deleted: true });
      }
    }

    plannedUpdates.push({ rule, nextBaseline: sortRecord(nextBaseline), changes });
  }

  if (violations.length > 0) {
    const report = `[ratchets] TIGHTEN REFUSED: ${violations.length} file(s) exceed baseline (ratchets never raise baselines):\n${formatViolationsReport(violations)}`;
    return {
      ok: false,
      violations,
      updatedRules: [],
      report,
    };
  }

  // Phase 2: apply monotonic reductions
  const updatedRules = [];
  const lines = [];
  for (const { rule, nextBaseline, changes } of plannedUpdates) {
    const { written, removed } = writeBaseline(rule.baselinePath, nextBaseline);
    if (written || removed || changes.length > 0) {
      updatedRules.push({
        rule: rule.name,
        baselinePath: rule.baselinePath,
        entries: nextBaseline,
        changes,
        removedEmpty: removed,
      });
      for (const ch of changes) {
        const suffix = ch.deleted ? ' (removed deleted file)' : ch.to === 0 ? ' (removed zeroed file)' : '';
        lines.push(`  [${rule.name}] ${ch.file}: ${ch.from} -> ${ch.to}${suffix}`);
      }
      if (removed) {
        lines.push(`  [${rule.name}] removed empty baseline file`);
      }
    }
  }

  const report = updatedRules.length === 0
    ? `[ratchets] Tighten: already minimal across ${rules.length} rule(s).`
    : `[ratchets] Tightened ${updatedRules.length} rule(s):\n${lines.join('\n')}`;

  return {
    ok: true,
    violations: [],
    updatedRules,
    report,
  };
}

function resolveDefaultCliRoot() {
  const cwd = process.cwd();
  if (existsSync(path.join(cwd, 'scripts', 'checks', 'ratchets'))) {
    return cwd;
  }
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

function parseCliArgs(argv) {
  let mode = 'check';
  let ruleName;
  let rootDir = resolveDefaultCliRoot();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') {
      mode = 'check';
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        ruleName = argv[i + 1];
        i += 1;
      }
    } else if (arg === '--freeze') {
      mode = 'freeze';
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        ruleName = argv[i + 1];
        i += 1;
      }
    } else if (arg === '--tighten') {
      mode = 'tighten';
      if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        ruleName = argv[i + 1];
        i += 1;
      }
    } else if (arg === '--root') {
      if (!argv[i + 1]) throw new Error('Missing directory path after --root.');
      rootDir = argv[i + 1];
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      mode = 'help';
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { mode, ruleName, rootDir };
}

async function runCli() {
  try {
    const { mode, ruleName, rootDir } = parseCliArgs(process.argv.slice(2));
    if (mode === 'help') {
      console.log(
        [
          'Usage: node scripts/checks/ratchets.mjs [mode] [--root <dir>]',
          '  --check [rule]    Verify files do not exceed frozen baselines (default)',
          '  --freeze <rule>   Scan and write/reset baseline for a single rule',
          '  --tighten [rule]  Lower baselines where violations decreased (refuses to raise)',
        ].join('\n'),
      );
      return;
    }

    if (mode === 'check') {
      const result = await runRatchetsCheck(rootDir, { ruleName });
      if (result.ok) {
        console.log(result.report);
      } else {
        console.error(result.report);
        process.exitCode = 1;
      }
      return;
    }

    if (mode === 'freeze') {
      const result = await runRatchetsFreeze(rootDir, ruleName);
      console.log(result.report);
      return;
    }

    if (mode === 'tighten') {
      const result = await runRatchetsTighten(rootDir, ruleName);
      if (result.ok) {
        console.log(result.report);
      } else {
        console.error(result.report);
        process.exitCode = 1;
      }
    }
  } catch (err) {
    console.error(`[ratchets] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isExecutedDirectly()) {
  void runCli();
}
