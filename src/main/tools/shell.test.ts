/**
 * Runs REAL commands in every shell installed on this machine. These tests also
 * document the PowerShell invocation findings described at the top of shell.ts.
 */
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ShellKind } from '@shared/types';
import {
  AUTO_SHELL_ORDER,
  collapseCarriageReturns,
  detectShells,
  resolveShell,
  runCommand,
  shellExecutable,
  stripAnsi,
  StreamCleaner,
} from './shell';
import { makeTempDir, removeDir } from './testUtils';

const isWindows = process.platform === 'win32';
const GEORGIAN = 'გამარჯობა';
const shells = detectShells();
const node = process.execPath;

let tmp: string;
beforeAll(() => {
  tmp = makeTempDir('aia-shell-');
});
afterAll(() => removeDir(tmp));

function run(shell: ShellKind, command: string, extra: Partial<Parameters<typeof runCommand>[0]> = {}) {
  return runCommand({ command, cwd: tmp, shell, timeoutMs: 30_000, ...extra });
}

/** Runs node from the given shell, printing its PID, then sleeping forever. */
function sleeperCommand(shell: ShellKind): string {
  const script = "console.log('PID=' + process.pid); setInterval(function () {}, 1000)";
  if (shell === 'powershell' || shell === 'pwsh') return `& '${node}' -e "${script}"`;
  if (shell === 'cmd') return `"${node}" -e "${script}"`;
  return `'${node.replace(/\\/g, '/')}' -e "${script}"`;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid: number, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!isAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !isAlive(pid);
}

interface ShellCase {
  quotes: [string, string];
  georgian: string;
  exit: [string, number];
  stderr: string;
}

const CASES: Record<ShellKind, ShellCase> = {
  powershell: {
    quotes: [`Write-Output 'single "double" it''s' "dq 'sq' $(1+1)"`, `single "double" it's\ndq 'sq' 2`],
    georgian: `Write-Output '${GEORGIAN}'; & '${node}' -e "console.log('${GEORGIAN}')"`,
    exit: ['exit 3', 3],
    stderr: "[Console]::Error.WriteLine('to-stderr')",
  },
  pwsh: {
    quotes: [`Write-Output 'single "double" it''s' "dq 'sq' $(1+1)"`, `single "double" it's\ndq 'sq' 2`],
    georgian: `Write-Output '${GEORGIAN}'; & '${node}' -e "console.log('${GEORGIAN}')"`,
    exit: ['exit 3', 3],
    stderr: "[Console]::Error.WriteLine('to-stderr')",
  },
  cmd: {
    quotes: ['echo "quoted & <text>"& echo second', '"quoted & <text>"\nsecond'],
    georgian: `echo ${GEORGIAN}& "${node}" -e "console.log('${GEORGIAN}')"`,
    exit: ['exit /b 4', 4],
    stderr: 'echo to-stderr 1>&2',
  },
  gitbash: {
    quotes: [`echo "double 'single' \\"esc\\"" | tr a-z A-Z`, `DOUBLE 'SINGLE' "ESC"`],
    georgian: `echo ${GEORGIAN}; '${node.replace(/\\/g, '/')}' -e "console.log('${GEORGIAN}')"`,
    exit: ['exit 5', 5],
    stderr: 'echo to-stderr >&2',
  },
};

describe('shell detection', () => {
  it('lists available shells in auto order', () => {
    const order = shells.map((s) => AUTO_SHELL_ORDER.indexOf(s));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    if (isWindows) {
      expect(shells).toContain('powershell');
      expect(shells).toContain('cmd');
      expect(shellExecutable('gitbash') ?? '').not.toMatch(/system32\\bash\.exe$/i);
    }
  });

  it('falls back to the best shell when the preferred one is missing', () => {
    expect(resolveShell('auto')).toBe(shells[0]);
    for (const s of AUTO_SHELL_ORDER) {
      expect(resolveShell(s)).toBe(shells.includes(s) ? s : shells[0]);
    }
  });
});

