import { z } from 'zod';
import type { Tool, ToolRegistry, ToolSpec } from '../contracts';
import { editFileTool } from './editFile';
import { globTool } from './glob';
import { grepTool } from './grep';
import { listDirTool } from './listDir';
import { readFileTool } from './readFile';
import { runCommandTool } from './runCommand';
import { todoWriteTool } from './todoWrite';
import { writeFileTool } from './writeFile';

export { deniedOutcome } from './common';
export { suggestCommandRule, matchesCommandRule } from './commandRules';
export { detectShells, resolveShell, runCommand } from './shell';

/** zod adds ±MAX_SAFE_INTEGER bounds to .int(); they are noise for models and some providers reject them. */
function stripSafeIntegerBounds(node: unknown): void {
  if (Array.isArray(node)) {
    node.forEach(stripSafeIntegerBounds);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;
  if (obj.maximum === Number.MAX_SAFE_INTEGER) delete obj.maximum;
  if (obj.minimum === Number.MIN_SAFE_INTEGER) delete obj.minimum;
  Object.values(obj).forEach(stripSafeIntegerBounds);
}

/** JSON Schema for a tool's arguments, in the plain shape every provider accepts. */
export function toInputSchema(schema: z.ZodType): Record<string, unknown> {
  // `input` describes what the model must send (coerced/optional fields stay optional).
  const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
  delete json.$schema;
  stripSafeIntegerBounds(json);
  if (json.type !== 'object') throw new Error('Tool schemas must be objects.');
  if (!json.properties) json.properties = {};
  if (!Array.isArray(json.required)) json.required = [];
  return json;
}

export function createToolRegistry(): ToolRegistry {
  const tools: Tool[] = [
    readFileTool,
    writeFileTool,
    editFileTool,
    listDirTool,
    globTool,
    grepTool,
    runCommandTool,
    todoWriteTool,
  ];
  const byName = new Map(tools.map((t) => [t.name, t]));
  let cachedSpecs: ToolSpec[] | null = null;

  return {
    list: () => [...tools],
    get: (name) => byName.get(name),
    specs() {
      cachedSpecs ??= tools.map((t) => ({ name: t.name, description: t.description, inputSchema: toInputSchema(t.schema) }));
      return cachedSpecs.map((s) => ({ ...s, inputSchema: structuredClone(s.inputSchema) }));
    },
  };
}
