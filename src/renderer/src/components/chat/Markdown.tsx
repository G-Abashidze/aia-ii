import { memo, useState, type ComponentProps } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import rehypeHighlight from 'rehype-highlight';
import remarkGfm from 'remark-gfm';
import { Check, Copy } from 'lucide-react';
import { openExternal } from '../../api';
import { useT } from '../../i18n';

interface HastNode {
  type: string;
  value?: string;
  tagName?: string;
  properties?: { className?: unknown };
  children?: HastNode[];
}

function hastText(node: HastNode | undefined): string {
  if (!node) return '';
  if (node.type === 'text') return node.value ?? '';
  return (node.children ?? []).map(hastText).join('');
}

function codeLanguage(node: HastNode | undefined): string | null {
  const code = node?.children?.find((c) => c.type === 'element' && c.tagName === 'code');
  const cls = code?.properties?.className;
  const list = Array.isArray(cls) ? cls.map(String) : typeof cls === 'string' ? cls.split(' ') : [];
  const lang = list.find((c) => c.startsWith('language-'));
  return lang ? lang.slice('language-'.length) : null;
}

export function CopyButton({ text, className }: { text: string; className?: string }) {
  const { t } = useT();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className={`copy-btn${className ? ` ${className}` : ''}`}
      aria-label={copied ? t('common.copied') : t('common.copy')}
      title={copied ? t('common.copied') : t('common.copy')}
      onClick={() => {
        void navigator.clipboard.writeText(text).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? <Check size={14} /> : <Copy size={14} />}
      <span>{copied ? t('common.copied') : t('common.copy')}</span>
    </button>
  );
}

function Pre({ node, children }: ComponentProps<'pre'> & { node?: unknown }) {
  const hast = node as HastNode | undefined;
  const lang = codeLanguage(hast);
  const text = hastText(hast).replace(/\n$/, '');
  return (
    <div className="code-block">
      <div className="code-block-header">
        <span className="code-block-lang">{lang ?? 'text'}</span>
        <CopyButton text={text} />
      </div>
      <pre>{children}</pre>
    </div>
  );
}

function Link({ href, children }: ComponentProps<'a'> & { node?: unknown }) {
  return (
    <a
      href={href}
      title={href}
      onClick={(e) => {
        e.preventDefault();
        if (href) openExternal(href);
      }}
      rel="noreferrer"
    >
      {children}
    </a>
  );
}

function Img({ alt }: ComponentProps<'img'> & { node?: unknown }) {
  // Remote images are blocked by the CSP; show the alt text instead.
  return <span className="md-img-alt">[{alt || 'image'}]</span>;
}

const components: Components = { pre: Pre, a: Link, img: Img };
const remarkPlugins = [remarkGfm];
const rehypePlugins: ComponentProps<typeof ReactMarkdown>['rehypePlugins'] = [[rehypeHighlight, { detect: false }]];

/** Renders assistant markdown. Raw HTML is never rendered. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components} skipHtml>
        {text}
      </ReactMarkdown>
    </div>
  );
});
