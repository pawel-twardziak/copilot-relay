// What the window lets through of Markdown it did not write (an agent's reply, the plan of a plan-exit card, a
// scheduled run's details, a file in the preview): DOMPurify's options and attribute hook of app.js md(), and the
// marked renderers of a Markdown image and a task list's checkbox. Pure: no DOM. Loaded as a classic <script> before
// app.js (sets globalThis.ModelHtml) and via require() in tests.
//
// DOMPurify (3.4.17) with its defaults removes scripts, event handlers and javascript: URLs, but keeps what lets
// model-written HTML (a reply or a plan written under a prompt injection) pose as the app or reach out of the window:
// a <style> element and the style attribute restyle every card (a button's words, an overlay with
// pointer-events: none), a class borrowed from the app's style sheet does the same (`fp-confirm` covers the window,
// `toast` floats over the buttons and lets the clicks through), form controls look like the app's own, a <label for>
// clicks one of the app's controls by its id (the settings' checkboxes), an id shadows one the app looks up
// (`$("#prompt-dialog")`), a `data-path` opens a file as a link does (bindLinks), an open <dialog> is positioned over
// the log, and an <img src="https://…"> sends data to a server as the card renders. Markdown does not need any of
// them: marked's renderers make an .img-ref placeholder for an image (imageRef: a reply turns it into a thumbnail when
// it ends, and a web image only on a click, app.js loadImage) and a ☐ or ☑ for a task list's checkbox (checkbox), and
// a fenced code block's only class is `language-…`.
"use strict";

(() => {
  /** Elements model-written HTML must not have. All but the last three are in DOMPurify's defaults; those three are
   *  listed in case a caller's options add them. svg and math go whole (svg's <image> fetches as an <img> does). */
  const FORBID_TAGS = Object.freeze([
    // restyle the window
    "style",
    "link",
    // controls that look like the app's own or act on them
    "button",
    "input",
    "select",
    "textarea",
    "option",
    "optgroup",
    "datalist",
    "form",
    "fieldset",
    "label",
    "output",
    "dialog",
    // widgets and old styling that look like parts of the app in the flow
    "font",
    "marquee",
    "blink",
    "meter",
    "progress",
    // fetch on render, or draw over the page
    "img",
    "picture",
    "source",
    "video",
    "audio",
    "track",
    "svg",
    "math",
    "image",
    "iframe",
    "object",
    "embed",
  ]);

  /** Attributes model-written HTML must not have: style restyles, id shadows the app's ids, for points a label at
   *  an app control, tabindex and role take the keyboard's order and a screen reader's words (as ARIA attributes do,
   *  ALLOW_ARIA_ATTR), bgcolor paints, the rest fetch (a table's background, a video's poster). `class` and `data-*`
   *  are kept only where Markdown needs them (attributeHook). */
  const FORBID_ATTR = Object.freeze(["style", "id", "for", "tabindex", "role", "bgcolor", "src", "srcset", "background", "poster"]);

  const union = (a, b) => [...new Set([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])])];

  /** DOMPurify's options for model-written Markdown: links may name a target, the lists above are forbidden, no ARIA
   *  attributes; a caller's own options are kept, and its lists add to these (file-preview.js forbids more). */
  function purifyOptions(options = {}) {
    const o = options ?? {};
    return {
      ...o,
      ALLOW_ARIA_ATTR: false,
      ADD_ATTR: union(["target"], o.ADD_ATTR),
      FORBID_TAGS: union(FORBID_TAGS, o.FORBID_TAGS),
      FORBID_ATTR: union(FORBID_ATTR, o.FORBID_ATTR),
    };
  }

  /** The class tokens Markdown output keeps, by element (nodeName as the DOM gives it): a fenced code block's
   *  `language-…` (marked) and the image placeholder's `img-ref` (imageRef). */
  const CLASSES = { CODE: /^language-[\w+#.-]+$/, SPAN: /^img-ref$/ };

  /** What is left of a `class` value on `nodeName`: the tokens CLASSES keeps, in order, each once; "" when none. Every
   *  other class could borrow the app's look (style.css) and is dropped. */
  function classFilter(nodeName, value) {
    const keep = CLASSES[String(nodeName ?? "").toUpperCase()];
    if (!keep) return "";
    return [...new Set(String(value ?? "").split(/\s+/).filter((t) => keep.test(t)))].join(" ");
  }

  /** The image placeholder's data attributes: the only `data-*` md() keeps (app.js reads `data-path` as a file link). */
  const DATA = new Set(["data-src", "data-alt"]);

  /**
   * DOMPurify's uponSanitizeAttribute hook of md() (app.js adds it; md() is the window's only sanitize call). A link
   * may point at a local file (`file:`): links are opened by the main process on click, which refuses network paths,
   * while an image's `file:` src stays forbidden (on Windows it would be an SMB fetch that leaks the NTLM hash).
   * `class` keeps only classFilter's tokens, `data-*` only the placeholder's. `data` is DOMPurify's hook event.
   */
  function attributeHook(node, data) {
    const tag = String(node?.nodeName ?? "").toUpperCase();
    const name = data.attrName;
    if (tag === "A" && name === "href" && /^file:/i.test(data.attrValue)) data.forceKeepAttr = true;
    else if (name === "class") {
      const kept = classFilter(tag, data.attrValue);
      if (kept) data.attrValue = kept;
      else data.keepAttr = false;
    } else if (name.startsWith("data-") && !(tag === "SPAN" && DATA.has(name))) data.keepAttr = false;
  }

  const attr = (x) => String(x ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

  /** marked's image renderer: a Markdown image never becomes an <img> (a local src must be read by the main process,
   *  see images:load, a web one is opened only on a click, and every image gets the same thumbnail and viewer), only
   *  this placeholder, which a finished reply turns into a thumbnail (app.js imageRefs). md() keeps it. */
  function imageRef({ href, text }) {
    return `<span class="img-ref" data-src="${attr(href)}" data-alt="${attr(text)}"></span>`;
  }

  /** marked's checkbox renderer (a GFM task list's `[ ]` and `[x]`): text, not the disabled <input> md() forbids. */
  function checkbox({ checked }) {
    return checked ? "☑ " : "☐ ";
  }

  const ModelHtml = { FORBID_TAGS, FORBID_ATTR, purifyOptions, classFilter, attributeHook, imageRef, checkbox };
  globalThis.ModelHtml = ModelHtml;
  if (typeof module !== "undefined") module.exports = ModelHtml;
})();
