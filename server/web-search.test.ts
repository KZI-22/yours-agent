import assert from "node:assert/strict";
import { test } from "node:test";

import { decodeEntities, parseBingResults, resolveBingUrl } from "./web-search.js";

test("decodeEntities handles named and numeric entities", () => {
  assert.equal(decodeEntities("A &amp; B &lt;C&gt; &#39;d&#x27;"), "A & B <C> 'd'");
  assert.equal(decodeEntities("中文 &nbsp; 空格"), "中文   空格");
});

test("resolveBingUrl unwraps base64url redirect links", () => {
  const target = "https://example.com/path?q=1";
  const encoded = `a1${Buffer.from(target).toString("base64url")}`;
  const href = `https://www.bing.com/ck/a?!&&p=abc&u=${encoded}&ntb=1`;
  assert.equal(resolveBingUrl(href), target);
});

test("resolveBingUrl keeps direct and non-Bing links", () => {
  assert.equal(resolveBingUrl("https://example.org/x"), "https://example.org/x");
  assert.equal(resolveBingUrl("http://127.0.0.1:8787/"), "http://127.0.0.1:8787/");
});

const BING_FIXTURE = `
<ol id="b_results">
  <li class="b_algo"><h2><a href="https://example.com/one">Example &amp; One</a></h2>
    <div class="b_caption"><p>First <strong>snippet</strong>.</p></div></li>
  <li class="b_algo b_algoBorder"><h2><a href="https://www.bing.com/ck/a?!&&u=a1${Buffer.from(
    "https://example.org/two",
  ).toString("base64url")}&amp;ntb=1">Second Result</a></h2>
    <p>Second snippet &quot;quoted&quot;.</p></li>
  <li class="b_algo"><h2><a href="https://example.com/one">Duplicate</a></h2><p>dup</p></li>
</ol>`;

test("parseBingResults extracts titles, urls and snippets", () => {
  const results = parseBingResults(BING_FIXTURE, 5);
  assert.equal(results.length, 2);
  assert.deepEqual(results[0], {
    title: "Example & One",
    url: "https://example.com/one",
    snippet: "First snippet .",
  });
  assert.equal(results[1].title, "Second Result");
  assert.equal(results[1].url, "https://example.org/two");
  assert.equal(results[1].snippet, 'Second snippet "quoted".');
});

test("parseBingResults applies the limit", () => {
  assert.equal(parseBingResults(BING_FIXTURE, 1).length, 1);
});
