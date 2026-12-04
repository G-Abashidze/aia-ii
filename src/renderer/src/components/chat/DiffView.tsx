import { memo } from 'react';
import type { FileDiff } from '@shared/types';
import { useT } from '../../i18n';

/** Unified diff with old/new line numbers and add/del colouring. */
export const DiffView = memo(function DiffView({ diff, maxHeight }: { diff: FileDiff; maxHeight?: number }) {
  const { t } = useT();
  return (
    <div className="diff" style={maxHeight ? { maxHeight } : undefined}>
      <table className="diff-table">
        <tbody>
          {diff.hunks.map((hunk, hi) => (
            <HunkRows key={hi} hunk={hunk} first={hi === 0} />
          ))}
        </tbody>
      </table>
      {diff.truncated && <div className="diff-truncated">{t('tool.diffTruncated')}</div>}
    </div>
  );
});

function HunkRows({ hunk, first }: { hunk: FileDiff['hunks'][number]; first: boolean }) {
  return (
    <>
      {!first && (
        <tr className="diff-hunk-sep">
          <td colSpan={4}>
            @@ −{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
          </td>
        </tr>
      )}
      {hunk.lines.map((line, li) => (
        <tr key={li} className={`diff-line diff-${line.type}`}>
          <td className="diff-ln" aria-hidden="true">
            {line.oldLine ?? ''}
          </td>
          <td className="diff-ln" aria-hidden="true">
            {line.newLine ?? ''}
          </td>
          <td className="diff-sign" aria-hidden="true">
            {line.type === 'add' ? '+' : line.type === 'del' ? '−' : ' '}
          </td>
          <td className="diff-text">
            <span className="visually-hidden">{line.type === 'add' ? '+' : line.type === 'del' ? '-' : ''}</span>
            {line.text || ' '}
          </td>
        </tr>
      ))}
    </>
  );
}

export function DiffStats({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span className="diff-stats">
      <span className="diff-stat-add">+{additions}</span>
      <span className="diff-stat-del">−{deletions}</span>
    </span>
  );
}
