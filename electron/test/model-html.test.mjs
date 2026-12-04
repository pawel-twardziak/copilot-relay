// Tests for renderer/model-html.js: DOMPurify's options and attribute hook of app.js md() for Markdown the app did not
// write (replies, the plan-exit card's plan, a scheduled run's details, the file preview), and marked's renderers of an
// image and a task list's checkbox; and the window's image rule (no web image is loaded, the CSP allows data: images
// only). No DOM library is installed, so DOMPurify itself does not run here: the options, the hook on DOMPurify's hook
// events, DOMPurify's default lists (read from the installed copy), marked's output (marked runs without a DOM) and
// app.js's use of them are checked.
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { Marked } from "marked";

const require = createRequire(import.meta.url);
const ModelHtml = require("../renderer/model-html.js");
const renderer = (name) => fs.readFileSync(new URL(`../renderer/${name}`, import.meta.url), "utf8");
const markdown = () => new Marked({ gfm: true, breaks: false }).use({ renderer: { image: ModelHtml.imageRef, checkbox: ModelHtml.checkbox } });

/** A list of DOMPurify's defaults (`const <name> = freeze([...])` in the installed purify.cjs.js). */
function purifyList(name) {
  const src = fs.readFileSync(new URL("../node_modules/dompurify/dist/purify.cjs.js", import.meta.url), "utf8"); // the copy index.html loads (purify.min.js) is the same build
  const m = src.match(new RegExp(`const ${name.replace("$", "\\$")} = freeze\\(\\[([^\\]]*)\\]\\)`));
  assert.ok(m, `DOMPurify's list ${name} was not found: read the installed copy again`);
  return [...m[1].matchAll(/["']([^"']+)["']/g)].map((x) => x[1]);
}

/** What attributeHook does to one attribute: DOMPurify's hook event after the hook ran. */
function hooked(nodeName, attrName, attrValue) {
  const data = { attrName, attrValue, keepAttr: true, forceKeepAttr: undefined };
  ModelHtml.attributeHook({ nodeName }, data);
  return data;
}

test("md()'s options forbid what restyles the window, poses as its controls, acts on them by id, takes the keyboard or fetches on render", () => {
  const o = ModelHtml.purifyOptions();
  for (const tag of ["style", "link", "button", "input", "select", "textarea", "form", "label", "dialog", "font", "marquee", "blink", "meter", "progress", "img", "picture", "video", "audio", "svg", "math", "iframe", "object", "embed"]) {
    assert.ok(o.FORBID_TAGS.includes(tag), tag);
  }
  for (const a of ["style", "id", "for", "tabindex", "role", "bgcolor", "src", "srcset", "background", "poster"]) assert.ok(o.FORBID_ATTR.includes(a), a);
  assert.equal(o.ALLOW_ARIA_ATTR, false, "no aria-* (a screen reader's words)");
  assert.deepEqual(o.ADD_ATTR, ["target"], "links may still name a target");
  // what the Markdown image placeholder, code blocks and tables need stays
  for (const tag of ["span", "a", "pre", "code", "table", "th", "td", "details", "summary", "ul", "ol", "li"]) assert.ok(!o.FORBID_TAGS.includes(tag), tag);
  for (const a of ["class", "href", "target", "data-src", "data-alt", "alt", "title", "align"]) assert.ok(!o.FORBID_ATTR.includes(a), a);
  assert.equal(Object.isFrozen(ModelHtml.FORBID_TAGS), true);
  assert.equal(Object.isFrozen(ModelHtml.FORBID_ATTR), true);
});

test("a caller's options add to md()'s lists, never replace them (the file preview's stricter lists)", () => {
  const o = ModelHtml.purifyOptions({ FORBID_TAGS: ["img", "audio", "kbd"], FORBID_ATTR: ["style", "poster", "srcset"], ADD_ATTR: ["download"], RETURN_DOM: false });
  assert.ok(o.FORBID_TAGS.includes("kbd") && o.FORBID_TAGS.includes("button") && o.FORBID_TAGS.includes("style"));
  assert.equal(o.FORBID_TAGS.filter((t) => t === "img").length, 1, "once");
  assert.ok(o.FORBID_ATTR.includes("id") && o.FORBID_ATTR.includes("srcset"));
  assert.deepEqual(o.ADD_ATTR, ["target", "download"]);
  assert.equal(o.RETURN_DOM, false, "other options are kept");
  assert.equal(ModelHtml.purifyOptions({ ALLOW_ARIA_ATTR: true }).ALLOW_ARIA_ATTR, false, "not even a caller turns ARIA on");
  assert.deepEqual(ModelHtml.purifyOptions(null), ModelHtml.purifyOptions({}));
  // the caller's lists cannot take one away: there is no ALLOWED_TAGS override in md()
  assert.equal(ModelHtml.purifyOptions({ FORBID_TAGS: [] }).FORBID_TAGS.length, ModelHtml.FORBID_TAGS.length);
});

