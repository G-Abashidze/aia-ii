import { useState } from 'react';
import { FilePen, ShieldAlert, SquareTerminal } from 'lucide-react';
import type { ApprovalDecision, ApprovalRequest, CommandRule } from '@shared/types';
import { useT } from '../../i18n';
import { resolveApproval } from '../../store/app';
import { Button } from '../ui/Button';
import { DiffStats, DiffView } from './DiffView';

export function ruleLabel(rule: CommandRule): string {
  return rule.type === 'exact' ? rule.command : `${rule.prefix} …`;
}

export function ApprovalCard({ approval }: { approval: ApprovalRequest }) {
  const { t, num } = useT();
  const [busy, setBusy] = useState<ApprovalDecision['type'] | null>(null);
  const [showReason, setShowReason] = useState(false);
  const [reason, setReason] = useState('');

  const decide = async (decision: ApprovalDecision) => {
    setBusy(decision.type);
    const ok = await resolveApproval(approval.sessionId, approval.id, decision);
    if (!ok) setBusy(null);
  };

  const deny = () => {
    const r = reason.trim();
    void decide(r ? { type: 'deny', reason: r } : { type: 'deny' });
  };

  const isCommand = approval.kind === 'command';
  const question = isCommand
    ? t('approval.commandQuestion')
    : approval.diff.isNew
      ? t('approval.newFileQuestion')
      : t('approval.fileQuestion');

  return (
    <section
      className="approval-card"
      data-testid="approval-card"
      data-kind={approval.kind}
      aria-label={t('approval.title')}
    >
      <header className="approval-header">
        <ShieldAlert size={16} aria-hidden="true" />
        <span className="approval-title">{t('approval.title')}</span>
        <span className="approval-question">{question}</span>
      </header>

      {approval.kind === 'command' ? (
        <div className="approval-body">
          <pre className="approval-command" data-testid="approval-command">
            <SquareTerminal size={14} aria-hidden="true" className="approval-command-icon" />
            {approval.command}
          </pre>
          <dl className="approval-meta">
            <div>
              <dt>{t('approval.cwd')}</dt>
              <dd className="mono">{approval.cwd}</dd>
            </div>
            <div>
              <dt>{t('approval.shell')}</dt>
              <dd>{t(`settings.shell.${approval.shell}`)}</dd>
            </div>
            <div>
              <dt>{t('approval.timeout')}</dt>
              <dd>{t('tool.duration', { seconds: num(Math.round(approval.timeoutMs / 1000)) })}</dd>
            </div>
          </dl>
        </div>
      ) : (
        <div className="approval-body">
          <div className="approval-file">
            <FilePen size={14} aria-hidden="true" />
            <span className="mono">{approval.diff.path}</span>
            {approval.diff.isNew && <span className="badge">{t('tool.newFile')}</span>}
            <DiffStats additions={approval.diff.additions} deletions={approval.diff.deletions} />
          </div>
          <DiffView diff={approval.diff} maxHeight={360} />
        </div>
      )}

      {showReason && (
        <div className="approval-reason">
          <label className="field-label" htmlFor={`reason-${approval.id}`}>
            {t('approval.reason')}
          </label>
          <input
            id={`reason-${approval.id}`}
            className="input"
            value={reason}
            placeholder={t('approval.reasonPlaceholder')}
            onChange={(e) => setReason(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                deny();
              }
            }}
            data-testid="approval-reason"
            autoFocus
          />
        </div>
      )}

      <footer className="approval-actions">
        <Button
          variant="primary"
          size="sm"
          loading={busy === 'allow'}
          disabled={busy !== null}
          onClick={() => void decide({ type: 'allow' })}
          data-testid="approval-allow"
        >
          {t('approval.allow')}
        </Button>
        {approval.kind === 'command' ? (
          approval.suggestedRule && (
            <Button
              size="sm"
              loading={busy === 'allow_always'}
              disabled={busy !== null}
              onClick={() => approval.suggestedRule && void decide({ type: 'allow_always', rule: approval.suggestedRule })}
              data-testid="approval-always"
            >
              {t('approval.alwaysAllow')} <code className="approval-rule">{ruleLabel(approval.suggestedRule)}</code>
            </Button>
          )
        ) : (
          <Button
            size="sm"
            loading={busy === 'allow_always'}
            disabled={busy !== null}
            onClick={() => void decide({ type: 'allow_always' })}
            data-testid="approval-always"
          >
            {t('approval.allowAllEdits')}
          </Button>
        )}
        <span className="approval-spacer" />
        {!showReason && (
          <button type="button" className="link-btn" onClick={() => setShowReason(true)} disabled={busy !== null}>
            {t('approval.addReason')}
          </button>
        )}
        <Button
          variant="danger"
          size="sm"
          loading={busy === 'deny'}
          disabled={busy !== null}
          onClick={deny}
          data-testid="approval-deny"
        >
          {t('approval.deny')}
        </Button>
      </footer>
    </section>
  );
}
