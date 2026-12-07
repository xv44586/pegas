import React, { createContext, useContext } from 'react';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { deliveryFileRef, deliveryImagePath } from '@pegas/contracts';

const codeClass = 'rounded px-1.5 py-0.5 bg-[var(--bg-soft)] font-mono text-[0.9em] break-words';
const linkClass = 'text-[var(--brand)] underline underline-offset-2 break-words';

function fileButton(path: string, children: React.ReactNode, openFile: (path: string) => void) {
  return (
    <button
      type="button"
      aria-haspopup="dialog"
      className={linkClass}
      onClick={(e) => {
        e.stopPropagation();
        openFile(path);
      }}
    >
      {children}
    </button>
  );
}

const OpenFileContext = createContext<((path: string) => void) | undefined>(undefined);
const RenderImageContext = createContext<((path: string, alt: string, interactive: boolean) => React.ReactNode) | undefined>(undefined);
const InsideLinkContext = createContext(false);

const components: Components = {
  a: function MarkdownLink({ href, children }) {
    const onOpenFile = useContext(OpenFileContext);
    const label = (
      <OpenFileContext.Provider value={undefined}>
        <InsideLinkContext.Provider value={true}>{children}</InsideLinkContext.Provider>
      </OpenFileContext.Provider>
    );
    const external = href && /^https?:\/\//i.test(href);
    if (external) {
      return (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className={linkClass}
          onClick={(e) => e.stopPropagation()}
        >
          {label}
        </a>
      );
    }
    const ref = href ? deliveryFileRef(href) : null;
    return ref && onOpenFile ? fileButton(ref.path, label, onOpenFile) : label;
  },
  code: function MarkdownCode({ className, children }) {
    const onOpenFile = useContext(OpenFileContext);
    // Fenced blocks include a terminating newline; only inline paths are interactive.
    const inline = typeof children === 'string' && !children.includes('\n');
    const ref = inline ? deliveryFileRef(children, 'literal') : null;
    const code = <code className={className}>{children}</code>;
    const label = inline ? <span className={codeClass}>{code}</span> : code;
    return ref && onOpenFile ? fileButton(ref.path, label, onOpenFile) : label;
  },
  img: function MarkdownImage({ src, alt }) {
    const renderImage = useContext(RenderImageContext);
    const insideLink = useContext(InsideLinkContext);
    const path = src ? deliveryImagePath(src) : null;
    return path && renderImage ? <>{renderImage(path, alt ?? '', !insideLink)}</> : null;
  },
  table({ children }) {
    return (
      <div role="region" aria-label="交付表格" tabIndex={0} className="max-w-full overflow-x-auto rounded-lg border border-[var(--border)]">
        <table className="w-full border-collapse">{children}</table>
      </div>
    );
  },
  th({ children, style }) {
    return <th scope="col" className="min-w-24 bg-[var(--bg-soft)] px-2.5 py-1.5 text-left font-semibold" style={style}>{children}</th>;
  },
  td({ children, style }) {
    return <td className="min-w-24 border-t border-[var(--border)] px-2.5 py-1.5 align-top" style={style}>{children}</td>;
  },
};

export interface MarkdownViewProps {
  text: string;
  onOpenFile?: (path: string) => void;
  renderImage?: (path: string, alt: string, interactive: boolean) => React.ReactNode;
}

export const MarkdownView: React.FC<MarkdownViewProps> = ({ text, onOpenFile, renderImage }) => {
  return (
    <div className="pegas-markdown min-w-0 space-y-2 break-words text-sm leading-relaxed">
      <OpenFileContext.Provider value={onOpenFile}>
        <RenderImageContext.Provider value={renderImage}>
          <Markdown
            remarkPlugins={[remarkGfm]}
            components={components}
            urlTransform={(url, key, node) => {
              if (key === 'href' && node.tagName === 'a') {
                return /^https?:\/\//i.test(url) || (onOpenFile && deliveryFileRef(url)) ? url : '';
              }
              if (key === 'src' && node.tagName === 'img') {
                return renderImage && deliveryImagePath(url) ? url : '';
              }
              return '';
            }}
            skipHtml
          >
            {text}
          </Markdown>
        </RenderImageContext.Provider>
      </OpenFileContext.Provider>
    </div>
  );
};
