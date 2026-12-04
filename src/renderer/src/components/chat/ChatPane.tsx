import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, FolderOpen, Plug, Sparkles } from 'lucide-react';
import { useT } from '../../i18n';
import { basename } from '../../lib/format';
import {
  focusComposer,
  NEW_CHAT_KEY,
  openSettings,
  pickProjectFolder,
  setComposerText,
  useApp,
} from '../../store/app';
import { Button, Spinner } from '../ui/Button';
import { Composer } from './Composer';
import { TasksStrip } from './TasksStrip';
import { Transcript } from './Transcript';

/** Scroll container that follows new content until the user scrolls up. */
function useStickToBottom(resetKey: string) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [atBottom, setAtBottom] = useState(true);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth && !reduce ? 'smooth' : 'auto' });
    stick.current = true;
    setAtBottom(true);
  }, []);

  useLayoutEffect(() => {
    stick.current = true;
    setAtBottom(true);
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [resetKey]);

  useEffect(() => {
    const content = contentRef.current;
    const el = scrollRef.current;
    if (!content || !el) return;
    const ro = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    ro.observe(content);
    return () => ro.disconnect();
  }, [resetKey]);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    stick.current = near;
    setAtBottom(near);
  }, []);

  return { scrollRef, contentRef, atBottom, onScroll, scrollToBottom };
}

export function ChatPane() {
  const { t } = useT();
  const settings = useApp((s) => s.settings);
  const activeId = useApp((s) => s.activeSessionId);
  const snapshot = useApp((s) => (s.activeSessionId ? s.open[s.activeSessionId] : undefined));
  const project = settings?.lastProjectPath ?? null;
  const hasProvider = (settings?.providers.length ?? 0) > 0;
  const { scrollRef, contentRef, atBottom, onScroll, scrollToBottom } = useStickToBottom(
    `${activeId ?? NEW_CHAT_KEY}|${hasProvider && project ? 'chat' : 'empty'}|${snapshot ? 'loaded' : 'loading'}`,
  );

  if (!hasProvider) {
    return (
      <main className="chat-pane">
        <EmptyState
          icon={<Plug size={28} />}
          title={t('empty.noProviderTitle')}
          body={t('empty.noProviderBody')}
          action={
            <Button variant="primary" onClick={() => openSettings('providers', { addProvider: true })} data-testid="empty-add-provider">
              {t('empty.addProvider')}
            </Button>
          }
        />
      </main>
    );
  }

  if (!project) {
    return (
      <main className="chat-pane">
        <EmptyState
          icon={<FolderOpen size={28} />}
          title={t('empty.noProjectTitle')}
          body={t('empty.noProjectBody')}
          action={
            <Button variant="primary" icon={<FolderOpen size={16} />} onClick={() => void pickProjectFolder()} data-testid="empty-choose-project">
              {t('sidebar.chooseProject')}
            </Button>
          }
        />
      </main>
    );
  }

  const loading = activeId !== null && !snapshot;
  const session = snapshot?.session ?? null;
  const running = snapshot?.run.running ?? false;
  const title = session ? session.title || t('sidebar.untitled') : t('sidebar.newChat');

  return (
    <main className="chat-pane" aria-label={title}>
      <header className="chat-header">
        <h1 className="chat-title" title={title}>
          {title}
        </h1>
        <span className="chat-project" title={project}>
          {basename(project)}
        </span>
      </header>
      <div className="chat-scroll" ref={scrollRef} onScroll={onScroll}>
        <div className="chat-column" ref={contentRef}>
          {loading ? (
            <div className="chat-loading">
              <Spinner size={20} label={t('app.loading')} />
            </div>
          ) : snapshot && snapshot.session.messages.length > 0 ? (
            <Transcript snapshot={snapshot} />
          ) : snapshot && (snapshot.run.running || snapshot.run.lastEnd) ? (
            <Transcript snapshot={snapshot} />
          ) : (
            <NewChatIntro sessionId={activeId} />
          )}
        </div>
      </div>
      {!atBottom && (
        <button type="button" className="jump-latest" onClick={() => scrollToBottom(true)} data-testid="jump-latest">
          <ArrowDown size={14} aria-hidden="true" />
          {t('chat.jumpToLatest')}
        </button>
      )}
      <div className="chat-bottom">
        <div className="chat-column">
          {session && session.todos.length > 0 && <TasksStrip todos={session.todos} />}
          <Composer session={session} running={running} />
        </div>
      </div>
    </main>
  );
}

function NewChatIntro({ sessionId }: { sessionId: string | null }) {
  const { t } = useT();
  const examples = [t('chat.example1'), t('chat.example2'), t('chat.example3'), t('chat.example4')];
  const key = sessionId ?? NEW_CHAT_KEY;
  return (
    <div className="new-chat-intro" data-testid="new-chat-intro">
      <div className="intro-mark" aria-hidden="true">
        <Sparkles size={22} />
      </div>
      <h2 className="intro-title">{t('chat.emptyTitle')}</h2>
      <p className="intro-body">{t('chat.emptyBody')}</p>
      <div className="intro-examples">
        {examples.map((ex) => (
          <button
            key={ex}
            type="button"
            className="example-card"
            data-testid="example-prompt"
            onClick={() => {
              setComposerText(key, ex);
              focusComposer();
            }}
          >
            {ex}
          </button>
        ))}
      </div>
    </div>
  );
}

export function EmptyState({
  icon,
  title,
  body,
  action,
}: {
  icon: ReactNode;
  title: string;
  body: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      <div className="empty-icon" aria-hidden="true">
        {icon}
      </div>
      <h2 className="empty-title">{title}</h2>
      <p className="empty-body">{body}</p>
      {action}
    </div>
  );
}
