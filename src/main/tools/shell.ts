/**
 * Shell detection and command execution for run_command.
 *
 * Invocation strategy (chosen empirically on Windows 11 / PowerShell 5.1, see shell.test.ts):
 *  - PowerShell / pwsh: the command is written to a temp UTF-8 file and loaded by a small
 *    ASCII bootstrap passed with -Command. The bootstrap switches the console encodings to
 *    UTF-8, syntax-checks the script (clean "ParserError (line, char)" messages), then
 *    dot-sources it as a ScriptBlock and maps the result to an exit code.
 *    Rejected alternatives: -EncodedCommand wraps every error on stderr in CLIXML
 *    ("#< CLIXML <Objs ...>"); -File is subject to machine/user execution-policy GPOs and
 *    reports errors against the temp file path; putting the whole script in -Command argv
 *    makes Write-Error echo the entire command line and is limited to ~32k chars.
 *  - cmd: a code page set with `chcp 65001` only applies to cmd instances started AFTER it
 *    (the running cmd keeps the code page it started with and prints "?????" for Georgian),
 *    so an outer cmd switches the code page and starts an inner cmd that runs the command.
 *    The command travels in an environment variable expanded with delayed expansion, so the
 *    outer cmd never parses its operators.
 *  - Git Bash: `bash.exe -c <command>` with LANG=C.UTF-8.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { ShellKind, ShellPreference } from '@shared/types';

const isWindows = process.platform === 'win32';

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

function envPath(): string[] {
  const raw = process.env.PATH ?? process.env.Path ?? '';
  return raw.split(path.delimiter).filter(Boolean);
}

function findOnPath(exe: string): string | null {
  for (const dir of envPath()) {
    const candidate = path.join(dir.replace(/^"|"$/g, ''), exe);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function systemRoot(): string {
  return process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows';
}

function findPwsh(): string | null {
  const roots = [process.env.ProgramFiles, process.env.ProgramW6432, process.env['ProgramFiles(x86)']].filter(
    (v): v is string => !!v,
  );
  for (const root of roots) {
    for (const sub of ['7', '7-preview']) {
      const p = path.join(root, 'PowerShell', sub, 'pwsh.exe');
      if (existsSync(p)) return p;
    }
  }
  return findOnPath('pwsh.exe');
}

function findWindowsPowerShell(): string | null {
  const p = path.join(systemRoot(), 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (existsSync(p)) return p;
  return findOnPath('powershell.exe');
}

function findCmd(): string | null {
  const comspec = process.env.ComSpec;
  if (comspec && existsSync(comspec)) return comspec;
  const p = path.join(systemRoot(), 'System32', 'cmd.exe');
  return existsSync(p) ? p : null;
}

function findGitBash(): string | null {
  const roots = [
    process.env.ProgramFiles,
    process.env.ProgramW6432,
    process.env['ProgramFiles(x86)'],
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs') : undefined,
  ].filter((v): v is string => !!v);
  for (const root of roots) {
    const p = path.join(root, 'Git', 'bin', 'bash.exe');
    if (existsSync(p)) return p;
  }
  // Derive from git.exe on PATH (…\Git\cmd\git.exe, …\Git\bin\git.exe, …\Git\mingw64\bin\git.exe).
  const git = findOnPath('git.exe');
  if (git) {
    let dir = path.dirname(git);
    for (let i = 0; i < 3; i++) {
      const p = path.join(dir, 'bin', 'bash.exe');
      if (existsSync(p)) return p;
      dir = path.dirname(dir);
    }
  }
  return null;
}

const shellPaths = new Map<ShellKind, string | null>();

/** Absolute path of a shell's executable, or null when it is not installed. */
export function shellExecutable(kind: ShellKind): string | null {
  if (shellPaths.has(kind)) return shellPaths.get(kind) ?? null;
  let found: string | null = null;
  if (isWindows) {
    if (kind === 'pwsh') found = findPwsh();
    else if (kind === 'powershell') found = findWindowsPowerShell();
    else if (kind === 'cmd') found = findCmd();
    else found = findGitBash();
  } else {
    if (kind === 'pwsh') found = findOnPath('pwsh');
    else if (kind === 'gitbash') found = existsSync('/bin/bash') ? '/bin/bash' : findOnPath('bash');
  }
  shellPaths.set(kind, found);
  return found;
}

/** Order used by the `auto` preference. */
export const AUTO_SHELL_ORDER: readonly ShellKind[] = ['pwsh', 'powershell', 'gitbash', 'cmd'];

/** Shells available on this machine, best first. */
export function detectShells(): ShellKind[] {
  return AUTO_SHELL_ORDER.filter((k) => shellExecutable(k) !== null);
}

/** Picks the shell for a preference, falling back to the best available one. */
export function resolveShell(preference: ShellPreference): ShellKind {
  if (preference !== 'auto' && shellExecutable(preference)) return preference;
  return detectShells()[0] ?? (isWindows ? 'cmd' : 'gitbash');
}

// ---------------------------------------------------------------------------
// Output processing
// ---------------------------------------------------------------------------

