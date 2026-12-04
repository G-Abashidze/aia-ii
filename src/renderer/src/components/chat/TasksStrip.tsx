import { useState } from 'react';
import { ChevronUp, ListTodo } from 'lucide-react';
import type { TodoItem } from '@shared/types';
import { useT } from '../../i18n';
import { todoProgress } from '../../lib/toolSummary';
import { TodoList } from './TodoList';

export function TasksStrip({ todos }: { todos: TodoItem[] }) {
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const { done, total } = todoProgress(todos);
  const current = todos.find((x) => x.status === 'in_progress');
  return (
    <div className={`tasks-strip${open ? ' is-open' : ''}`} data-testid="tasks-strip">
      <button
        type="button"
        className="tasks-header"
        aria-expanded={open}
        aria-label={open ? t('tasks.hide') : t('tasks.show')}
        onClick={() => setOpen(!open)}
      >
        <ListTodo size={14} aria-hidden="true" />
        <span className="tasks-title">{t('tasks.title')}</span>
        <span className="tasks-count">{t('tasks.progress', { done, total })}</span>
        <span className="tasks-bar" aria-hidden="true">
          <span style={{ width: `${total ? (done / total) * 100 : 0}%` }} />
        </span>
        {!open && current && <span className="tasks-current">{current.content}</span>}
        <ChevronUp size={14} className={`tasks-chevron${open ? ' is-open' : ''}`} aria-hidden="true" />
      </button>
      {open && (
        <div className="tasks-body">
          <TodoList todos={todos} />
        </div>
      )}
    </div>
  );
}
