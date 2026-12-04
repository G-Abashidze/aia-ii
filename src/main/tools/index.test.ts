import { describe, expect, it } from 'vitest';
import { createToolRegistry } from './index';

describe('tool registry', () => {
  const registry = createToolRegistry();

  it('lists all tools with unique names', () => {
    const names = registry.list().map((t) => t.name);
    expect(names).toEqual(['read_file', 'write_file', 'edit_file', 'list_dir', 'glob', 'grep', 'run_command', 'todo_write']);
    expect(registry.get('grep')?.name).toBe('grep');
    expect(registry.get('nope')).toBeUndefined();
  });

  it('produces plain object JSON schemas without $schema', () => {
    for (const spec of registry.specs()) {
      const s = spec.inputSchema;
      expect(s.$schema).toBeUndefined();
      expect(s.type).toBe('object');
      expect(typeof s.properties).toBe('object');
      expect(Array.isArray(s.required)).toBe(true);
      expect(spec.description.length).toBeGreaterThan(40);
      // No constructs that weaker providers reject.
      const text = JSON.stringify(s);
      expect(text).not.toMatch(/"\$ref"|"\$defs"|"allOf"|"oneOf"/);
      expect(text).not.toContain(String(Number.MAX_SAFE_INTEGER));
    }
  });

  it('marks only required arguments as required', () => {
    const byName = Object.fromEntries(registry.specs().map((s) => [s.name, s.inputSchema]));
    expect(byName.read_file!.required).toEqual(['path']);
    expect(byName.edit_file!.required).toEqual(['path', 'old_string', 'new_string']);
    expect(byName.list_dir!.required).toEqual([]);
    expect(byName.run_command!.required).toEqual(['command']);
    const readProps = byName.read_file!.properties as Record<string, { type?: string }>;
    expect(readProps.offset!.type).toBe('integer');
  });

  it('accepts numbers sent as strings', () => {
    const parsed = registry.get('read_file')!.schema.parse({ path: 'a.txt', offset: '5' });
    expect(parsed).toEqual({ path: 'a.txt', offset: 5 });
  });
});