// CSI, OSC (BEL or ST terminated) and two-character escape sequences.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
// eslint-disable-next-line no-control-regex
const ANSI_AT_START_RE = /^(?:\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_])/;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

/** Removes ANSI sequences from a stream, carrying incomplete sequences/CRs to the next chunk. */
export class StreamCleaner {
  private carry = '';

  push(chunk: string): string {
    let text = this.carry + chunk;
    this.carry = '';
    const esc = text.lastIndexOf('\x1b');
    if (esc !== -1 && text.length - esc < 256 && !ANSI_AT_START_RE.test(text.slice(esc))) {
      this.carry = text.slice(esc);
      text = text.slice(0, esc);
    }
    if (text.endsWith('\r')) {
      this.carry = '\r' + this.carry;
      text = text.slice(0, -1);
    }
    return stripAnsi(text).replace(/\r\n/g, '\n');
  }

  flush(): string {
    const rest = stripAnsi(this.carry).replace(/\r\n/g, '\n');
    this.carry = '';
    return rest;
  }
}

/** Applies carriage returns (progress bars): each line keeps only the text after its last '\r'. */
export function collapseCarriageReturns(text: string): string {
  if (!text.includes('\r')) return text;
  return text
    .split('\n')
    .map((line) => {
      const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
      const i = trimmed.lastIndexOf('\r');
      return i === -1 ? trimmed : trimmed.slice(i + 1);
    })
    .join('\n');
}

/** Keeps the first and the last part of a stream within a memory budget. */
class HeadTailBuffer {
  private head = '';
  private tail = '';
  private dropped = 0;
  constructor(private readonly headMax: number, private readonly tailMax: number) {}

  append(text: string): void {
    if (this.head.length < this.headMax) {
      const room = this.headMax - this.head.length;
      this.head += text.slice(0, room);
      text = text.slice(room);
      if (!text) return;
    }
    this.tail += text;
    if (this.tail.length > this.tailMax * 2) {
      const cut = this.tail.length - this.tailMax;
      this.dropped += cut;
      this.tail = this.tail.slice(cut);
    }
  }

  toString(): { text: string; truncated: boolean } {
    let tail = this.tail;
    let dropped = this.dropped;
    if (tail.length > this.tailMax) {
      dropped += tail.length - this.tailMax;
      tail = tail.slice(tail.length - this.tailMax);
    }
    if (dropped === 0) return { text: this.head + tail, truncated: false };
    return { text: `${this.head}\n\n... [${dropped} characters omitted] ...\n\n${tail}`, truncated: true };
  }
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

export interface RunCommandOptions {
  command: string;
  cwd: string;
  shell: ShellKind;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Live output (stdout+stderr, ANSI stripped, CRLF normalized). */
  onOutput?: (chunk: string) => void;
  /** Memory budget for the returned output (head + tail are kept). Default 400k chars. */
  maxOutputChars?: number;
}

export interface RunCommandResult {
  /** Combined stdout+stderr, ANSI stripped, progress-bar carriage returns applied. */
  output: string;
  /** null when the process was killed (timeout/cancel) or could not be started. */
  exitCode: number | null;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
  /** true when the middle of the output was dropped to stay within maxOutputChars. */
  truncated: boolean;
  /** Set when the shell could not be started. */
  spawnError?: string;
}

function commandEnv(shell: ShellKind): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0',
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  if (shell === 'gitbash') {
    if (!env.LANG && !env.LC_ALL) env.LANG = 'C.UTF-8';
    env.CHERE_INVOKING = '1';
  }
  return env;
}

