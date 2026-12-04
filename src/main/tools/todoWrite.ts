import { z } from 'zod';
import type { TodoItem } from '@shared/types';
import type { Tool } from '../contracts';

const schema = z.object({
  todos: z
    .array(
      z.object({
        id: z.string().optional().describe('Stable id of the item (optional).'),
        content: z.string().min(1).describe('What needs to be done, as a short imperative sentence.'),
        status: z.enum(['pending', 'in_progress', 'completed']),
      }),
    )
    .describe('The complete task list. It replaces the previous list.'),
});

type Input = z.infer<typeof schema>;

const MARK: Record<TodoItem['status'], string> = { pending: '[ ]', in_progress: '[~]', completed: '[x]' };

export const todoWriteTool: Tool<Input> = {
  name: 'todo_write',
  description:
    'Create or update the task list shown to the user for multi-step work. Send the COMPLETE list every time (it replaces the old one). ' +
    'Statuses: pending, in_progress, completed. Keep exactly one item in_progress while working and mark items completed as soon as they are done. ' +
    'Skip it for simple one-step requests.',
  schema,
  readOnly: true,
  async execute(input, ctx) {
    const used = new Set<string>();
    const todos: TodoItem[] = input.todos.map((t, i) => {
      let id = t.id?.trim() || String(i + 1);
      while (used.has(id)) id = `${id}-${i + 1}`;
      used.add(id);
      return { id, content: t.content.trim(), status: t.status };
    });
    ctx.setTodos(todos);

    const done = todos.filter((t) => t.status === 'completed').length;
    const active = todos.filter((t) => t.status === 'in_progress').length;
    const list = todos.map((t) => `${MARK[t.status]} ${t.content}`).join('\n');
    const header = `Task list updated: ${todos.length} item${todos.length === 1 ? '' : 's'} (${done} completed, ${active} in progress, ${todos.length - done - active} pending).`;
    return {
      content: todos.length ? `${header}\n${list}` : 'Task list cleared.',
      display: { kind: 'todos', todos },
    };
  },
};
