import { Circle, CircleCheck, CircleDot } from 'lucide-react';
import type { TodoItem } from '@shared/types';
import { useT } from '../../i18n';

export function TodoList({ todos }: { todos: TodoItem[] }) {
  const { t } = useT();
  return (
    <ul className="todo-list">
      {todos.map((todo) => (
        <li key={todo.id} className={`todo-item is-${todo.status}`}>
          <span className="todo-icon" aria-hidden="true">
            {todo.status === 'completed' ? (
              <CircleCheck size={14} />
            ) : todo.status === 'in_progress' ? (
              <CircleDot size={14} />
            ) : (
              <Circle size={14} />
            )}
          </span>
          <span className="todo-text">{todo.content}</span>
          <span className="visually-hidden">({t(`tasks.status.${todo.status}`)})</span>
        </li>
      ))}
    </ul>
  );
}