function psQuote(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

/**
 * ASCII-only bootstrap (no double quotes, so argv quoting cannot break it).
 * Exit code: 0 when the last statement succeeded; otherwise the last native exit
 * code, or 1. An explicit `exit N` in the script wins.
 */
export function powershellBootstrap(scriptPath: string): string {
  const p = psQuote(scriptPath);
  return [
    "$ProgressPreference='SilentlyContinue'",
    '$__aiaEnc=New-Object System.Text.UTF8Encoding $false',
    'try{[Console]::OutputEncoding=$__aiaEnc}catch{}',
    '$OutputEncoding=$__aiaEnc',
    `$__aiaText=[IO.File]::ReadAllText(${p},[Text.Encoding]::UTF8)`,
    `Remove-Item -LiteralPath ${p} -Force -ErrorAction SilentlyContinue`,
    '$__aiaErrs=$null',
    '[void][Management.Automation.Language.Parser]::ParseInput($__aiaText,[ref]$null,[ref]$__aiaErrs)',
    "if($__aiaErrs){foreach($__e in $__aiaErrs){[Console]::Error.WriteLine(('ParserError (line {0}, char {1}): {2}' -f $__e.Extent.StartLineNumber,$__e.Extent.StartColumnNumber,$__e.Message))};exit 1}",
    '$global:LASTEXITCODE=0',
    '$global:__aiaOk=$true',
    "Remove-Variable __aiaEnc,__aiaErrs -ErrorAction SilentlyContinue",
    ". ([ScriptBlock]::Create($__aiaText+[Environment]::NewLine+'$global:__aiaOk=$?'))",
    'if($global:__aiaOk){exit 0}',
    'if($global:LASTEXITCODE){exit $global:LASTEXITCODE}',
    'exit 1',
  ].join(';');
}

interface Invocation {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  verbatim: boolean;
  tempFile?: string;
}

async function buildInvocation(shell: ShellKind, command: string): Promise<Invocation> {
  const exe = shellExecutable(shell);
  if (!exe) throw new Error(`Shell "${shell}" is not available on this machine.`);
  const env = commandEnv(shell);

  if (shell === 'powershell' || shell === 'pwsh') {
    const tempFile = path.join(os.tmpdir(), `aia-cmd-${randomBytes(6).toString('hex')}.ps1`);
    await fs.writeFile(tempFile, '\ufeff' + command, 'utf8');
    return {
      file: exe,
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', powershellBootstrap(tempFile)],
      env,
      verbatim: false,
      tempFile,
    };
  }

  if (shell === 'cmd') {
    // cmd /c cannot run multi-line input; chain the lines instead.
    const single = command
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .join(' & ');
    env.AIA_CMD = single;
    return {
      file: exe,
      args: ['/d', '/v:on', '/s', '/c', `"chcp 65001>nul & "${exe}" /d /v:off /s /c "!AIA_CMD!""`],
      env,
      verbatim: true,
    };
  }

  return { file: exe, args: ['-c', command], env, verbatim: false };
}

/** Kills a process and all of its descendants. */
export function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (isWindows) {
    try {
      const killer = spawn(path.join(systemRoot(), 'System32', 'taskkill.exe'), ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.on('error', () => child.kill());
    } catch {
      child.kill();
    }
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      child.kill('SIGKILL');
    }
  }
}

/** Runs a command in a shell. Never rejects. */
export async function runCommand(options: RunCommandOptions): Promise<RunCommandResult> {
  const start = Date.now();
  const maxChars = options.maxOutputChars ?? 400_000;
  const buffer = new HeadTailBuffer(Math.floor(maxChars * 0.25), Math.ceil(maxChars * 0.75));

  const finish = (partial: Partial<RunCommandResult>): RunCommandResult => {
    const { text, truncated } = buffer.toString();
    return {
      output: collapseCarriageReturns(text),
      exitCode: null,
      timedOut: false,
      cancelled: false,
      truncated,
      durationMs: Date.now() - start,
      ...partial,
    };
  };

  if (options.signal?.aborted) return finish({ cancelled: true });

  let invocation: Invocation;
  try {
    invocation = await buildInvocation(options.shell, options.command);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    buffer.append(msg);
    return finish({ spawnError: msg });
  }

  return new Promise<RunCommandResult>((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(invocation.file, invocation.args, {
        cwd: options.cwd,
        env: invocation.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: invocation.verbatim,
        detached: !isWindows,
      });
    } catch (err) {
      const msg = `Failed to start ${options.shell}: ${err instanceof Error ? err.message : String(err)}`;
      buffer.append(msg);
      if (invocation.tempFile) void fs.rm(invocation.tempFile, { force: true }).catch(() => undefined);
      resolve(finish({ spawnError: msg }));
      return;
    }

    let timedOut = false;
    let cancelled = false;
    let killed = false;
    let settled = false;
    let exitCode: number | null = null;
    let exited = false;
    let spawnError: string | undefined;

    const outCleaner = new StreamCleaner();
    const errCleaner = new StreamCleaner();
    const outDecoder = new TextDecoder('utf-8');
    const errDecoder = new TextDecoder('utf-8');
    const emit = (text: string) => {
      if (!text) return;
      buffer.append(text);
      try {
        options.onOutput?.(text);
      } catch {
        /* listener errors must not break the command */
      }
    };
    child.stdout?.on('data', (b: Buffer) => emit(outCleaner.push(outDecoder.decode(b, { stream: true }))));
    child.stderr?.on('data', (b: Buffer) => emit(errCleaner.push(errDecoder.decode(b, { stream: true }))));

    const kill = () => {
      if (killed || exited) return;
      killed = true;
      killProcessTree(child);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, Math.max(1, options.timeoutMs));

    const onAbort = () => {
      cancelled = true;
      kill();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    let graceTimer: NodeJS.Timeout | undefined;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      options.signal?.removeEventListener('abort', onAbort);
      emit(outCleaner.push(outDecoder.decode()) + outCleaner.flush());
      emit(errCleaner.push(errDecoder.decode()) + errCleaner.flush());
      if (invocation.tempFile) void fs.rm(invocation.tempFile, { force: true }).catch(() => undefined);
      resolve(
        finish({
          exitCode: killed || spawnError ? null : exitCode,
          timedOut,
          cancelled,
          ...(spawnError ? { spawnError } : {}),
        }),
      );
    };

    child.on('error', (err) => {
      spawnError = `Failed to start ${options.shell}: ${err.message}`;
      buffer.append(spawnError);
      settle();
    });
    child.on('exit', (code) => {
      exited = true;
      exitCode = code;
      // Background processes may keep the pipes open: do not wait for them forever.
      graceTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        settle();
      }, 1500);
    });
    child.on('close', () => settle());
  });
}