describe('output cleaning', () => {
  it('strips ANSI sequences split across chunks', () => {
    const c = new StreamCleaner();
    const out = c.push('a\x1b[3') + c.push('1mred\x1b[0m b\x1b]0;title\x07c\r') + c.push('\nnext') + c.flush();
    expect(out).toBe('ared bc\nnext');
    expect(stripAnsi('\x1b[1;32mok\x1b[0m')).toBe('ok');
  });

  it('applies carriage-return progress updates', () => {
    expect(collapseCarriageReturns('10%\r50%\r100%\ndone\r\n')).toBe('100%\ndone\n');
  });
});

describe.each(shells)('runCommand with %s', (shell) => {
  const c = CASES[shell];

  it('passes quotes through untouched', async () => {
    const r = await run(shell, c.quotes[0]);
    expect(r.exitCode).toBe(0);
    expect(r.output.trim()).toBe(c.quotes[1]);
  });

  it('round-trips Georgian text (shell built-in and native program)', async () => {
    const r = await run(shell, c.georgian);
    expect(r.exitCode).toBe(0);
    expect(r.output.trim().split('\n').map((l) => l.trim())).toEqual([GEORGIAN, GEORGIAN]);
  });

  it('reports exit codes and captures stderr', async () => {
    const r = await run(shell, c.exit[0]);
    expect(r.exitCode).toBe(c.exit[1]);
    const e = await run(shell, c.stderr);
    expect(e.output.trim()).toBe('to-stderr');
  });

  it('runs in the requested cwd, also with a non-ASCII folder name', async () => {
    const dir = path.join(tmp, `${GEORGIAN}-${shell}`);
    mkdirSync(dir, { recursive: true });
    const cmd = shell === 'cmd' ? 'cd' : shell === 'gitbash' ? 'pwd -W' : '(Get-Location).Path';
    const r = await runCommand({ command: cmd, cwd: dir, shell, timeoutMs: 30_000 });
    expect(r.exitCode).toBe(0);
    expect(r.output.trim().replace(/\//g, '\\').toLowerCase()).toBe(dir.toLowerCase());
  });

  it('streams live output', async () => {
    const chunks: string[] = [];
    const r = await run(shell, c.quotes[0], { onOutput: (s) => chunks.push(s) });
    expect(chunks.join('')).toBe(r.output);
  });

  it('kills the whole process tree on timeout', async () => {
    let pid = 0;
    const r = await run(shell, sleeperCommand(shell), {
      timeoutMs: 4000,
      onOutput: (s) => {
        const m = /PID=(\d+)/.exec(s);
        if (m) pid = Number(m[1]);
      },
    });
    expect(r.timedOut).toBe(true);
    expect(r.exitCode).toBeNull();
    expect(r.durationMs).toBeLessThan(12_000);
    expect(pid).toBeGreaterThan(0);
    expect(await waitDead(pid)).toBe(true);
  });

  it('stops the process tree when aborted', async () => {
    const controller = new AbortController();
    let pid = 0;
    const r = await run(shell, sleeperCommand(shell), {
      signal: controller.signal,
      onOutput: (s) => {
        const m = /PID=(\d+)/.exec(s);
        if (m) {
          pid = Number(m[1]);
          controller.abort();
        }
      },
    });
    expect(r.cancelled).toBe(true);
    expect(r.timedOut).toBe(false);
    expect(r.exitCode).toBeNull();
    expect(pid).toBeGreaterThan(0);
    expect(await waitDead(pid)).toBe(true);
  });
});

describe('runCommand misc', () => {
  it('returns immediately when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const r = await runCommand({ command: 'echo hi', cwd: tmp, shell: shells[0]!, timeoutMs: 5000, signal: controller.signal });
    expect(r.cancelled).toBe(true);
    expect(r.output).toBe('');
  });

  it('keeps head and tail of huge output within the budget', async () => {
    const shell = shells[0]!;
    const cmd =
      shell === 'cmd' || shell === 'gitbash'
        ? `"${shell === 'gitbash' ? node.replace(/\\/g, '/') : node}" -e "for (let i = 0; i < 20000; i++) console.log('line ' + i)"`
        : `& '${node}' -e "for (let i = 0; i < 20000; i++) console.log('line ' + i)"`;
    const r = await runCommand({ command: cmd, cwd: tmp, shell, timeoutMs: 30_000, maxOutputChars: 10_000 });
    expect(r.exitCode).toBe(0);
    expect(r.truncated).toBe(true);
    expect(r.output.startsWith('line 0\n')).toBe(true);
    expect(r.output.trimEnd().endsWith('line 19999')).toBe(true);
    expect(r.output.length).toBeLessThan(10_200);
  });
});

describe.runIf(shells.includes('powershell'))('Windows PowerShell invocation details', () => {
  const ps = (command: string) => run('powershell', command);

  it('runs multi-line scripts with functions, pipelines and here-strings', async () => {
    const script = [
      'function Double($x) { $x * 2 }',
      '1..3 | ForEach-Object { Double $_ }',
      '$h = @"',
      'here "string" with $(1 + 1)',
      '"@',
      '$h',
    ].join('\r\n');
    const r = await ps(script);
    expect(r.exitCode).toBe(0);
    expect(r.output.trim().split('\n')).toEqual(['2', '4', '6', 'here "string" with 2']);
  });

  it('uses the exit code of the last statement (bash-like)', async () => {
    expect((await ps('cmd /c exit 7')).exitCode).toBe(7);
    expect((await ps("cmd /c exit 7; 'after'")).exitCode).toBe(0);
    expect((await ps("'before'; exit 9; 'never'")).exitCode).toBe(9);
    const missing = await ps('Get-Item C:\\definitely\\not\\here');
    expect(missing.exitCode).toBe(1);
    expect(missing.output).toMatch(/Cannot find path/);
  });

  it('prints plain-text errors (no CLIXML) and parser errors with user line numbers', async () => {
    const err = await ps("Write-Error 'werr'; 'after'");
    expect(err.output).not.toContain('CLIXML');
    expect(err.output).toContain('werr');
    expect(err.output).toContain('after');
    const parse = await ps("'ok'\r\nif ( {");
    expect(parse.exitCode).toBe(1);
    expect(parse.output).toMatch(/ParserError \(line 2, char \d+\)/);
    expect(parse.output).not.toContain('ok');
  });

  it('pipes UTF-8 into native programs and passes Georgian arguments', async () => {
    const r = await ps(
      `'${GEORGIAN}' | & '${node}' -e "process.stdin.on('data', function (d) { process.stdout.write(d) })"\r\n` +
        `& '${node}' -e "console.log(process.argv[1])" '${GEORGIAN} ქართული'`,
    );
    expect(r.exitCode).toBe(0);
    expect(r.output.trim().split('\n').map((l) => l.trim())).toEqual([GEORGIAN, `${GEORGIAN} ქართული`]);
  });

  it('has no command-line length limit for scripts', async () => {
    const r = await ps(`$a = '${'x'.repeat(50_000)}'\r\n$a.Length`);
    expect(r.exitCode).toBe(0);
    expect(r.output.trim()).toBe('50000');
  });

  it('does not show progress records or prompt for input', async () => {
    const r = await run('powershell', 'Read-Host "name"', { timeoutMs: 15_000 });
    expect(r.timedOut).toBe(false);
    expect(r.exitCode).not.toBe(0);
  });
});

describe.runIf(shells.includes('cmd'))('cmd invocation details', () => {
  it('expands variables, runs pipes and joins multi-line input', async () => {
    const r = await run('cmd', 'echo %OS%\r\nver | findstr /i "windows"');
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain('Windows_NT');
    expect(r.output).toMatch(/Microsoft Windows/);
  });

  it('keeps ! characters literal', async () => {
    const r = await run('cmd', 'echo hi!there');
    expect(r.output.trim()).toBe('hi!there');
  });
});

describe.runIf(shells.includes('gitbash'))('Git Bash invocation details', () => {
  it('runs loops and counts UTF-8 bytes', async () => {
    const r = await run('gitbash', `for i in 1 2; do echo "n$i"; done\nprintf '%s' '${GEORGIAN}' | wc -c`);
    expect(r.exitCode).toBe(0);
    expect(r.output.trim().split('\n').map((l) => l.trim())).toEqual(['n1', 'n2', '27']);
  });
});
