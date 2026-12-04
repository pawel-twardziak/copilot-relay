// Tests for renderer/model-html.js: DOMPurify's options of app.js md() for Markdown the app did not write (replies,
// the plan-exit card's plan, a scheduled run's details, the file preview) and the Markdown image placeholder. No DOM
// library is installed, so DOMPurify itself does not run here: the options, DOMPurify's default lists (read from the
// installed copy), marked's output (marked runs without a DOM) and app.js's use of them are checked.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { Marked } from "marked";

const require = createRequire(import.meta.url);
const ModelHtml = require("../renderer/model-html.js");
const renderer = (name) => fs.readFileSync(new URL(`../renderer/${name}`, import.meta.url), "utf8");

/** A list of DOMPurify's defaults (`const <name> = freeze([...])` in the installed purify.cjs.js). */
function purifyList(name) {
  const src = fs.readFileSync(new URL("../node_modules/dompurify/dist/purify.cjs.js", import.meta.url), "utf8"); // the copy index.html loads (purify.min.js) is the same build
  const m = src.match(new RegExp(`const ${name.replace("$", "\\$")} = freeze\\(\\[([^\\]]*)\\]\\)`));
  assert.ok(m, `DOMPurify's list ${name} was not found: read the installed copy again`);
  return [...m[1].matchAll(/["']([^"']+)["']/g)].map((x) => x[1]);
}

test("md()'s options forbid what restyles the window, poses as its controls, acts on them by id or fetches on render", () => {
  const o = ModelHtml.purifyOptions();
  for (const tag of ["style", "link", "button", "input", "select", "textarea", "form", "label", "dialog", "img", "picture", "video", "audio", "svg", "math", "iframe", "object", "embed"]) {
    assert.ok(o.FORBID_TAGS.includes(tag), tag);
  }
  for (const a of ["style", "id", "for", "src", "srcset", "background", "poster"]) assert.ok(o.FORBID_ATTR.includes(a), a);
  assert.deepEqual(o.ADD_ATTR, ["target"], "links may still name a target");
  // what the Markdown image placeholder and code blocks need stays
  for (const tag of ["span", "a", "pre", "code", "table", "details", "summary"]) assert.ok(!o.FORBID_TAGS.includes(tag), tag);
  for (const a of ["class", "href", "target", "data-src", "data-alt", "alt", "title"]) assert.ok(!o.FORBID_ATTR.includes(a), a);
  assert.equal(Object.isFrozen(ModelHtml.FORBID_TAGS), true);
  assert.equal(Object.isFrozen(ModelHtml.FORBID_ATTR), true);
});

test("a caller's options add to md()'s lists, never replace them (the file preview's stricter lists)", () => {
  const o = ModelHtml.purifyOptions({ FORBID_TAGS: ["img", "audio", "marquee"], FORBID_ATTR: ["style", "poster", "srcset"], ADD_ATTR: ["download"], RETURN_DOM: false });
  assert.ok(o.FORBID_TAGS.includes("marquee") && o.FORBID_TAGS.includes("button") && o.FORBID_TAGS.includes("style"));
  assert.equal(o.FORBID_TAGS.filter((t) => t === "img").length, 1, "once");
  assert.ok(o.FORBID_ATTR.includes("id") && o.FORBID_ATTR.includes("srcset"));
  assert.deepEqual(o.ADD_ATTR, ["target", "download"]);
  assert.equal(o.RETURN_DOM, false, "other options are kept");
  assert.deepEqual(ModelHtml.purifyOptions(null), ModelHtml.purifyOptions({}));
  // the caller's lists cannot take one away: there is no ALLOWED_TAGS override in md()
  assert.equal(ModelHtml.purifyOptions({ FORBID_TAGS: [] }).FORBID_TAGS.length, ModelHtml.FORBID_TAGS.length);
});

