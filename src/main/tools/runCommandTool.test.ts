import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CommandApproval } from '@shared/types';
import { runCommandTool } from './runCommand';
import { detectShells } from './shell';
import { fakeContext, makeTempDir, removeDir } from './testUtils';

const shell = detectShells().includes('cmd') ? 'cmd' : detectShells()[0]!;
let root: string;

beforeAll(() => {
  root = makeTempDir();
  mkdirSync(path.join(root, 'sub'));
});
afterAll(() => removeDir(root));

describe('run_command tool', () => {
  it('asks for approval with shell, cwd, timeout and suggested rule, then runs', async () => {
    const ctx = fakeContext(root, { shell });
    const r = await runCommandTool.execute({ command: 'echo hello', cwd: 'sub', timeout_ms: 20_000 }, ctx);
    const approval = ctx.approvals[0] as CommandApproval;
    expect(approval).toMatchObject({
      kind: 'command',
      command: 'echo hello',
      cwd: path.join(root, 'sub'),
      shell,
      timeoutMs: 20_000,
      suggestedRule: { type: 'prefix', prefix: 'echo hello' },
    });
    expect(r.isError).toBe(false);
    expect(r.content).toMatch(/^hello/);
    expect(r.content).toContain('Exit code 0');
    expect(ctx.output.join('')).toContain('hello');
    expect(r.display).toMatchObject({ kind: 'command', exitCode: 0, timedOut: false, shell, cwd: path.join(root, 'sub') });
  });

  it('does not run when denied', async () => {
    const ctx = fakeContext(root, { shell, decision: { type: 'deny', reason: 'too risky' } });
    const r = await runCommandTool.execute({ command: 'echo should-not-run' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toContain('too risky');
    expect(ctx.output).toEqual([]);
  });

  it('marks failures and timeouts as errors', async () => {
    const ctx = fakeContext(root, { shell });
    const fail = await runCommandTool.execute({ command: shell === 'cmd' ? 'exit /b 2' : 'exit 2' }, ctx);
    expect(fail.isError).toBe(true);
    expect(fail.content).toContain('Exit code 2');

    const node = process.execPath;
    const sleeper =
      shell === 'cmd' ? `"${node}" -e "setTimeout(function () {}, 60000)"` : `& '${node}' -e "setTimeout(function () {}, 60000)"`;
    const slow = await runCommandTool.execute({ command: sleeper, timeout_ms: 1500 }, ctx);
    expect(slow.isError).toBe(true);
    expect(slow.content).toMatch(/Timed out/);
    expect(slow.display).toMatchObject({ timedOut: true, exitCode: null });
  });

  it('refuses a cwd outside the project without asking', async () => {
    const ctx = fakeContext(root, { shell });
    const r = await runCommandTool.execute({ command: 'echo x', cwd: '..' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/outside the project/);
    expect(ctx.approvals).toHaveLength(0);
  });

  it('offers no rule for chained commands', async () => {
    const ctx = fakeContext(root, { shell, decision: { type: 'deny' } });
    await runCommandTool.execute({ command: 'echo a && echo b' }, ctx);
    expect((ctx.approvals[0] as CommandApproval).suggestedRule).toBeNull();
  });
});
