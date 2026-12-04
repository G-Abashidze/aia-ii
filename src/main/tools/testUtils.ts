/** Helpers for the tools tests (not shipped code paths). */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ApprovalDecision, ApprovalPayload, TodoItem } from '@shared/types';
import type { ToolContext } from '../contracts';

export interface FakeContext extends ToolContext {
  approvals: ApprovalPayload[];
  output: string[];
  todos: TodoItem[];
  decision: ApprovalDecision;
  controller: AbortController;
}

export function makeTempDir(prefix = 'aia-tools-'): string {
  return realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
}

export function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

export function fakeContext(workspaceRoot: string, overrides: Partial<FakeContext> = {}): FakeContext {
  const controller = overrides.controller ?? new AbortController();
  const ctx: FakeContext = {
    workspaceRoot,
    toolCallId: 'call_1',
    signal: controller.signal,
    shell: 'auto',
    defaultCommandTimeoutMs: 60_000,
    approvals: [],
    output: [],
    todos: [],
    decision: { type: 'allow' },
    controller,
    emitOutput(chunk) {
      ctx.output.push(chunk);
    },
    async requestApproval(payload) {
      ctx.approvals.push(payload);
      return ctx.decision;
    },
    getTodos() {
      return ctx.todos;
    },
    setTodos(todos) {
      ctx.todos = todos;
    },
    ...overrides,
  };
  return ctx;
}
