import { promises as fs } from 'node:fs';
import { z } from 'zod';
import type { Tool } from '../contracts';
import { suggestCommandRule } from './commandRules';
import { deniedOutcome, errorMessage, errorOutcome, isAllowed, truncateMiddle } from './common';
import { resolveWorkspacePath } from './pathSafety';
import { resolveShell, runCommand } from './shell';

/** Output returned to the model (head + tail are kept). */
export const MODEL_OUTPUT_CHARS = 30_000;
/** Output kept for the UI. */
const DISPLAY_OUTPUT_CHARS = 200_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 60 * 60 * 1000;

const schema = z.object({
  command: z.string().min(1).describe('The command to run, in the syntax of the shell named in the result (PowerShell by default).'),
  cwd: z.string().optional().describe('Working folder, relative to the project root. Default: the project root.'),
  timeout_ms: z.coerce
    .number()
    .int()
    .positive()
    .optional()
    .describe('Timeout in milliseconds (default set by the user, usually 2 minutes). Use more for builds or installs.'),
});

type Input = z.infer<typeof schema>;

function formatDuration(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

export const runCommandTool: Tool<Input> = {
  name: 'run_command',
  description:
    'Run a shell command on Windows in the project folder and return its combined output and exit code. ' +
    'The shell is PowerShell unless the user chose another (cmd or Git Bash); write commands for that shell, e.g. use ";" or "&&" carefully and ' +
    'PowerShell syntax like Get-ChildItem only in PowerShell. Commands cannot be interactive (no input is available): pass flags such as -y / --yes. ' +
    'Do not start servers or watchers that never exit. Long output is shortened. The user may need to approve the command.',
  schema,
  readOnly: false,
  async execute(input, ctx) {
    const command = input.command.trim();
    if (!command) return errorOutcome('The command is empty.');

    let cwd;
    try {
      cwd = await resolveWorkspacePath(ctx.workspaceRoot, input.cwd);
    } catch (err) {
      return errorOutcome(errorMessage(err));
    }
    try {
      if (!(await fs.stat(cwd.abs)).isDirectory()) return errorOutcome(`cwd ${cwd.rel} is not a folder.`);
    } catch {
      return errorOutcome(`cwd folder not found: ${cwd.rel}`);
    }

    const shell = resolveShell(ctx.shell);
    const requested = input.timeout_ms ?? ctx.defaultCommandTimeoutMs;
    const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.round(requested)));

    const decision = await ctx.requestApproval({
      kind: 'command',
      command,
      cwd: cwd.abs,
      shell,
      timeoutMs,
      suggestedRule: suggestCommandRule(command),
    });
    if (!isAllowed(decision)) return deniedOutcome(decision);
    if (ctx.signal.aborted) return errorOutcome('Cancelled before the command was started.');

    const result = await runCommand({
      command,
      cwd: cwd.abs,
      shell,
      timeoutMs,
      signal: ctx.signal,
      onOutput: (chunk) => ctx.emitOutput(chunk),
    });

    const output = result.output.replace(/\s+$/, '');
    const forModel = truncateMiddle(output, MODEL_OUTPUT_CHARS).text;
    let status: string;
    if (result.spawnError) status = `Failed to start the command: ${result.spawnError}`;
    else if (result.timedOut) status = `Timed out after ${formatDuration(timeoutMs)}; the process and its children were stopped. Increase timeout_ms if the command needs more time.`;
    else if (result.cancelled) status = 'Cancelled by the user; the process was stopped.';
    else status = `Exit code ${result.exitCode ?? 'unknown'} (${formatDuration(result.durationMs)}, ${shell}).`;

    const isError = !!result.spawnError || result.timedOut || result.cancelled || result.exitCode !== 0;
    return {
      content: `${forModel || '(no output)'}\n\n[${status}]`,
      isError,
      display: {
        kind: 'command',
        command,
        cwd: cwd.abs,
        shell,
        output: truncateMiddle(output, DISPLAY_OUTPUT_CHARS).text,
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
      },
    };
  },
};
