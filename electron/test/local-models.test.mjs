// Tests for electron/local-models.mjs: settings, the helper part, the pin store and the discovery state.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createDiscoveryState, createPinStore, helperPart, normalizeLocalModels } from "../local-models.mjs";

const withDir = (fn) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "local-models-"));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

test("normalizeLocalModels defaults to enabled without a helper", () => {
  assert.deepEqual(normalizeLocalModels(undefined), { enabled: true, helperModel: null });
});

test("normalizeLocalModels drops a helper that is not a selection id", () => {
  assert.deepEqual(normalizeLocalModels({ enabled: false, helperModel: "gemma4:12b" }), { enabled: false, helperModel: null });
  assert.deepEqual(normalizeLocalModels({ helperModel: "" }), { enabled: true, helperModel: null });
});

test("normalizeLocalModels keeps a selection id", () => {
  const id = "ollama-local/gemma4:12b";
  assert.deepEqual(normalizeLocalModels({ helperModel: id }), { enabled: true, helperModel: id });
});

test("helperPart is empty when off or without a helper, else the exact text", () => {
  assert.equal(helperPart({ enabled: false, helperModel: "ollama-local/x" }), "");
  assert.equal(helperPart({ enabled: true, helperModel: null }), "");
  assert.equal(
    helperPart({ enabled: true, helperModel: "ollama-local/x" }),
    'For a small, self-contained subtask (a search, a summary, a simple change), pass model "ollama-local/x" to create_session: it runs on a local model and costs no premium requests, but it is slower and weaker. Keep hard or long work on your own model.',
  );
});

test("pin store round-trips through a file and set(id, null) deletes", () => {
  withDir((dir) => {
    const file = path.join(dir, "pins.json");
    const s = createPinStore(file);
    assert.equal(s.get("a"), null);
    s.set("a", "ollama-local/x");
    assert.equal(createPinStore(file).get("a"), "ollama-local/x");
    s.set("a", null);
    assert.equal(s.get("a"), null);
    s.set("b", "ollama-local/y");
    s.delete("b");
    assert.equal(createPinStore(file).get("b"), null);
  });
});

test("pin store copies a session's pin to a fork, and no pin as none", () => {
  withDir((dir) => {
    const file = path.join(dir, "pins.json");
    const s = createPinStore(file);
    s.set("a", "ollama-local/x");
    s.copy("a", "f");
    assert.equal(createPinStore(file).get("f"), "ollama-local/x");
    s.set("g", "ollama-local/y");
    s.copy("none", "g");
    assert.equal(s.get("g"), null);
    assert.equal(s.get("a"), "ollama-local/x");
  });
});

test("discovery state round-trips through a file", () => {
  withDir((dir) => {
    const file = path.join(dir, "d.json");
    const d = createDiscoveryState(file);
    assert.equal(d.get(), null);
    const r = { at: 5, found: true, models: [{ name: "x" }] };
    d.set(r);
    assert.deepEqual(createDiscoveryState(file).get(), r);
  });
});
