// What the window lets through of Markdown it did not write (an agent's reply, the plan of a plan-exit card, a
// scheduled run's details, a file in the preview): DOMPurify's options of app.js md() and the marked renderer's
// placeholder of a Markdown image. Pure: no DOM. Loaded as a classic <script> before app.js (sets globalThis.ModelHtml)
// and via require() in tests.
//
// DOMPurify (3.4.17) with its defaults removes scripts, event handlers and javascript: URLs, but keeps what lets
// model-written HTML (a reply or a plan written under a prompt injection) pose as the app or reach out of the window:
// a <style> element and the style attribute restyle every card (a button's words, an overlay with
// pointer-events: none), form controls look like the app's own, a <label for> clicks one of the app's controls by its
// id (the settings' checkboxes), an id shadows one the app looks up (`$("#prompt-dialog")`), an open <dialog> is
// positioned over the log, and an <img src="https://…"> (the CSP allows https images) sends data to a server as the
// card renders. Markdown images do not need any of them: marked's renderer makes an .img-ref placeholder (imageRef),
// which a reply turns into a thumbnail when it ends (main reads the image).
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
   *  an app control, the rest fetch (a table's background, a video's poster). */
  const FORBID_ATTR = Object.freeze(["style", "id", "for", "src", "srcset", "background", "poster"]);

  const union = (a, b) => [...new Set([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])])];

  /** DOMPurify's options for model-written Markdown: links may name a target, the lists above are forbidden; a
   *  caller's own options are kept, and its lists add to these (file-preview.js forbids more). */
  function purifyOptions(options = {}) {
    const o = options ?? {};
    return {
      ...o,
      ADD_ATTR: union(["target"], o.ADD_ATTR),
      FORBID_TAGS: union(FORBID_TAGS, o.FORBID_TAGS),
      FORBID_ATTR: union(FORBID_ATTR, o.FORBID_ATTR),
    };
  }

  const attr = (x) => String(x ?? "").replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

  /** marked's image renderer: a Markdown image never becomes an <img> (a local src must be read by the main process,
   *  see images:load, and every image gets the same thumbnail and viewer), only this placeholder, which a finished
   *  reply turns into a thumbnail (app.js imageRefs). A span with a class and data attributes: md() keeps it. */
  function imageRef({ href, text }) {
    return `<span class="img-ref" data-src="${attr(href)}" data-alt="${attr(text)}"></span>`;
  }

  const ModelHtml = { FORBID_TAGS, FORBID_ATTR, purifyOptions, imageRef };
  globalThis.ModelHtml = ModelHtml;
  if (typeof module !== "undefined") module.exports = ModelHtml;
})();
