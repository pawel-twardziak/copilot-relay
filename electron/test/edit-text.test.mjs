// Tests for the text of an edited file in electron/edit-text.mjs: what can be edited, and the bytes written back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { decode, encode, notEditable } from "../edit-text.mjs";

const roundTrip = (s) => {
  const buf = Buffer.from(s);
  assert.deepEqual(encode(decode(buf).text, buf), buf, JSON.stringify(s));
};
const edited = (ref, text) => encode(text, Buffer.from(ref)).toString("utf8");

test("decode: no BOM, LF only, a lone CR kept", () => {
  assert.deepEqual(decode(Buffer.from("\ufeffa\r\nb\rc\r\n")), { text: "a\nb\rc\n", bom: true, eol: "crlf" });
  assert.deepEqual(decode(Buffer.from("a\r\nb\n")), { text: "a\nb\n", bom: false, eol: "mixed" });
  assert.deepEqual(decode(Buffer.from("a\nb")), { text: "a\nb", bom: false, eol: "lf" });
  assert.deepEqual(decode(Buffer.from("a")), { text: "a", bom: false, eol: "lf" });
});

test("nothing changed: the same bytes", () => {
  for (const s of ["", "\n", "a", "a\nb\n", "a\r\nb\r\n", "a\r\nb", "\ufeffa\r\n", "a\r\nb\nc\r\n", "a\rb\n", "a\r\r\nb\r\n", "\ufeff"]) roundTrip(s);
});

test("crlf: a new line gets CRLF", () => {
  assert.equal(edited("a\r\nb\r\n", "a\nn\nb\n"), "a\r\nn\r\nb\r\n");
  assert.equal(edited("\ufeffa\r\n", "b\n"), "\ufeffb\r\n");
});

test("mixed: each existing line keeps its own end, a new one gets LF", () => {
  assert.equal(edited("a\r\nb\nc\r\n", "a\nn\nb\nc\n"), "a\r\nn\nb\nc\r\n");
  assert.equal(edited("a\r\nb\nc\r\n", "A\nb\nc\n"), "A\r\nb\nc\r\n");
  assert.equal(edited("a\r\nb\nc", "a\nb\nc\nd"), "a\r\nb\nc\nd");
});

test("mixed: a deleted line takes its own end with it", () => {
  assert.equal(edited("a\r\nb\nc\r\n", "b\nc\n"), "b\nc\r\n");
});

test("mixed: among repeated lines, two edits leave every untouched line's end alone", () => {
  const parts = Array.from({ length: 40 }, (_, i) => (i % 2 ? "\n" : "}\r\n"));
  const after = parts.toSpliced(35, 1).toSpliced(3, 0, "x\n");
  assert.equal(edited(parts.join(""), after.join("").replaceAll("\r\n", "\n")), after.join(""));
});

test("mixed: a line moved past repeated lines leaves their ends alone", () => {
  assert.equal(edited("top\n  foo();\r\n}\r\n}\r\nend\r\n", "top\n}\n}\n  foo();\nend\n"), "top\n}\r\n}\r\n  foo();\nend\r\n");
});

test("notEditable", () => {
  const of = (buf) => notEditable(buf, buf.length);
  const MB2 = 2 * 1024 * 1024;
  assert.equal(of(Buffer.from("zażółć")), null);
  assert.equal(of(Buffer.alloc(MB2, "a")), null);
  assert.equal(of(Buffer.alloc(MB2 + 1, "a")), "Files over 2 MB cannot be edited.");
  assert.equal(of(Buffer.concat([Buffer.alloc(70000, "a"), Buffer.from([0])])), "This file is not a text file.");
  assert.equal(of(Buffer.from([0x61, 0xf3])), "This file is not valid UTF-8.");
});