test("DOMPurify's default HTML tags, read from the installed copy: what md() keeps of them is the reviewed list", () => {
  const defaults = purifyList("html$1");
  // a tag that is no longer a default is no reason to fail; a new default must be reviewed for model output
  const kept = defaults.filter((t) => !ModelHtml.FORBID_TAGS.includes(t));
  const REVIEWED = [
    "a", "abbr", "acronym", "address", "area", "article", "aside", "b", "bdi", "bdo", "big", "blink", "blockquote", "body", "br", "canvas", "caption",
    "center", "cite", "code", "col", "colgroup", "content", "data", "dd", "decorator", "del", "details", "dfn", "dir", "div", "dl", "dt", "element", "em",
    "figcaption", "figure", "font", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "head", "header", "hgroup", "hr", "html", "i", "ins", "kbd", "legend",
    "li", "main", "map", "mark", "marquee", "menu", "menuitem", "meter", "nav", "nobr", "ol", "p", "pre", "progress", "q", "rp", "rt", "ruby", "s",
    "samp", "search", "section", "shadow", "slot", "small", "spacer", "span", "strike", "strong", "sub", "summary", "sup", "table", "tbody", "td",
    "template", "tfoot", "th", "thead", "time", "tr", "tt", "u", "ul", "var", "wbr",
  ];
  assert.deepEqual(kept.filter((t) => !REVIEWED.includes(t)), [], "a default tag nobody reviewed for model output");
  // the ones the review found are DOMPurify defaults indeed (forbidding them is not a no-op)
  for (const tag of ["style", "button", "input", "form", "label", "dialog", "img", "textarea", "select"]) assert.ok(defaults.includes(tag), tag);
  for (const tag of ["iframe", "object", "embed"]) assert.ok(!defaults.includes(tag), `${tag} is not a default`);
  for (const a of ["style", "id", "for", "src", "srcset", "background", "poster"]) assert.ok(purifyList("html").includes(a), a);
  assert.ok(purifyList("svg$1").includes("svg") && purifyList("mathMl$1").includes("math"), "svg and math are defaults: forbidden whole");
});

test("a Markdown image is a placeholder md() keeps, never an <img>; its words are escaped", () => {
  const m = new Marked({ gfm: true, breaks: false }).use({ renderer: { image: ModelHtml.imageRef } });
  const out = m.parse('See ![a "big" <one>](https://example.com/i.png?x=1&y=2) and ![](C:\\pics\\b.png)');
  assert.ok(!/<img/i.test(out), out);
  assert.match(out, /<span class="img-ref" data-src="https:\/\/example\.com\/i\.png\?x=1&amp;y=2" data-alt="a &quot;big&quot; &lt;one>"><\/span>/);
  assert.match(out, /<span class="img-ref" data-src="C:\\pics\\b\.png" data-alt=""><\/span>/);
  assert.equal(ModelHtml.imageRef({ href: undefined, text: null }), '<span class="img-ref" data-src="" data-alt=""></span>');
});

test("app.js renders every Markdown through these options; the module loads before app.js; nothing else sets HTML", () => {
  const app = renderer("app.js");
  assert.match(app, /const md = \(text, options\) => DOMPurify\.sanitize\(marked\.parse\(text \?\? ""\), ModelHtml\.purifyOptions\(options\)\);/);
  assert.match(app, /marked\.use\(\{ renderer: \{ image: ModelHtml\.imageRef \} \}\);/);
  assert.ok(!/DOMPurify\.sanitize\(/.test(app.replace(/const md = [^\n]*/, "")), "a second sanitize with other options");
  const html = renderer("index.html");
  const at = (name) => html.indexOf(`<script src="${name}"></script>`);
  assert.ok(at("model-html.js") > at("../node_modules/dompurify/dist/purify.min.js") && at("model-html.js") < at("app.js"), "script order");
  // every innerHTML in the window's scripts is md() output, or highlight.js's escaped output in the file preview
  for (const name of fs.readdirSync(new URL("../renderer/", import.meta.url)).filter((f) => f.endsWith(".js"))) {
    for (const line of renderer(name).split(/\r?\n/).filter((l) => /\.innerHTML\s*=/.test(l) && !l.trim().startsWith("//"))) {
      assert.match(line, /\.innerHTML = (md\(|hljs\.highlight\()/, `${name}: ${line.trim()}`);
    }
  }
});
