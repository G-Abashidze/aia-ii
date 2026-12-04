import type { CommandRule } from '@shared/types';

/** Shell control operators that chain, redirect or substitute commands. */
const CONTROL_RE = /[;&|<>`\r\n]|\$\(/;

export function hasControlOperators(command: string): boolean {
  return CONTROL_RE.test(command);
}

/** Commands for which a prefix rule would allow anything (interpreters) or that destroy data. */
const EXACT_ONLY = new Set(
  [
    'rm', 'rmdir', 'rd', 'del', 'erase', 'remove-item', 'ri', 'format', 'diskpart', 'shutdown', 'restart-computer',
    'stop-computer', 'reg', 'takeown', 'icacls', 'cipher', 'mv', 'move', 'move-item', 'dd', 'chmod', 'chown',
    'sudo', 'runas', 'start', 'start-process', 'invoke-expression', 'iex', 'invoke-command', 'icm',
    'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe', 'cmd', 'cmd.exe', 'bash', 'bash.exe', 'sh', 'zsh', 'wsl',
    'node', 'node.exe', 'python', 'python3', 'py', 'deno', 'bun', 'ruby', 'perl', 'php', 'eval', 'exec', 'xargs',
    'env', 'curl', 'wget', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod', 'set-executionpolicy',
  ].map((s) => s.toLowerCase()),
);

/** Package managers whose second token is `run`/`exec` followed by a script name. */
const RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);

/** git subcommands that rewrite or publish history: offered as exact rules only. */
const RISKY_GIT = new Set(['push', 'reset', 'clean', 'rebase', 'checkout', 'restore', 'branch', 'tag', 'filter-branch', 'gc', 'rm', 'stash']);

/** Tools whose first token alone says nothing about what they will do. */
const MULTIPLEXERS = new Set([
  'git', 'npm', 'pnpm', 'yarn', 'npx', 'docker', 'cargo', 'dotnet', 'go', 'pip', 'pip3', 'uv', 'poetry', 'kubectl',
  'gh', 'az', 'aws', 'gcloud', 'winget', 'choco', 'scoop', 'composer', 'gradle', 'mvn', 'make', 'cmake', 'msbuild',
]);

const SUBCOMMAND_RE = /^[A-Za-z][\w:.-]*$/;

function normalize(command: string): string {
  return command.trim().replace(/[ \t]+/g, ' ');
}

/**
 * Suggests the rule offered by "always allow": a prefix of the first one or two
 * tokens (e.g. `npm test`, `git status`), an exact rule when a prefix would be too
 * broad, or null when the command uses shell control operators.
 */
export function suggestCommandRule(command: string): CommandRule | null {
  const exact = command.trim();
  const cmd = normalize(command);
  if (!cmd || hasControlOperators(cmd)) return null;
  const tokens = cmd.split(' ');
  const first = tokens[0]!;
  const firstLower = first.toLowerCase();

  // Quoted executables or variables: too irregular to generalize.
  if (/["'$%]/.test(first)) return { type: 'exact', command: exact };
  if (EXACT_ONLY.has(firstLower) || EXACT_ONLY.has(firstLower.replace(/\.(exe|cmd|bat)$/, ''))) {
    return { type: 'exact', command: exact };
  }

  const second = tokens[1];
  // A lone command generalizes to itself (with any arguments).
  if (second === undefined) {
    return MULTIPLEXERS.has(firstLower) ? { type: 'exact', command: exact } : { type: 'prefix', prefix: first };
  }
  // `git -C dir push`, `npm --global ...`: the first token alone would be far too broad.
  if (!SUBCOMMAND_RE.test(second)) return { type: 'exact', command: exact };
  if (firstLower === 'git' && RISKY_GIT.has(second.toLowerCase())) return { type: 'exact', command: exact };
  if (firstLower === 'npx' || firstLower === 'pnpx' || firstLower === 'dlx') return { type: 'exact', command: exact };
  if (RUNNERS.has(firstLower) && (second === 'run' || second === 'exec' || second === 'run-script')) {
    const third = tokens[2];
    if (third === undefined || !SUBCOMMAND_RE.test(third)) return { type: 'exact', command: exact };
    return { type: 'prefix', prefix: `${first} ${second} ${third}` };
  }
  return { type: 'prefix', prefix: `${first} ${second}` };
}

/** true when one of the rules covers the command (see CommandRule). */
export function matchesCommandRule(command: string, rules: readonly CommandRule[]): boolean {
  const trimmed = command.trim();
  const normalized = normalize(command);
  for (const rule of rules) {
    if (rule.type === 'exact') {
      if (trimmed === rule.command.trim()) return true;
    } else {
      const prefix = normalize(rule.prefix);
      if (!prefix || hasControlOperators(normalized)) continue;
      if (normalized === prefix || normalized.startsWith(prefix + ' ')) return true;
    }
  }
  return false;
}