test("classFilter: a code block's language-… and the image placeholder's img-ref, nothing the app's style sheet could lend", () => {
  const { classFilter } = ModelHtml;
  assert.equal(classFilter("CODE", "language-js"), "language-js");
  assert.equal(classFilter("CODE", "language-c++ language-c# language-objective-c language-x.y"), "language-c++ language-c# language-objective-c language-x.y");
  assert.equal(classFilter("CODE", "hljs language-js toast language-js"), "language-js", "the rest goes, once each");
  assert.equal(classFilter("SPAN", "img-ref"), "img-ref");
  assert.equal(classFilter("SPAN", "img-ref toast toast-bottom"), "img-ref");
  assert.equal(classFilter("code", "language-py"), "language-py", "any case");
  // the overlays the re-review measured, and every other element
  for (const [tag, cls] of [["DIV", "fp-confirm"], ["DIV", "fp-confirm-box"], ["DIV", "toast"], ["SPAN", "toast toast-bottom"], ["SPAN", "language-js"], ["CODE", "img-ref"], ["PRE", "language-js"], ["A", "primary"], ["P", "perm"], ["TABLE", "plan-md"]]) {
    assert.equal(classFilter(tag, cls), "", `${tag}.${cls}`);
  }
  assert.equal(classFilter("CODE", "language-"), "", "no name");
  assert.equal(classFilter("CODE", 'language-js"x'), "");
  assert.equal(classFilter(undefined, "img-ref"), "");
  assert.equal(classFilter("SPAN", null), "");
});

test("attributeHook: class through classFilter, data-* only the placeholder's, a link's file: href kept, other attributes left to DOMPurify", () => {
  assert.deepEqual(hooked("CODE", "class", "language-js hljs"), { attrName: "class", attrValue: "language-js", keepAttr: true, forceKeepAttr: undefined });
  assert.equal(hooked("DIV", "class", "fp-confirm").keepAttr, false);
  assert.equal(hooked("SPAN", "class", "toast toast-bottom").keepAttr, false);
  assert.equal(hooked("SPAN", "class", "img-ref").keepAttr, true);
  assert.equal(hooked("SPAN", "data-src", "a.png").keepAttr, true);
  assert.equal(hooked("SPAN", "data-alt", "A").keepAttr, true);
  for (const [tag, name] of [["SPAN", "data-path"], ["A", "data-path"], ["DIV", "data-src"], ["SPAN", "data-x"]]) assert.equal(hooked(tag, name, "C:\\x").keepAttr, false, `${tag} ${name}`);
  assert.equal(hooked("A", "href", "file:///C:/x.md").forceKeepAttr, true, "a local link opens through main");
  assert.equal(hooked("A", "href", "FILE://host/share").forceKeepAttr, true, "main refuses network paths on the click");
  for (const [tag, name, value] of [["A", "href", "https://example.com"], ["IMG", "src", "file:///C:/x.png"], ["A", "title", "t"], ["TD", "align", "center"]]) {
    const d = hooked(tag, name, value);
    assert.equal(d.keepAttr, true, `${tag} ${name}`);
    assert.equal(d.forceKeepAttr, undefined, `${tag} ${name}: DOMPurify decides`);
    assert.equal(d.attrValue, value);
  }
});

test("DOMPurify's default HTML tags, read from the installed copy: what md() keeps of them is the reviewed list", () => {
  const defaults = purifyList("html$1");
  // a tag that is no longer a default is no reason to fail; a new default must be reviewed for model output
  const kept = defaults.filter((t) => !ModelHtml.FORBID_TAGS.includes(t));
  const REVIEWED = [
    "a", "abbr", "acronym", "address", "area", "article", "aside", "b", "bdi", "bdo", "big", "blockquote", "body", "br", "canvas", "caption",
    "center", "cite", "code", "col", "colgroup", "content", "data", "dd", "decorator", "del", "details", "dfn", "dir", "div", "dl", "dt", "element", "em",
    "figcaption", "figure", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "head", "header", "hgroup", "hr", "html", "i", "ins", "kbd", "legend",
    "li", "main", "map", "mark", "menu", "menuitem", "nav", "nobr", "ol", "p", "pre", "q", "rp", "rt", "ruby", "s",
    "samp", "search", "section", "shadow", "slot", "small", "spacer", "span", "strike", "strong", "sub", "summary", "sup", "table", "tbody", "td",
    "template", "tfoot", "th", "thead", "time", "tr", "tt", "u", "ul", "var", "wbr",
  ];
  assert.deepEqual(kept.filter((t) => !REVIEWED.includes(t)), [], "a default tag nobody reviewed for model output");
  // the ones the reviews found are DOMPurify defaults indeed (forbidding them is not a no-op)
  for (const tag of ["style", "button", "input", "form", "label", "dialog", "img", "textarea", "select", "font", "marquee", "meter", "progress"]) assert.ok(defaults.includes(tag), tag);
  for (const tag of ["iframe", "object", "embed"]) assert.ok(!defaults.includes(tag), `${tag} is not a default`);
  for (const a of ["style", "id", "for", "tabindex", "role", "bgcolor", "src", "srcset", "background", "poster", "class"]) assert.ok(purifyList("html").includes(a), a);
  assert.ok(purifyList("svg$1").includes("svg") && purifyList("mathMl$1").includes("math"), "svg and math are defaults: forbidden whole");
});

