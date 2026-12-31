import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { remarkSourceLinks } from "../source-links";

const components: Components = {
  a({ node: _node, href, ...props }) {
    if (href && /^(?:https?:)?\/\//i.test(href)) {
      return <a {...props} href={href} target="_blank" rel="noopener noreferrer" />;
    }
    return <a {...props} href={href || undefined} />;
  },
};

// Memoized by content: a completed message never re-parses its Markdown when
// the draft changes (every keystroke) or another message streams.
export const Markdown = memo(function Markdown({ children, hideImages, sourceLinks }: { children: string; hideImages?: boolean; sourceLinks?: boolean }) {
  return (
    <ReactMarkdown remarkPlugins={sourceLinks ? [remarkGfm, remarkSourceLinks] : [remarkGfm]} components={components} disallowedElements={hideImages ? ["img"] : undefined}>
      {children}
    </ReactMarkdown>
  );
});
