import type { Link, Nodes, PhrasingContent, Root } from "mdast";

const siteNames = new Map([
  ["sports.yahoo.com", "Yahoo Sports"],
  ["apnews.com", "AP"],
  ["reuters.com", "Reuters"],
  ["nba.com", "NBA"],
  ["espn.com", "ESPN"],
]);
const sourcePrefix = /(?:来源|出处|参考资料|\bsources?)\s*[:：]\s*$/i;
const separator = /^[\s,;，、；·|]+$/;
const nameBeforeUrl = /([\p{L}\p{N}][\p{L}\p{N} .&'’_-]{0,47})[ \t]+$/u;

function isBare(link: Link) {
  const [label] = link.children;
  return link.children.length === 1 && label.type === "text" && label.value === link.url;
}

function sourceLink(link: Link, name?: string): PhrasingContent[] {
  const bare = isBare(link);
  // GFM may include Chinese punctuation and the next URL in one autolink.
  const parts = bare ? link.url.split(/([，、；。！？）]+)(?=https?:\/\/|$)/i) : [link.url];
  return parts.filter(Boolean).map((url, index) => {
    if (!URL.canParse(url)) return { type: "text", value: url };
    const host = new URL(url).host.replace(/^www\./, "");
    return {
      ...link, url, title: link.title || url,
      children: bare ? [{ type: "text", value: (index === 0 && name) || siteNames.get(host) || host }] : link.children,
      data: { hProperties: { className: ["source-link"] } },
    };
  });
}

function formatSources(node: Nodes) {
  if (node.type === "paragraph") {
    let prefix = "";
    let citing = false;
    let name: string | undefined;
    node.children = node.children.flatMap((child, index): PhrasingContent[] => {
      if (child.type === "text" || child.type === "strong" || child.type === "emphasis") {
        let text = child.type === "text" ? child.value
          : child.children.map(c => c.type === "text" ? c.value : "").join("");
        const next = node.children[index + 1];
        const beforeLink = next?.type === "link" && /^https?:\/\//i.test(next.url);
        // Older reports used "Sources: Site URL, Site URL" instead of Markdown links.
        if (child.type === "text" && beforeLink && isBare(next)) {
          const match = text.match(nameBeforeUrl);
          if (match) {
            const lead = text.slice(0, match.index);
            if (sourcePrefix.test(prefix + lead) || (citing && separator.test(lead))) {
              name = match[1].trim();
              text = lead.replace(/[ \t]+([，、；])/g, "$1");
              child = { ...child, value: text };
            }
          }
        }
        prefix = (prefix + text).slice(-40);
        citing = sourcePrefix.test(prefix) || (citing && separator.test(text));
        if (citing && child.type === "text" && beforeLink) {
          const start = text.search(sourcePrefix);
          const before = text.slice(0, start).trimEnd();
          if (start > 0 && /[。！？.!?]$/.test(before)) {
            return [{ type: "text", value: before }, { type: "break" }, { type: "text", value: text.slice(start) }];
          }
        }
      } else if (citing && child.type === "link" && /^https?:\/\//i.test(child.url)) {
        prefix = "";
        const links = sourceLink(child, name);
        name = undefined;
        return links;
      } else {
        prefix = "";
        citing = false;
      }
      return [child];
    });
  } else if ("children" in node) node.children.forEach(formatSources);
}

export function remarkSourceLinks() {
  return (tree: Root) => formatSources(tree);
}
