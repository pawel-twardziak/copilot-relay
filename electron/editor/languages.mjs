// The editor's language and indentation for a file. Bundled into the browser; needs no DOM.
import { cpp } from "@codemirror/lang-cpp";
import { css } from "@codemirror/lang-css";
import { go } from "@codemirror/lang-go";
import { html } from "@codemirror/lang-html";
import { java } from "@codemirror/lang-java";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { php } from "@codemirror/lang-php";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { sql } from "@codemirror/lang-sql";
import { xml } from "@codemirror/lang-xml";
import { yaml } from "@codemirror/lang-yaml";
import { StreamLanguage } from "@codemirror/language";
import { csharp } from "@codemirror/legacy-modes/mode/clike";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { powerShell } from "@codemirror/legacy-modes/mode/powershell";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { toml } from "@codemirror/legacy-modes/mode/toml";

// Made at the first use, one per mode: a StreamLanguage.define() is a new language each time.
const legacy = (mode) => {
  let language = null;
  return () => (language ??= StreamLanguage.define(mode));
};
const dockerfile = legacy(dockerFile);

const LANGUAGES = [
  [["js", "mjs", "cjs", "jsx"], () => javascript({ jsx: true })],
  [["ts", "mts", "cts"], () => javascript({ typescript: true })],
  [["tsx"], () => javascript({ typescript: true, jsx: true })],
  [["json", "jsonc"], json],
  [["html", "htm"], () => html()],
  [["css"], css],
  [["md", "markdown"], () => markdown()],
  [["py"], python],
  [["yaml", "yml"], yaml],
  [["xml", "svg"], () => xml()],
  [["sql"], () => sql()],
  [["java"], java],
  [["c", "h", "cpp", "cc", "cxx", "hpp"], cpp],
  [["cs"], legacy(csharp)],
  [["go"], go],
  [["rs"], rust],
  [["php"], () => php()],
  [["sh", "bash", "zsh"], legacy(shell)],
  [["ps1", "psm1", "psd1"], legacy(powerShell)],
  [["toml"], legacy(toml)],
  [["dockerfile"], dockerfile],
];
const BY_EXTENSION = new Map(LANGUAGES.flatMap(([extensions, language]) => extensions.map((extension) => [extension, language])));
const BY_NAME = new Map([["Dockerfile", dockerfile], ["Containerfile", dockerfile]]);

/** The language of a file by its name, as an extension of the editor; null for plain text. */
export function languageOf(name) {
  const dot = name.lastIndexOf(".");
  const language = BY_NAME.get(name) ?? (dot < 0 ? undefined : BY_EXTENSION.get(name.slice(dot + 1).toLowerCase()));
  return language ? language() : null;
}

// The first line with an indentation and something after it; " *" is how the lines of a comment block start.
const INDENTED = /^(?! \*)([ \t]+)[^ \t\r\n]/m;
const MAKEFILE = /^(gnu)?makefile$|\.mk$/i; // a recipe line must start with a tab
const FOUR_SPACE_FILES = /\.(py|rs|java|cs|php)$/i;

/** What one Tab puts in a file, as its text already does it, else as is usual for its name. */
export function indentOf(name, text) {
  if (MAKEFILE.test(name)) return "\t";
  const first = INDENTED.exec(text)?.[1];
  if (first ? first.startsWith("\t") : /\.go$/i.test(name)) return "\t";
  const spaces = first?.search(/\t|$/);
  if ([2, 3, 4, 8].includes(spaces)) return " ".repeat(spaces);
  return FOUR_SPACE_FILES.test(name) ? "    " : "  ";
}
