import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { remarkSourceLinks } from "../src/source-links.js";

function render(text: string) {
  return renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [remarkGfm, remarkSourceLinks] }, text));
}

test("source links show names and preserve the original destinations", () => {
  const url = "https://sports.yahoo.com/nba/story.html?item=1";
  const html = render(`尚未官宣。来源：${url}，https://www.example.org/post。`);
  assert.ok(html.includes(`尚未官宣。<br/>\n来源：`));
  assert.ok(html.includes(`href="${url}"`));
  assert.ok(html.includes(`title="${url}"`));
  assert.match(html, />Yahoo Sports<\/a>，<a [^>]*>example\.org<\/a>。/);
  assert.match(render("**Sources**: [Article](https://example.org)"), /class="source-link">Article<\/a>/);
  assert.match(render("来源：https\\://sports.yahoo.com/nba"), />Yahoo Sports<\/a>/);
});

test("legacy scheduled reports use each supplied name as the link, not a duplicate host", () => {
  const html = render("来源：谷歌安全博客 https://blog.google/path/ 、BBC https://www.bbc.com/news/a 、IT之家 https://www.ithome.com/1/049/424.htm");
  assert.equal(html.replace(/<[^>]+>/g, ""), "来源：谷歌安全博客、BBC、IT之家");
  assert.match(html, /href="https:\/\/blog\.google\/path\/"[^>]*>谷歌安全博客<\/a>/);
  assert.match(html, /href="https:\/\/www\.bbc\.com\/news\/a"[^>]*>BBC<\/a>/);
  assert.match(html, /href="https:\/\/www\.ithome\.com\/1\/049\/424\.htm"[^>]*>IT之家<\/a>/);
  assert.match(render("**Sources**: Yahoo Sports https://sports.yahoo.com/nba"), />Yahoo Sports<\/a>/);
});

test("source formatting leaves other links, code and non-web destinations alone", () => {
  const url = "https://example.org/path";
  assert.ok(render(`Open ${url}`).includes(`>${url}</a>`));
  assert.ok(render(`\`来源：${url}\``).includes(`<code>来源：${url}</code>`));
  assert.match(render("来源：[note](#note)"), /<a href="#note">note<\/a>/);
  assert.doesNotMatch(render("来源：[link](javascript:alert)"), /javascript:/);
});