test("a Markdown image is a placeholder md() keeps, never an <img>; its words are escaped", () => {
  const out = markdown().parse('See ![a "big" <one>](https://example.com/i.png?x=1&y=2) and ![](C:\\pics\\b.png)');
  assert.ok(!/<img/i.test(out), out);
  assert.match(out, /<span class="img-ref" data-src="https:\/\/example\.com\/i\.png\?x=1&amp;y=2" data-alt="a &quot;big&quot; &lt;one>"><\/span>/);
  assert.match(out, /<span class="img-ref" data-src="C:\\pics\\b\.png" data-alt=""><\/span>/);
  assert.equal(ModelHtml.imageRef({ href: undefined, text: null }), '<span class="img-ref" data-src="" data-alt=""></span>');
  // what the placeholder carries passes the hook
  assert.equal(hooked("SPAN", "class", "img-ref").attrValue, "img-ref");
});

test("a task list's checkboxes are ☐ and ☑, not form controls md() would drop; a code block keeps its language class", () => {
  const out = markdown().parse("- [ ] todo\n- [x] done\n- plain\n\n1. [X] numbered\n\n```c++\nint x;\n```\n");
  assert.ok(!/<input/i.test(out), out);
  assert.match(out, /<li>☐ todo<\/li>/);
  assert.match(out, /<li>☑ done<\/li>/);
  assert.match(out, /<li>plain<\/li>/);
  assert.match(out, /<li>☑ numbered<\/li>/);
  assert.match(out, /<code class="language-c\+\+">/);
  assert.equal(ModelHtml.classFilter("CODE", "language-c++"), "language-c++");
  // a loose list puts the box in the item's paragraph
  assert.match(markdown().parse("- [ ] a\n\n- [x] b\n"), /<li><p>☐ a<\/p>\s*<\/li>[\s\S]*<li><p>☑ b<\/p>/);
});

test("app.js renders every Markdown through these options, renderers and hook; the module loads before app.js; nothing else sets HTML", () => {
  const app = renderer("app.js");
  assert.match(app, /const md = \(text, options\) => DOMPurify\.sanitize\(marked\.parse\(text \?\? ""\), ModelHtml\.purifyOptions\(options\)\);/);
  assert.match(app, /marked\.use\(\{ renderer: \{ image: ModelHtml\.imageRef, checkbox: ModelHtml\.checkbox \} \}\);/);
  assert.match(app, /DOMPurify\.addHook\("uponSanitizeAttribute", ModelHtml\.attributeHook\);/);
  assert.equal(app.match(/DOMPurify\.addHook\(/g).length, 1, "one hook: the window's only sanitize call is md()'s");
  assert.ok(!/DOMPurify\.sanitize\(/.test(app.replace(/const md = [^\n]*/, "")), "a second sanitize with other options");
  for (const name of fs.readdirSync(new URL("../renderer/", import.meta.url)).filter((f) => f.endsWith(".js") && f !== "app.js")) {
    assert.ok(!/DOMPurify\.(sanitize|addHook)\(/.test(renderer(name)), `${name} sanitizes on its own`);
  }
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

test("the window loads no web image: the CSP allows data: images only, and a web image's thumbnail is a chip that opens the browser", () => {
  const html = renderer("index.html");
  const csp = html.match(/http-equiv="Content-Security-Policy"\s*content="([^"]+)"/)?.[1];
  assert.ok(csp, "the CSP meta tag");
  const imgSrc = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("img-src"));
  assert.equal(imgSrc, "img-src data:");
  assert.match(csp, /default-src 'none'/);
  const app = renderer("app.js");
  const load = app.slice(app.indexOf("  loadImage(src) {"), app.indexOf("  /** Thumbnails for the images a prompt mentions"));
  assert.match(load, /const kind = UiState\.imageSource\(src\);/);
  assert.match(load, /kind === "inline" \? Promise\.resolve\(\{ dataUrl: src, name \}\) : kind === "web" \? Promise\.resolve\(\{ web: true, name \}\)/);
  assert.match(load, /\} else if \(r\.web\) \{[\s\S]*?chip\.onclick = \(\) => this\.openLink\(src\.trim\(\)\);/);
  assert.ok(!/https/.test(load.replace(/\/\/[^\n]*|\/\*\*[\s\S]*?\*\//g, "")), "no https rule of its own");
});
