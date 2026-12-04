import { memo, useState } from 'react';
import { ChevronsUpDown, Ellipsis, Folder, FolderOpen, MessageSquare, Pencil, Settings, ShieldAlert, SquarePen, Trash2 } from 'lucide-react';
import type { SessionMeta } from '@shared/types';
import { useT } from '../i18n';
import { basename, relativeTime } from '../lib/format';
import {
  deleteSessionAction,
  newChat,
  openSession,
  openSettings,
  pickProjectFolder,
  renameSessionAction,
  samePath,
  selectProject,
  useApp,
} from '../store/app';
import { IDLE_INDICATOR, type SessionIndicator } from '../store/sessionEvents';
import { Button, IconButton, Spinner } from './ui/Button';
import { ConfirmDialog } from './ui/Dialog';
import { Menu, MenuItem, MenuLabel, MenuSeparator } from './ui/Menu';

export function Sidebar() {
  const { t } = useT();
  const settings = useApp((s) => s.settings);
  const sessions = useApp((s) => s.sessions);
  const indicators = useApp((s) => s.indicators);
  const activeId = useApp((s) => s.activeSessionId);
  const project = settings?.lastProjectPath ?? null;
  const projectSessions = project ? sessions.filter((s) => samePath(s.projectPath, project)) : [];

  return (
    <nav className="sidebar" aria-label={t('app.name')}>
      <div className="sidebar-top">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            A
          </span>
          <span className="brand-name">{t('app.name')}</span>
        </div>
        <Button
          variant="secondary"
          className="new-chat-btn"
          icon={<SquarePen size={15} />}
          onClick={newChat}
          disabled={!project}
          data-testid="new-chat"
        >
          {t('sidebar.newChat')}
        </Button>
      </div>

      <div className="sidebar-section">
        <div className="sidebar-label">{t('sidebar.project')}</div>
        <ProjectPicker project={project} recent={settings?.recentProjects ?? []} />
      </div>

      <div className="sidebar-section sidebar-chats">
        <div className="sidebar-label">{t('sidebar.chats')}</div>
        {project && projectSessions.length === 0 && <div className="sidebar-empty">{t('sidebar.noChats')}</div>}
        <ul className="session-list">
          {projectSessions.map((s) => (
            <SessionItem key={s.id} meta={s} active={s.id === activeId} indicator={indicators[s.id] ?? IDLE_INDICATOR} />
          ))}
        </ul>
      </div>

      <div className="sidebar-bottom">
        <Button
          variant="ghost"
          className="sidebar-settings"
          icon={<Settings size={15} />}
          onClick={() => openSettings('general')}
          data-testid="open-settings"
        >
          {t('sidebar.settings')}
        </Button>
      </div>
    </nav>
  );
}

function ProjectPicker({ project, recent }: { project: string | null; recent: string[] }) {
  const { t } = useT();
  return (
    <Menu
      label={t('sidebar.recentProjects')}
      testId="project-menu"
      className="project-picker-wrap"
      trigger={(props, open) => (
        <button
          type="button"
          className={`project-picker${open ? ' is-open' : ''}`}
          data-testid="project-picker"
          title={project ?? t('sidebar.chooseProject')}
          {...props}
        >
          <Folder size={15} aria-hidden="true" />
          <span className="project-name">{project ? basename(project) : t('sidebar.chooseProject')}</span>
          <ChevronsUpDown size={14} aria-hidden="true" className="project-chevron" />
        </button>
      )}
    >
      {(close) => (
        <>
          {recent.length > 0 && <MenuLabel>{t('sidebar.recentProjects')}</MenuLabel>}
          {recent.map((p) => (
            <MenuItem
              key={p}
              checked={samePath(p, project)}
              icon={<Folder size={14} />}
              title={p}
              data-testid="recent-project"
              onClick={() => {
                close();
                void selectProject(p);
              }}
            >
              <span className="menu-path">
                <span>{basename(p)}</span>
                <span className="menu-path-full">{p}</span>
              </span>
            </MenuItem>
          ))}
          {recent.length > 0 && <MenuSeparator />}
          <MenuItem
            icon={<FolderOpen size={14} />}
            data-testid="open-folder"
            onClick={() => {
              close();
              void pickProjectFolder();
            }}
          >
            {t('sidebar.openFolder')}
          </MenuItem>
        </>
      )}
    </Menu>
  );
}

const SessionItem = memo(function SessionItem({
  meta,
  active,
  indicator,
}: {
  meta: SessionMeta;
  active: boolean;
  indicator: SessionIndicator;
}) {
  const { t, lang } = useT();
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(meta.title);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const needsApproval = indicator.pendingApprovalIds.length > 0;
  const title = meta.title || t('sidebar.untitled');

  const commit = () => {
    setRenaming(false);
    if (draft.trim() && draft.trim() !== meta.title) void renameSessionAction(meta.id, draft);
  };

  return (
    <li className={`session-item${active ? ' is-active' : ''}`} data-testid="session-item" data-session-id={meta.id}>
      {renaming ? (
        <input
          className="input session-rename"
          aria-label={t('sidebar.renameLabel')}
          value={draft}
          autoFocus
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit();
            if (e.key === 'Escape') {
              e.stopPropagation();
              setDraft(meta.title);
              setRenaming(false);
            }
          }}
          data-testid="session-rename-input"
        />
      ) : (
        <button
          type="button"
          className="session-btn"
          aria-current={active ? 'page' : undefined}
          onClick={() => void openSession(meta.id)}
          title={title}
        >
          <MessageSquare size={14} className="session-icon" aria-hidden="true" />
          <span className="session-title">{title}</span>
          {needsApproval ? (
            <span className="session-badge is-approval" title={t('sidebar.needsApproval')} data-testid="session-badge-approval">
              <ShieldAlert size={13} aria-label={t('sidebar.needsApproval')} />
            </span>
          ) : indicator.running ? (
            <span className="session-badge is-running" title={t('sidebar.running')} data-testid="session-badge-running">
              <Spinner size={13} label={t('sidebar.running')} />
            </span>
          ) : (
            <span className="session-time">{relativeTime(meta.updatedAt, lang, t)}</span>
          )}
        </button>
      )}
      {!renaming && (
        <Menu
          label={t('common.more')}
          align="end"
          className="session-actions"
          trigger={(props) => (
            <IconButton label={t('common.more')} size="sm" {...props}>
              <Ellipsis size={14} />
            </IconButton>
          )}
        >
          {(close) => (
            <>
              <MenuItem
                icon={<Pencil size={14} />}
                onClick={() => {
                  close();
                  setDraft(meta.title);
                  setRenaming(true);
                }}
                data-testid="session-rename"
              >
                {t('common.rename')}
              </MenuItem>
              <MenuItem
                icon={<Trash2 size={14} />}
                danger
                onClick={() => {
                  close();
                  setConfirmDelete(true);
                }}
                data-testid="session-delete"
              >
                {t('common.delete')}
              </MenuItem>
            </>
          )}
        </Menu>
      )}
      {confirmDelete && (
        <ConfirmDialog
          title={t('sidebar.deleteTitle')}
          body={t('sidebar.deleteBody', { title })}
          confirmLabel={t('common.delete')}
          danger
          onCancel={() => setConfirmDelete(false)}
          onConfirm={async () => {
            setConfirmDelete(false);
            await deleteSessionAction(meta.id);
          }}
        />
      )}
    </li>
  );
});
