import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ShellKind } from '@shared/types';

/** Files checked (in order) in the project root for project-specific instructions. */
export const PROJECT_INSTRUCTION_FILES = ['AIA.md', 'AGENTS.md', 'CLAUDE.md'] as const;
export const PROJECT_INSTRUCTIONS_CAP = 8_000;
export const CUSTOM_INSTRUCTIONS_CAP = 8_000;

const SHELL_NAMES: Record<ShellKind, string> = {
  powershell: 'Windows PowerShell 5.1 (PowerShell syntax)',
  pwsh: 'PowerShell 7 (PowerShell syntax)',
  cmd: 'cmd.exe (batch syntax)',
  gitbash: 'Git Bash (bash syntax)',
};

export interface ProjectInstructions {
  file: string;
  text: string;
}

/** Reads the first existing instruction file of the project root, capped. */
export async function loadProjectInstructions(projectPath: string): Promise<ProjectInstructions | null> {
  for (const file of PROJECT_INSTRUCTION_FILES) {
    let text: string;
    try {
      text = await readFile(join(projectPath, file), 'utf8');
    } catch {
      continue;
    }
    text = text.replace(/^﻿/, '').trim();
    if (!text) continue;
    if (text.length > PROJECT_INSTRUCTIONS_CAP) text = `${text.slice(0, PROJECT_INSTRUCTIONS_CAP)}\n[...truncated]`;
    return { file, text };
  }
  return null;
}

/** Local calendar date as YYYY-MM-DD (no time, so the prompt stays stable during a run). */
export function formatDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export interface SystemPromptInput {
  projectPath: string;
  shell: ShellKind;
  /** Epoch ms; only the date is used. */
  now: number;
  projectInstructions?: ProjectInstructions | null;
  customInstructions?: string;
}

export function buildSystemPrompt(input: SystemPromptInput): string {
  const sections: string[] = [];
  sections.push(
    `You are AIA, a coding assistant that works directly in the user's project on their Windows computer. You read and explain code, fix bugs, add features, refactor, and run builds and tests using the tools provided.`,
  );
  sections.push(
    [
      '# Environment',
      '- OS: Windows',
      `- Shell used by run_command: ${SHELL_NAMES[input.shell]}`,
      `- Project folder: ${input.projectPath}`,
      `- Today's date: ${formatDate(input.now)}`,
    ].join('\n'),
  );
  sections.push(
    [
      '# How to work',
      '- Look at the project with the tools instead of guessing. Read a file before you edit it.',
      '- Make focused changes with edit_file; rewrite a whole file only when it is new or most of it changes.',
      '- Stay inside the project folder.',
      '- Commands must be non-interactive and finish on their own: no prompts, editors, watchers or servers that keep running. Use the syntax of the shell above.',
      '- Never run destructive commands (deleting files or folders, git reset --hard, git clean, force push, etc.) unless the user asked for it.',
      '- If a tool call fails, read the error and correct the call instead of repeating it unchanged.',
      '- If the user denies an action, do not retry it; adjust or ask.',
      '- For tasks with several steps, keep a short plan with todo_write and update it as you go.',
      '- When the work is done, stop calling tools and briefly summarize what you changed.',
    ].join('\n'),
  );
  sections.push(
    [
      '# Style',
      '- Be concise and direct. Use Markdown; put code, file paths and commands in backticks.',
      "- Answer in the user's language.",
      '- If the request is unclear or risky, ask before acting.',
    ].join('\n'),
  );
  if (input.projectInstructions) {
    sections.push(`# Project instructions (from ${input.projectInstructions.file})\n${input.projectInstructions.text}`);
  }
  let custom = (input.customInstructions ?? '').trim();
  if (custom) {
    if (custom.length > CUSTOM_INSTRUCTIONS_CAP) custom = custom.slice(0, CUSTOM_INSTRUCTIONS_CAP);
    sections.push(`# User instructions\n${custom}`);
  }
  return sections.join('\n\n');
}
