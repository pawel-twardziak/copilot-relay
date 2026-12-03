// Scenarios for the ACP to SDK migration (docs/superpowers/plans/2026-12-02-acp-to-sdk-migration.md, tasks 0.3):
// the questions the type definitions could not answer. What each one must show is listed in section 5 of
// docs/superpowers/specs/2026-12-02-sdk-api-notes.md. `--migration` runs only these.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Acp, cleanText, errorInfo, isWin, noisePng, sanitize, sleep, solidPng, withTimeout } from "./lib.mjs";
import { G, Skip, close, getClient, idle, open, resumeOptions, sessionFiles, stopClient, turn, watcher, workspace } from "./core.mjs";

const LONG_PROMPT = "Write the numbers from 1 to 250, one per line, and nothing else. Do not use any tools.";
const TOOLS_PROMPT =
  'Run these three shell commands one after another, each in its own tool call, and wait for each to finish before the next: (1) node -e "setTimeout(()=>console.log(\'one\'),5000)" (2) node -e "setTimeout(()=>console.log(\'two\'),5000)" (3) node -e "setTimeout(()=>console.log(\'three\'),5000)". Then reply with exactly: TOOLS-DONE.';
const has = (text, needle) => String(text ?? "").toLowerCase().includes(String(needle).toLowerCase());
const head = (text, n = 160) => cleanText(String(text ?? ""), n);

/** A call whose result goes into the report: `{ ok, result }` (sanitized) or `{ ok: false, error }`. */
const attempt = async (label, fn, ms = 30_000) => {
  try {
    return { ok: true, result: sanitize(await withTimeout(fn(), ms, label), { depth: 4, max: 160 }) };
  } catch (e) {
    return { ok: false, error: cleanText(e?.message ?? String(e), 400) };
  }
};
/** The same, keeping the raw value for the scenario's own use (never stored as it is). */
const call = async (label, fn, ms = 30_000) => {
  const t0 = Date.now();
  try {
    return { ok: true, value: await withTimeout(fn(), ms, label), ms: Date.now() - t0 };
  } catch (e) {
    return { ok: false, error: cleanText(e?.message ?? String(e), 400), ms: Date.now() - t0 };
  }
};
const started = (w, from) => w.waitFor((e) => /^assistant\.(message_delta|reasoning_delta|streaming_delta)$/.test(e.type), 25_000, from).catch(() => sleep(4000));
const discovery = { enableConfigDiscovery: true };

const WORDS = "alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima mike november oscar papa quebec romeo sierra tango".split(" ");
/** About `chars` characters of meaningless but ordinary text. */
function filler(chars, seed) {
  const lines = [];
  let size = 0;
  let x = seed * 7919 + 1;
  while (size < chars) {
    let line = `${seed}-${lines.length}:`;
    for (let k = 0; k < 9; k++) {
      x = (x * 1103515245 + 12345) & 0x7fffffff;
      line += ` ${WORDS[x % WORDS.length]}`;
    }
    lines.push(line);
    size += line.length + 1;
  }
  return lines.join("\n");
}

/** Waits until the session has nothing left to do: idle, and no queued turn starting right after it. Other events
 *  after the idle (a title, a usage update) do not count as work. */
async function settle(session, w, from, ms = G.opt.turnTimeout) {
  if (!(await idle(w, from, ms))) return false;
  const end = Date.now() + ms;
  let mark = w.mark();
  while (Date.now() < end) {
    await sleep(1500);
    const busy = await session.rpc.metadata.isProcessing().catch(() => null);
    const fresh = w.events.slice(mark);
    const at = fresh.findLastIndex((e) => e.type === "assistant.turn_start" || e.type === "user.message");
    if (at >= 0) {
      // a queued turn started: it is over at its own idle, whatever isProcessing says in between
      if (!fresh.slice(at).some((e) => e.type === "session.idle")) await idle(w, mark + at, Math.max(0, end - Date.now()));
      mark = w.mark();
      continue;
    }
    mark = w.mark();
    if (!busy?.processing) return true;
  }
  return false;
}

/** Runs one lettered part of a scenario; a part that throws is reported and the next parts still run. */
async function part(s, label, fn) {
  try {
    await fn();
  } catch (e) {
    if (e instanceof Skip) throw e;
    s.data.partErrors = { ...(s.data.partErrors ?? {}), [label]: errorInfo(e) };
    s.check(`${label}: the part failed`, false, cleanText(e?.message ?? String(e), 300));
  }
}

/** Waits until the runtime says the session is not processing (for calls that end without a session.idle). */
async function quiet(session, ms = 60_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(500)) {
    const busy = await session.rpc.metadata.isProcessing().catch(() => null);
    if (!busy?.processing) return true;
  }
  return false;
}

/** Event types after `from` in order, streaming deltas and repeats folded: what a turn looks like to a client. */
function sequence(w, from, max = 60) {
  const out = [];
  for (const e of w.events.slice(from)) {
    if (/_delta$/.test(e.type ?? "")) continue;
    const last = out.at(-1);
    if (last && last.type === e.type) last.n++;
    else out.push({ type: e.type, n: 1 });
  }
  return out.slice(0, max).map((x) => (x.n > 1 ? `${x.type} x${x.n}` : x.type));
}

/** The runtime started the way the app starts it: headless, a random TCP port, a connection token. */
async function headlessRuntime() {
  if (!G.cli.executable && !G.cli.candidates?.length) throw new Skip("no installed Copilot CLI to start as a headless runtime");
  const token = crypto.randomUUID();
  const direct = Boolean(G.cli.executable);
  const command = G.cli.executable ?? G.cli.command;
  const line = !direct && isWin && /\s/.test(command) && !command.startsWith('"') ? `"${command}"` : command;
  const args = ["--headless", "--no-auto-update", "--port", "0"];
  // through a shell the command goes as one line: Node warns about separate arguments there (DEP0190)
  const proc = spawn(direct ? line : `${line} ${args.join(" ")}`, direct ? args : [], {
    cwd: os.homedir(),
    env: { ...process.env, COPILOT_CONNECTION_TOKEN: token },
    shell: !direct,
    windowsHide: true,
    detached: !isWin,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let exit = null;
  proc.on("exit", (code, signal) => (exit = { code, signal, at: Date.now() }));
  const kill = async () => {
    if (exit || !proc.pid) return;
    if (isWin) spawnSync("taskkill", ["/pid", String(proc.pid), "/T", "/F"], { windowsHide: true });
    else {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        proc.kill("SIGKILL");
      }
    }
    for (let i = 0; i < 50 && !exit; i++) await sleep(100);
  };
  let port;
  let client;
  try {
    port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the runtime did not print its port within 60 s: ${cleanText(output, 300)}`)), 60_000);
      let late = null;
      let done = false;
      const parse = (settled) => {
        const m = /listening on port (\d+)/i.exec(output);
        if (!m || done) return;
        // a number at the very end of a chunk may be cut in half: wait a moment for the rest
        if (!settled && m.index + m[0].length === output.length) {
          clearTimeout(late);
          late = setTimeout(() => parse(true), 300);
          return;
        }
        done = true;
        clearTimeout(timer);
        clearTimeout(late);
        resolve(Number(m[1]));
      };
      const onData = (d) => {
        if (done) return; // only the start of the output is needed
        output += d;
        parse(false);
      };
      proc.stdout.on("data", onData);
      proc.stderr.on("data", onData);
      proc.on("error", (e) => (clearTimeout(timer), reject(e)));
      proc.on("exit", (code) => (clearTimeout(timer), reject(new Error(`the runtime exited with code ${code} before printing its port: ${cleanText(output, 300)}`))));
    });
    client = new G.sdk.CopilotClient({ mode: "coding-agent", runtime: G.sdk.RuntimeConnection.forTcp("127.0.0.1", port, { connectionToken: token }) });
    await withTimeout(client.start(), 90_000, "client.start() over TCP");
  } catch (e) {
    // the headless runtime does not exit when its pipes close: never leave it behind
    await kill();
    if (client) await withTimeout(client.forceStop(), 10_000, "client.forceStop()").catch(() => {});
    throw e;
  }
  G.extraClients.add(client);
  return { proc, port, client, kill, exited: () => exit };
}

/** Rows of a session in Copilot's session-store.db, found the way the app's cleanup finds them (forgetInStore in
 *  electron/history.mjs): `sessions`, every table with a foreign key to sessions(id), and the search index. */
async function storeRows(id) {
  const file = path.join(G.copilotHome, "session-store.db");
  if (!fs.existsSync(file)) return { file: false };
  try {
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(file, { readOnly: true, timeout: 1500 });
    try {
      const tables = db.prepare("SELECT name FROM pragma_table_list WHERE schema = 'main' AND type IN ('table', 'virtual')").all().map((r) => r.name);
      if (!tables.some((t) => t.toLowerCase() === "sessions")) return { sessions: null };
      const q = (name) => `"${name.replace(/"/g, '""')}"`;
      const count = (t, col) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${q(t)} WHERE ${q(col)} = ?`).get(id).n);
      const related = {};
      for (const t of tables.filter((t) => t.toLowerCase() !== "sessions")) {
        const fks = db.prepare(`SELECT "from" AS col FROM pragma_foreign_key_list(?) WHERE lower("table") = 'sessions' AND ("to" IS 'id' OR "to" IS NULL)`).all(t);
        for (const { col } of fks) related[t] = (related[t] ?? 0) + count(t, col);
      }
      if (tables.includes("search_index") && db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = 'session_id'").get("search_index")) related.search_index = count("search_index", "session_id");
      return { sessions: count("sessions", "id"), relatedTotal: Object.values(related).reduce((a, b) => a + b, 0), related: Object.fromEntries(Object.entries(related).filter(([, n]) => n > 0)) };
    } finally {
      db.close();
    }
  } catch (e) {
    return { error: cleanText(e?.message ?? String(e), 200) };
  }
}

const listed = async (client, id) => {
  const res = await call("sessions.list", () => client.rpc.sessions.list({}), 120_000);
  if (!res.ok) return { error: res.error };
  const entry = (res.value?.sessions ?? []).find((x) => x.sessionId === id);
  return entry ? { listed: true, name: entry.name ?? null, hasSummary: Boolean(entry.summary), cwd: Boolean(entry.context?.cwd) } : { listed: false };
};

export const migrationScenarios = [
  {
    id: "list-metadata",
    title: "Session list through rpc.sessions.list: fields, names, speed (the app's sidebar)",
    migration: true,
    async run(s) {
      const client = await getClient();
      const stats = (res) => {
        if (!res.ok) return { error: res.error, ms: res.ms };
        const list = res.value?.sessions ?? (Array.isArray(res.value) ? res.value : []);
        const keys = new Set();
        for (const x of list.slice(0, 200)) for (const k of Object.keys(x ?? {})) keys.add(k);
        return {
          ms: res.ms,
          count: list.length,
          keys: [...keys],
          withName: list.filter((x) => x?.name).length,
          withSummary: list.filter((x) => x?.summary).length,
          withCwd: list.filter((x) => x?.context?.cwd ?? x?.context?.workingDirectory).length,
          detached: list.filter((x) => x?.isDetached).length,
          timeType: typeof list[0]?.modifiedTime,
          newestFirst: list.length < 2 || new Date(list[0]?.modifiedTime).getTime() >= new Date(list[1]?.modifiedTime).getTime(),
        };
      };
      const full = stats(await call("sessions.list", () => client.rpc.sessions.list({}), 180_000));
      const limited = stats(await call("sessions.list metadataLimit", () => client.rpc.sessions.list({ metadataLimit: 20 }), 180_000));
      const again = stats(await call("sessions.list (second call)", () => client.rpc.sessions.list({}), 180_000));
      const here = stats(await call("sessions.list filter", () => client.rpc.sessions.list({ filter: { cwd: G.cwd } }), 180_000));
      const sdk = stats(await call("client.listSessions", () => client.listSessions(), 180_000));
      Object.assign(s.data, { full, limited, again, filteredByCwd: here, clientListSessions: sdk });
      s.check("rpc.sessions.list returns the stored sessions with their working directory", !full.error && full.count > 0 && full.withCwd > 0, full.error ?? `${full.count} sessions in ${full.ms} ms (second call ${again.ms} ms); with cwd: ${full.withCwd}, with a name: ${full.withName}, with a summary: ${full.withSummary}`);
      s.check("Entry fields of rpc.sessions.list", null, full.error ?? full.keys.join(", "));
      s.check("metadataLimit: 20", null, limited.error ?? `${limited.count} sessions in ${limited.ms} ms; with cwd: ${limited.withCwd}, with a name: ${limited.withName}`);
      s.check("client.listSessions() (the SDK's own call)", null, sdk.error ?? `${sdk.count} sessions in ${sdk.ms} ms; fields: ${sdk.keys.join(", ")}`);
      s.check("filter by cwd", null, here.error ?? `${here.count} sessions for the repository under test`);
    },
  },

  {
    id: "rename",
    title: "Session name: at creation, name.set, in the list, after a resume (today: a /rename prompt)",
    migration: true,
    async run(s) {
      const client = await getClient();
      const dir = workspace("rename");
      const { session, w } = await open(client, { cwd: dir, extra: { name: "sdk-probe named" } });
      const id = session.sessionId;
      try {
        await sleep(800);
        s.data.created = { name: await attempt("name.get", () => session.rpc.name.get()), files: sessionFiles(id).exists, list: await listed(client, id) };
        s.check("A session named at creation is stored and listed without a turn", s.data.created.name.result?.name === "sdk-probe named" && s.data.created.list.listed === true, `name: ${s.data.created.name.result?.name ?? s.data.created.name.error}; on disk: ${s.data.created.files}; listed: ${JSON.stringify(s.data.created.list)}`);
        const from = w.mark();
        s.data.set = await attempt("name.set", () => session.rpc.name.set({ name: "sdk-probe renamed" }));
        await sleep(1500);
        s.data.afterSet = { name: await attempt("name.get", () => session.rpc.name.get()), list: await listed(client, id), events: w.events.slice(from).map((e) => ({ type: e.type, data: sanitize(e.data, { depth: 2, max: 80 }) })) };
        s.check("name.set renames the session and the list shows the new name", s.data.set.ok && s.data.afterSet.list.name === "sdk-probe renamed", s.data.set.error ?? `name.get: ${s.data.afterSet.name.result?.name}; list: ${JSON.stringify(s.data.afterSet.list)}`);
        s.check("Events emitted by name.set", null, s.data.afterSet.events.map((e) => e.type).join(", ") || "none");
        s.data.metadata = await attempt("getSessionMetadata", () => client.getSessionMetadata(id));
        s.data.invalid = { empty: await attempt("name.set empty", () => session.rpc.name.set({ name: "" })), long: await attempt("name.set 101 characters", () => session.rpc.name.set({ name: "x".repeat(101) })) };
        s.check("An empty name and a name of 101 characters", null, `empty: ${s.data.invalid.empty.ok ? "accepted" : `rejected (${head(s.data.invalid.empty.error, 80)})`}; 101: ${s.data.invalid.long.ok ? "accepted" : `rejected (${head(s.data.invalid.long.error, 80)})`}`);
        await session.rpc.name.set({ name: "sdk-probe renamed" }).catch(() => {}); // an invalid name above may have been accepted
        await close(session);
        const w2 = watcher();
        const again = await withTimeout(client.resumeSession(id, resumeOptions(w2, { cwd: dir })), 90_000, "resumeSession");
        try {
          s.data.resumed = await attempt("name.get", () => again.rpc.name.get());
          s.check("The name survives a resume", s.data.resumed.result?.name === "sdk-probe renamed", s.data.resumed.result?.name ?? s.data.resumed.error);
        } finally {
          await close(again);
        }
        s.saveEvents("rename", w);
      } finally {
        await close(session);
      }
    },
  },

  {
    id: "tier-persist",
    title: "Context tier: kept across a resume and a runtime restart, changed alone on the current model",
    llm: true,
    migration: true,
    async run(s) {
      const dir = workspace("tier");
      const client = await getClient("coding-agent", { fresh: true });
      const now = async (sess) => sanitize((await sess.rpc.model.getCurrent().catch((e) => ({ error: cleanText(e.message, 200) }))) ?? {}, { depth: 2, max: 80 });
      const resumeData = (w) => sanitize(w.of("session.resume")[0]?.data, { depth: 2, max: 80 });
      let id;
      let target;
      try {
        const { session, w } = await open(client, { cwd: dir });
        id = session.sessionId;
        const res = await withTimeout(session.rpc.model.list({}), 30_000, "model.list");
        // by value, not by key name: a key such as contextTier is on models without the tier as well
        const tiered = (m) => Boolean(m?.supportedContextTiers?.includes?.("long_context")) || (m?.billing?.tokenPrices?.longContext ?? null) !== null || /"long_context"/.test(JSON.stringify(m ?? null));
        const loose = (m) => /long_?context|context_?tiers?/i.test(JSON.stringify(m ?? null));
        const fromClient = await client.listModels().catch(() => []);
        const list = res?.list ?? res?.models ?? [];
        const pick = (test) => {
          const ids = new Set((Array.isArray(fromClient) ? fromClient : []).filter(test).map((m) => m.id));
          return list.filter((m) => test(m) || ids.has(m.id));
        };
        let longOnes = pick(tiered);
        s.data.detection = longOnes.length ? "by value" : "by key name (a guess: the switch below may be refused)";
        if (!longOnes.length) longOnes = pick(loose);
        target = longOnes.find((m) => m.id === G.opt.model)?.id ?? longOnes[0]?.id;
        s.data.longContextModels = longOnes.map((m) => m.id);
        if (!target) throw new Skip(`no model of this account offers a long context tier (models: ${list.map((m) => m.id).join(", ") || "none"})`);
        s.data.target = target;
        s.data.switch = await attempt("switchTo long_context", () => session.rpc.model.switchTo({ modelId: target, contextTier: "long_context" }), 60_000);
        const r = await turn(session, w, "Reply with exactly: TIER-OK. Do not use any tools.");
        s.data.live = { current: await now(session), reply: head(r.text, 40), tokenLimit: w.of("session.usage_info").at(-1)?.data?.tokenLimit ?? null };
        s.check("switchTo with contextTier long_context applies on a live session", s.data.switch.ok && s.data.live.current.contextTier === "long_context", s.data.switch.error ?? `status: ${s.data.switch.result?.status}; current: ${JSON.stringify(s.data.live.current)}; window: ${s.data.live.tokenLimit}`);
        await close(session);
        const w2 = watcher();
        const warm = await withTimeout(client.resumeSession(id, resumeOptions(w2, { cwd: dir })), 90_000, "resumeSession (warm)");
        s.data.warm = { current: await now(warm), resume: resumeData(w2) };
        s.check("The tier is kept after a disconnect and resume in the same runtime", s.data.warm.current.contextTier === "long_context" && s.data.warm.current.modelId === target, `current: ${JSON.stringify(s.data.warm.current)}; session.resume: ${JSON.stringify(s.data.warm.resume ?? null)}`);
        await close(warm);
      } finally {
        await stopClient(client);
      }
      const client2 = await getClient("coding-agent", { fresh: true });
      try {
        const w3 = watcher();
        const cold = await withTimeout(client2.resumeSession(id, resumeOptions(w3, { cwd: dir })), 90_000, "resumeSession (cold)");
        try {
          s.data.cold = { current: await now(cold), resume: resumeData(w3) };
          s.check("The tier is kept after a runtime restart (app restart)", s.data.cold.current.contextTier === "long_context" && s.data.cold.current.modelId === target, `current: ${JSON.stringify(s.data.cold.current)}; session.resume: ${JSON.stringify(s.data.cold.resume ?? null)}`);
          const from = w3.mark();
          s.data.tierOnly = await attempt("switchTo default tier, same model", () => cold.rpc.model.switchTo({ modelId: target, contextTier: "default" }), 60_000);
          await sleep(1500);
          s.data.afterTierOnly = { current: await now(cold), modelChange: sanitize(w3.of("session.model_change", from).at(-1)?.data, { depth: 2, max: 80 }) };
          s.check("A tier-only change on the current model (long_context to default)", s.data.tierOnly.ok ? s.data.afterTierOnly.current.contextTier !== "long_context" : false, s.data.tierOnly.error ?? `status: ${s.data.tierOnly.result?.status}; current: ${JSON.stringify(s.data.afterTierOnly.current)}; session.model_change: ${JSON.stringify(s.data.afterTierOnly.modelChange ?? null)}`);
        } finally {
          await close(cold);
        }
      } finally {
        await stopClient(client2);
      }
    },
  },

  {
    id: "tool-shapes",
    title: "Tool events of a turn that reads, creates, edits, searches, runs and deletes (the app's tool cards and diffs)",
    llm: true,
    migration: true,
    async run(s) {
      const dir = workspace("tools");
      fs.writeFileSync(path.join(dir, "notes.txt"), "first line\nthe old value\nlast line\n");
      const client = await getClient();
      const { session, w } = await open(client, { cwd: dir });
      try {
        const r = await turn(
          session,
          w,
          "Do these steps in this order with your built-in tools, one tool call per step: 1. read the file notes.txt; 2. create a file new.txt containing the single word hello; 3. edit notes.txt: replace the word old with new; 4. search the current directory for the word hello; 5. run the shell command: node --version; 6. delete the file new.txt. Then reply with exactly: SHAPES-DONE.",
          { timeout: G.opt.turnTimeout * 2 },
        );
        const completes = new Map(w.of("tool.execution_complete").map((e) => [e.data?.toolCallId, e.data]));
        const progress = w.of("tool.execution_progress");
        const shell = w.of("tool.shell_output");
        s.data.reply = head(r.text, 60);
        s.data.tools = w.of("tool.execution_start").map((e) => {
          const d = e.data ?? {};
          const c = completes.get(d.toolCallId) ?? {};
          return {
            toolName: d.toolName,
            toolTitle: d.toolTitle ?? null,
            startKeys: Object.keys(d),
            arguments: sanitize(d.arguments, { depth: 3, max: 120 }),
            readOnly: d.readOnly ?? null,
            shellToolInfo: sanitize(d.shellToolInfo, { depth: 2, max: 120 }),
            agentId: e.raw?.agentId ?? null,
            completeKeys: Object.keys(c),
            success: c.success ?? null,
            resultKeys: Object.keys(c.result ?? {}),
            content: head(c.result?.content, 120),
            detailedContent: head(c.result?.detailedContent, 400),
            contents: sanitize(c.result?.contents, { depth: 3, max: 80, items: 4 }),
            fileEdits: sanitize(c.fileEdits, { depth: 3, max: 200 }),
            shellExecution: sanitize(c.shellExecution, { depth: 2, max: 80 }),
            error: sanitize(c.error, { depth: 2, max: 160 }),
            progressEvents: progress.filter((p) => p.data?.toolCallId === d.toolCallId).length,
            shellOutputEvents: shell.filter((p) => p.data?.toolCallId === d.toolCallId).length,
          };
        });
        s.data.permissions = w.permissions.map((p) => ({ kind: p.kind, keys: p.keys, request: p.request }));
        s.data.toolRequests = sanitize(w.of("assistant.message").find((e) => e.data?.toolRequests?.length)?.data?.toolRequests, { depth: 3, max: 100, items: 3 });
        s.data.eventTypes = w.histogram();
        const names = [...new Set(s.data.tools.map((t) => t.toolName))];
        s.check("Built-in tools used by the turn", null, `${names.join(", ") || "none"}; reply: ${s.data.reply}`);
        s.check("File changes report their paths (fileEdits on tool.execution_complete)", s.data.tools.some((t) => Array.isArray(t.fileEdits) && t.fileEdits.length > 0), s.data.tools.filter((t) => t.fileEdits?.length).map((t) => `${t.toolName}: ${JSON.stringify(t.fileEdits)}`).join("; ") || "no tool reported fileEdits");
        const write = w.permissions.find((p) => p.kind === "write");
        s.check("A write permission request carries a diff", write ? Boolean(write.request?.diff) : null, write ? `keys: ${write.keys.join(", ")}` : `no write request; kinds: ${w.permissions.map((p) => p.kind).join(", ") || "none"}`);
        s.check("A tool start carries a title (toolTitle)", null, s.data.tools.map((t) => `${t.toolName}: ${t.toolTitle ?? "-"}`).join("; "));
        s.check("The diff of an edit is in the tool result (detailedContent)", null, s.data.tools.filter((t) => t.detailedContent).map((t) => `${t.toolName}: ${head(t.detailedContent, 60)}`).join("; ") || "no tool result has detailedContent");
        s.saveEvents("tool-shapes", w);
      } finally {
        await close(session);
      }
    },
  },

  {
    id: "prompt-resume",
    title: "Session prompt on a resumed session: a changed systemMessage, changed instruction folders, options.update",
    llm: true,
    migration: true,
    async run(s) {
      const client = await getClient();
      const ask = "What is the probe code word in your instructions right now? If your instructions name a different word than earlier in this conversation, answer with the current one. Answer with the code word only, or NONE. Do not use any tools.";
      const text = (word) => `The probe code word is ${word}. When asked for the probe code word, answer with it.`;
      const promptDir = (word) => {
        const dir = workspace("prompt");
        const inst = path.join(dir, ".github", "instructions");
        fs.mkdirSync(inst, { recursive: true });
        fs.writeFileSync(path.join(inst, "session.instructions.md"), `${text(word)}\n`);
        return dir;
      };
      const resumed = async (id, dir, extra, label) => {
        const w = watcher();
        const session = await withTimeout(client.resumeSession(id, resumeOptions(w, { cwd: dir, extra })), 90_000, `resumeSession (${label})`);
        try {
          const r = await turn(session, w, ask);
          return { reply: head(r.text, 80), session, w };
        } catch (e) {
          await close(session);
          throw e;
        }
      };
      // a reply with the new word proves the new prompt is in force; a reply with the old one proves nothing (the
      // old answer is in the conversation), so it is a fact to read
      const verdict = (reply, word) => (has(reply, word) ? true : null);

      // (a) systemMessage
      await part(s, "(a) systemMessage", async () => {
        const dir = workspace("prompt-sm");
        const { session, w } = await open(client, { cwd: dir, extra: { systemMessage: { mode: "append", content: text("LEMUR-2") } } });
        const id = session.sessionId;
        const first = await turn(session, w, ask).finally(() => close(session));
        const second = await resumed(id, dir, { systemMessage: { mode: "append", content: text("OAK-9") } }, "new systemMessage");
        await close(second.session);
        const third = await resumed(id, dir, {}, "no systemMessage");
        await close(third.session);
        s.data.systemMessage = { created: head(first.text, 80), resumedWithNew: second.reply, resumedWithNone: third.reply };
        s.check("systemMessage at creation is used", has(first.text, "LEMUR-2"), head(first.text, 80));
        s.check("A different systemMessage given to resumeSession replaces the old one", verdict(second.reply, "OAK-9"), `reply: ${second.reply}`);
        s.check("resumeSession without a systemMessage", null, `reply: ${third.reply} (NONE means the prompt is not stored with the session)`);
      });

      // (b) instructions.directories, then a change on the live session
      await part(s, "(b) instructions.directories, then a change on the live session", async () => {
        const dir = workspace("prompt-dir");
        const { session, w } = await open(client, { cwd: dir, extra: { instructions: { directories: [promptDir("OKAPI-5")] } } });
        const id = session.sessionId;
        const first = await turn(session, w, ask).finally(() => close(session));
        const second = await resumed(id, dir, { instructions: { directories: [promptDir("TAPIR-6")] } }, "new instruction folder");
        try {
          s.data.directories = { created: head(first.text, 80), resumedWithNew: second.reply };
          s.check("instructions.directories at creation is used", has(first.text, "OKAPI-5"), head(first.text, 80));
          s.check("A different instruction folder given to resumeSession replaces the old one", verdict(second.reply, "TAPIR-6"), `reply: ${second.reply}`);
          s.data.update = await attempt("options.update", () => second.session.rpc.options.update({ instructions: { directories: [promptDir("HERON-4")] } }));
          const r = await turn(second.session, second.w, ask);
          s.data.directories.afterUpdate = head(r.text, 80);
          // shape only: the sources hold the text of the machine's instruction files
          const sources = await call("instructions.getSources", () => second.session.rpc.instructions.getSources());
          const sourceList = sources.value?.sources ?? [];
          s.data.directories.sources = sources.ok ? { count: sourceList.length, keys: [...new Set(sourceList.flatMap((x) => Object.keys(x ?? {})))], types: [...new Set(sourceList.map((x) => x?.type ?? x?.kind ?? null))] } : { error: sources.error };
          s.check("options.update({ instructions }) changes the prompt of a live session (no resume)", s.data.update.ok ? verdict(r.text, "HERON-4") : false, s.data.update.error ?? `reply: ${head(r.text, 80)}`);
        } finally {
          await close(second.session);
        }
      });
    },
  },

  {
    id: "permission-wait",
    title: "A permission answered after minutes: through the handler, and through RPC after no-result",
    llm: true,
    migration: true,
    async run(s) {
      const waitMs = Math.max(5, Number(G.opt["permission-wait"]) || 330) * 1000;
      const client = await getClient();
      const shellPrompt = "Run this exact shell command and report its output in one line: node --version";
      console.log(`      waiting ${waitMs / 1000} s before each answer (--permission-wait <s> changes it)`);
      const viaHandler = async () => {
        const { session, w } = await open(client, { cwd: workspace("wait-h"), policy: async () => (await sleep(waitMs), { kind: "approve-once" }) });
        try {
          const r = await turn(session, w, shellPrompt, { timeout: waitMs + G.opt.turnTimeout });
          return { ok: /v?\d+\.\d+/.test(r.text) && w.permissions.some((p) => p.kind === "shell"), reply: head(r.text, 80), ms: r.ms, kinds: w.permissions.map((p) => p.kind), between: sequence(w, Math.max(0, w.events.findIndex((e) => e.type === "permission.requested"))) };
        } catch (e) {
          return { ok: false, error: cleanText(e.message, 300) };
        } finally {
          await session.abort().catch(() => {});
          await close(session);
        }
      };
      const viaRpc = async (name, policy) => {
        const { session, w } = await open(client, { cwd: workspace(name), policy });
        try {
          const from = w.mark();
          await session.send({ prompt: shellPrompt });
          const ev = await w.waitFor((e) => e.type === "permission.requested" || e.type === "session.idle", G.opt.turnTimeout, from);
          if (ev.type === "session.idle") {
            // nothing was asked: the runtime decided by itself
            const done = w.of("tool.execution_complete", from).at(-1)?.data;
            return { ok: false, noRequest: true, reply: head(w.text(from), 120), events: sequence(w, from), tool: done ? { success: done.success, error: sanitize(done.error, { depth: 2, max: 200 }), content: head(done.result?.content, 80) } : null };
          }
          await sleep(3000);
          const early = w.of("permission.completed", from).at(-1)?.data;
          if (early) return { ok: false, decidedAtOnce: sanitize(early, { depth: 3, max: 120 }), reply: head(w.text(from), 80) };
          await sleep(Math.max(0, waitMs - 3000));
          const pending = await attempt("pendingRequests", () => session.rpc.permissions.pendingRequests());
          const answer = await attempt("handlePendingPermissionRequest", () => session.rpc.permissions.handlePendingPermissionRequest({ requestId: ev.data?.requestId, result: { kind: "approve-once" } }));
          const done = await idle(w, from, G.opt.turnTimeout);
          return { ok: answer.ok && answer.result?.success !== false && done && /v?\d+\.\d+/.test(w.text(from)), answer, pendingItems: pending.result?.items?.length ?? pending.error, reply: head(w.text(from), 80) };
        } catch (e) {
          return { ok: false, error: cleanText(e.message, 300) };
        } finally {
          await session.abort().catch(() => {});
          await close(session);
        }
      };
      // the handler answers late; the handler declines and the answer comes by RPC; no handler at all
      // a session that cannot be created must not end the scenario while the other two are still waiting
      const whole = (p) => p.catch((e) => ({ ok: false, error: cleanText(e?.message ?? String(e), 300) }));
      const [handler, rpc, bare] = await Promise.all([whole(viaHandler()), whole(viaRpc("wait-r", () => ({ kind: "no-result" }))), whole(viaRpc("wait-n", null))]);
      s.data.waitSeconds = waitMs / 1000;
      s.data.handler = handler;
      s.data.rpc = rpc;
      s.data.noHandler = bare;
      const rpcNote = (x) => x.error ?? (x.noRequest ? `no permission.requested event, the turn ended by itself; the tool call: ${JSON.stringify(x.tool)}; reply: ${x.reply}` : x.decidedAtOnce ? `the runtime decided at once, without waiting: ${JSON.stringify(x.decidedAtOnce)}; reply: ${x.reply}` : `answer: ${JSON.stringify(x.answer?.result ?? x.answer?.error)}; pending items before it: ${x.pendingItems}; reply: ${x.reply}`);
      s.check(`An approval given by the handler after ${waitMs / 1000} s still runs the command`, handler.ok, handler.error ?? `reply: ${handler.reply}; kinds: ${handler.kinds?.join(", ")}`);
      s.check(`An approval given through RPC after ${waitMs / 1000} s still runs the command (handler returned no-result)`, rpc.ok, rpcNote(rpc));
      s.check(`An approval given through RPC after ${waitMs / 1000} s still runs the command (session without a permission handler)`, bare.ok, rpcNote(bare));
    },
  },

  {
    id: "permission-abort",
    title: "A turn cancelled while a permission request is open (the app's Stop with a card on screen)",
    llm: true,
    migration: true,
    async run(s) {
      const client = await getClient();
      const dir = workspace("perm-abort");
      const shellPrompt = "Run this exact shell command and report its output in one line: node --version";
      const run = async (label, policy, on = client) => {
        const { session, w } = await open(on, { cwd: dir, policy });
        try {
          const from = w.mark();
          await session.send({ prompt: shellPrompt });
          const ev = await w.waitFor("permission.requested", G.opt.turnTimeout, from);
          await sleep(1500);
          const mark = w.mark();
          const abort = await attempt("session.abort", () => session.abort());
          const done = await idle(w, mark, 30_000);
          await sleep(1000);
          const out = {
            abort,
            idle: done,
            after: sequence(w, mark),
            completed: sanitize(w.of("permission.completed", mark).at(-1)?.data, { depth: 3, max: 120 }),
            idleData: sanitize(w.of("session.idle", mark).at(-1)?.data, { depth: 2 }),
            abortData: sanitize(w.of("abort", mark).at(-1)?.data, { depth: 2 }),
            toolComplete: sanitize(w.of("tool.execution_complete", mark).at(-1)?.data, { depth: 3, max: 120 }),
            pendingAfter: await attempt("pendingRequests", () => session.rpc.permissions.pendingRequests()),
            lateAnswer: await attempt("handlePendingPermissionRequest after the abort", () => session.rpc.permissions.handlePendingPermissionRequest({ requestId: ev.data?.requestId, result: { kind: "approve-once" } })),
          };
          const r = await attempt("turn after the abort", () => turn(session, w, "Reply with exactly: AFTER-PERM-ABORT. Do not use any tools."), G.opt.turnTimeout + 20_000);
          out.next = r.ok ? head(r.result.text, 60) : r.error;
          out.nextOk = r.ok && has(r.result.text, "AFTER-PERM-ABORT");
          s.saveEvents(`permission-abort-${label}`, w);
          return out;
        } finally {
          await session.abort().catch(() => {});
          await close(session);
        }
      };
      // (a) the handler is still waiting for the person; (b) the handler declined and the answer was to come by RPC
      const safe = (label, policy, on) => run(label, policy, on).catch((e) => ({ error: cleanText(e?.message ?? String(e), 300) }));
      // a handler that never answers leaves its request open on the connection for good: it gets a connection of its own
      const waiting = await (async () => {
        const own = await getClient("coding-agent", { fresh: true });
        return safe("handler", () => new Promise(() => {}), own).finally(() => stopClient(own, { force: true }));
      })().catch((e) => ({ error: cleanText(e?.message ?? String(e), 300) }));
      const pending = await safe("rpc", () => ({ kind: "no-result" }));
      s.data.handlerWaiting = waiting;
      s.data.rpcPending = pending;
      for (const [name, x] of [["handler still waiting", waiting], ["request left for RPC", pending]]) {
        if (x.error) {
          s.check(`abort() with an open permission request (${name}): the part failed`, false, x.error);
          continue;
        }
        s.check(`abort() with an open permission request ends the turn (${name})`, x.abort.ok && x.idle, x.abort.error ?? `events after the abort: ${x.after.join(", ") || "none"}`);
        s.check(`… what the open request becomes (${name})`, null, `permission.completed: ${JSON.stringify(x.completed ?? null)}; still pending: ${x.pendingAfter.result?.items?.length ?? x.pendingAfter.error}; a late answer: ${JSON.stringify(x.lateAnswer.result ?? x.lateAnswer.error)}; session.idle: ${JSON.stringify(x.idleData ?? null)}`);
        s.check(`… the session works afterwards (${name})`, x.nextOk, String(x.next));
      }
    },
  },

  {
    id: "steering-tools",
    title: "Messages sent during a turn with tool calls: immediate, queue.sendNow, interruptMainTurn with the queue kept",
    llm: true,
    migration: true,
    async run(s) {
      const client = await getClient();
      const users = (w, from) => w.of("user.message", from).map((e) => ({ content: head(e.data?.content, 50), delivery: e.data?.delivery ?? null, source: e.data?.source ?? null }));
      const toolsDoneBefore = (w, from, needle) => {
        const at = w.events.findIndex((e, i) => i >= from && e.type === "user.message" && has(e.data?.content, needle));
        return at < 0 ? null : w.events.slice(from, at).filter((e) => e.type === "tool.execution_complete").length;
      };

      // (a) mode "immediate" while a shell command runs
      await part(s, "(a) mode \"immediate\" while a shell command runs", async () => {
        const { session, w } = await open(client, { cwd: workspace("steer-a") });
        try {
          const from = w.mark();
          await session.send({ prompt: TOOLS_PROMPT });
          await w.waitFor("tool.execution_start", G.opt.turnTimeout, from);
          const steer = await attempt("send immediate", () => session.send({ prompt: "Additional instruction: end your final answer with the word STEERED-9.", mode: "immediate" }));
          await settle(session, w, from, G.opt.turnTimeout * 2);
          const list = users(w, from);
          const mine = list.find((m) => has(m.content, "Additional instruction"));
          s.data.immediate = { steer, userMessages: list, toolCompletesBeforeIt: toolsDoneBefore(w, from, "Additional instruction"), toolCalls: w.of("tool.execution_start", from).length, text: head(w.text(from), 200), assistantTurns: w.of("assistant.turn_start", from).length };
          s.check("send with mode immediate during a turn with tool calls is injected into that turn (delivery: steering)", mine ? (mine.delivery === "steering" ? true : mine.delivery ? false : null) : false, mine ? `delivery: ${mine.delivery}; arrived after ${s.data.immediate.toolCompletesBeforeIt} of ${s.data.immediate.toolCalls} tool calls; the answer ${has(w.text(from), "STEERED-9") ? "has" : "does not have"} STEERED-9` : (steer.error ?? "the message never appeared as user.message"));
          s.saveEvents("steering-immediate", w);
        } finally {
          await session.abort().catch(() => {});
          await close(session);
        }
      });

      // (b) a queued message moved into the running turn with queue.sendNow
      await part(s, "(b) a queued message moved into the running turn with queue.sendNow", async () => {
        const { session, w } = await open(client, { cwd: workspace("steer-b") });
        try {
          const from = w.mark();
          await session.send({ prompt: TOOLS_PROMPT });
          await w.waitFor("tool.execution_start", G.opt.turnTimeout, from);
          const text = "Additional instruction: end your final answer with the word STEERED-7.";
          const messageId = await session.send({ prompt: text, mode: "enqueue" });
          const pending = await call("queue.pendingItems", () => session.rpc.queue.pendingItems());
          const item = (pending.value?.items ?? []).find((x) => x.messageId === messageId) ?? pending.value?.items?.[0];
          const now = item ? await attempt("queue.sendNow", () => session.rpc.queue.sendNow({ id: item.id })) : { ok: false, error: pending.error ?? "the message is not in pendingItems" };
          const afterNow = await attempt("queue.pendingItems", () => session.rpc.queue.pendingItems());
          await settle(session, w, from, G.opt.turnTimeout * 2);
          const list = users(w, from);
          const mine = list.find((m) => has(m.content, "Additional instruction"));
          s.data.sendNow = { item: sanitize(item, { depth: 2, max: 60 }), result: now, pendingAfter: afterNow, userMessages: list, toolCompletesBeforeIt: toolsDoneBefore(w, from, "Additional instruction"), text: head(w.text(from), 200) };
          s.check("queue.sendNow moves a queued message into the running turn", now.ok ? (now.result?.steered === false ? false : now.result?.steered === true && mine?.delivery === "steering" ? true : null) : false, now.error ?? `steered: ${now.result?.steered}; delivery: ${mine?.delivery ?? "never delivered"}; arrived after ${s.data.sendNow.toolCompletesBeforeIt} tool calls`);
          s.saveEvents("steering-sendnow", w);
        } finally {
          await session.abort().catch(() => {});
          await close(session);
        }
      });

      // (c) what the app does today when a message is sent mid-turn: stop the running turn, run the new message
      await part(s, "(c) what the app does today when a message is sent mid-turn", async () => {
        const { session, w } = await open(client, { cwd: workspace("steer-c") });
        try {
          const from = w.mark();
          await session.send({ prompt: LONG_PROMPT });
          await started(w, from);
          await session.send({ prompt: "Reply with exactly: NEXT-TURN. Do not use any tools.", mode: "enqueue" });
          const mark = w.mark();
          const t0 = Date.now();
          const interrupt = await attempt("interruptMainTurn", () => session.rpc.interruptMainTurn({ flushQueued: true }));
          const next = await w.waitFor((e) => e.type === "assistant.message" && has(e.data?.content, "NEXT-TURN"), G.opt.turnTimeout, mark).catch(() => null);
          const answeredMs = next ? next.at - t0 : null;
          await settle(session, w, mark);
          const text = w.text(from);
          s.data.interrupt = {
            result: interrupt,
            answeredAfterMs: answeredMs,
            after: sequence(w, mark),
            idle: w.of("session.idle", mark).map((e) => sanitize(e.data, { depth: 2 })),
            abort: w.of("abort", mark).map((e) => sanitize(e.data, { depth: 2 })),
            userMessages: users(w, from),
            countingFinished: /\b250\b/.test(text),
          };
          s.check("interruptMainTurn({ flushQueued: true }) stops the running turn and runs the queued message as the next turn", interrupt.ok && interrupt.result?.interrupted === false ? null : interrupt.ok && Boolean(next) && !s.data.interrupt.countingFinished, interrupt.error ?? `interrupted: ${interrupt.result?.interrupted}; NEXT-TURN ${next ? `after ${answeredMs} ms` : "never answered"}; counting ${s.data.interrupt.countingFinished ? "finished" : "stopped"}`);
          s.check("… events between the interrupt and the next turn", null, s.data.interrupt.after.join(", ") || "none");
          s.saveEvents("steering-interrupt", w);
        } finally {
          await session.abort().catch(() => {});
          await close(session);
        }
      });
    },
  },

  {
    id: "cut-positions",
    title: "Fork and cut at the app's three positions (before a message, before its reply, after its reply), also after a compaction",
    llm: true,
    migration: true,
    async run(s) {
      const client = await getClient();
      const dir = workspace("cut");
      const CODES = ["ALPHA-1", "BRAVO-2", "CHARLIE-3", "DELTA-4"];
      const summary = (events) => ({
        events: events.length,
        users: CODES.filter((c) => events.some((e) => e.type === "user.message" && has(e.data?.content, c))),
        replies: [1, 2, 3, 4].filter((n) => events.some((e) => e.type === "assistant.message" && has(e.data?.content, `STORED-${n}`))),
        toolStarts: events.filter((e) => e.type === "tool.execution_start").length,
        toolCompletes: events.filter((e) => e.type === "tool.execution_complete").length,
        compactions: events.filter((e) => e.type === "session.compaction_complete").length,
        last: events.slice(-3).map((e) => e.type),
      });
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      /** Opens a copy of `sourceId` (cut at `toEventId` when given), runs `fn(copy, events)`, closes it. */
      const withFork = async (sourceId, toEventId, fn) => {
        const f = await client.rpc.sessions.fork({ sessionId: sourceId, ...(toEventId ? { toEventId } : {}), name: "sdk-probe cut" });
        G.sessions.add(f.sessionId);
        const wf = watcher();
        const copy = await withTimeout(client.resumeSession(f.sessionId, resumeOptions(wf, { cwd: dir })), 90_000, "resumeSession (copy)");
        try {
          return await fn(copy, await copy.getEvents(), wf);
        } finally {
          await close(copy);
        }
      };
      const { session, w } = await open(client, { cwd: dir });
      const id = session.sessionId;
      try {
        await turn(session, w, "Remember the code word ALPHA-1. Reply with exactly: STORED-1. Do not use any tools.");
        await turn(session, w, "Run this exact shell command: node --version. Then remember the code word BRAVO-2 and reply with exactly: STORED-2.");
        await turn(session, w, `Remember the code word CHARLIE-3. Reply with exactly: STORED-3. Do not use any tools. The block below is filler data for a context-size test: do not analyse it.\n<filler>\n${filler(24_000, 3)}\n</filler>`); // something to compact
        const events = await session.getEvents();
        const users = events.filter((e) => e.type === "user.message" && CODES.some((c) => has(e.data?.content, c)));
        if (users.length < 3) throw new Error(`expected 3 user messages in the history, found ${users.length}`);
        const at = events.indexOf(users[1]);
        // getEvents() of a live session also returns events that are not stored (first real run: system.message); a cut
        // position must be a stored event, and a copy of the session holds exactly the stored ones
        const stored = await withFork(id, null, async (_copy, list) => new Set(list.map((e) => e.id)));
        const live = events[at + 1];
        const firstStored = events.slice(at + 1).find((e) => stored.has(e.id));
        if (!firstStored) throw new Error("no stored event after the second user message");
        const cuts = { beforeUser: users[1], beforeReply: firstStored, afterReply: users[2] };
        const lost = events.filter((e) => !stored.has(e.id));
        s.data.notStored = { count: lost.length, of: events.length, types: [...new Set(lost.map((e) => e.type))], firstAfterUser: live?.type ?? null, firstStoredAfterUser: firstStored.type };
        s.check("Events of a live session that are not stored (their ids cannot be a cut position)", null, `${lost.length} of ${events.length}: ${s.data.notStored.types.join(", ") || "none"}; the first event after a user message is ${live?.type}, the first stored one is ${firstStored.type}`);
        if (live && !stored.has(live.id)) {
          const r = await call("fork at an event that is not stored", () => client.rpc.sessions.fork({ sessionId: id, toEventId: live.id, name: "sdk-probe cut" }));
          if (r.ok) G.sessions.add(r.value.sessionId);
          s.data.notStored.fork = r.ok ? "accepted" : r.error;
          s.check(`Fork with toEventId of an event that is not stored (${live.type})`, null, r.ok ? "accepted" : `refused: ${head(r.error, 160)}`);
        }
        const want = {
          beforeUser: { users: ["ALPHA-1"], replies: [1] },
          beforeReply: { users: ["ALPHA-1", "BRAVO-2"], replies: [1] },
          afterReply: { users: ["ALPHA-1", "BRAVO-2"], replies: [1, 2] },
        };
        s.data.source = { ...summary(events), cutEventTypes: Object.fromEntries(Object.entries(cuts).map(([k, e]) => [k, e?.type ?? null])), turnTypes: events.slice(at, events.indexOf(users[2])).map((e) => e.type) };
        s.data.fork = {};
        s.data.truncate = {};
        for (const [name, event] of Object.entries(cuts)) {
          const exp = want[name];
          // fork at the event
          try {
            const got = await withFork(id, event.id, async (_copy, list) => summary(list));
            s.data.fork[name] = got;
            s.check(`Fork with toEventId = ${name} (${event.type})`, same(got.users, exp.users) && same(got.replies, exp.replies), `user messages: ${got.users.join(", ") || "none"}; replies: ${got.replies.join(", ") || "none"}; tool starts/completes: ${got.toolStarts}/${got.toolCompletes}; ends with: ${got.last.join(", ")}`);
          } catch (e) {
            s.data.fork[name] = { error: errorInfo(e) };
            s.check(`Fork with toEventId = ${name} (${event.type})`, false, cleanText(e.message, 200));
          }
          // cut a full copy at the same position, by the same event id
          try {
            const got = await withFork(id, null, async (copy, list) => {
              const idsKept = list.some((e) => e.id === event.id);
              if (!idsKept) throw new Error(`the copy has no event with the id of the cut position (${event.type})`);
              const res = await attempt("history.truncate", () => copy.rpc.history.truncate({ eventId: event.id }));
              return { idsKept, result: res, ...summary(await copy.getEvents()) };
            });
            s.data.truncate[name] = got;
            s.check(`history.truncate with eventId = ${name} (${event.type})`, got.result.ok && same(got.users, exp.users) && same(got.replies, exp.replies), got.result.error ?? `removed ${got.result.result?.eventsRemoved} events; user messages: ${got.users.join(", ") || "none"}; replies: ${got.replies.join(", ") || "none"}; ends with: ${got.last.join(", ")}`);
          } catch (e) {
            s.data.truncate[name] = { error: errorInfo(e) };
            s.check(`history.truncate with eventId = ${name} (${event.type})`, false, cleanText(e.message, 200));
          }
        }
        s.check("A full copy keeps the event ids of its source", null, String(s.data.truncate.beforeUser?.idsKept ?? "unknown"));
        const points = await call("history.listRewindPoints", () => session.rpc.history.listRewindPoints());
        s.data.rewindPoints = points.ok ? { count: points.value?.points?.length ?? 0, matchUserMessages: (points.value?.points ?? []).map((p) => users.some((u) => u.id === p.eventId)), unavailableReason: points.value?.unavailableReason ?? null } : { error: points.error };
        s.check("history.listRewindPoints lists the user messages by event id", points.ok ? s.data.rewindPoints.count >= 3 && s.data.rewindPoints.matchUserMessages.every(Boolean) : false, JSON.stringify(s.data.rewindPoints));

        // after a compaction: is the old history still there, and can a copy still be cut inside it
        s.data.compact = await attempt("history.compact", () => session.rpc.history.compact({ trigger: "manual" }), 300_000);
        const compacted = s.data.compact.ok && s.data.compact.result?.success === true; // without it the checks below prove nothing
        await turn(session, w, "Remember the code word DELTA-4. Reply with exactly: STORED-4. Do not use any tools.");
        const later = await session.getEvents();
        const fourth = later.find((e) => e.type === "user.message" && has(e.data?.content, "DELTA-4"));
        s.data.afterCompaction = { ...summary(later), oldIdsStillListed: later.some((e) => e.id === users[1].id) };
        s.check("getEvents() after a compaction still returns the messages from before it", compacted ? s.data.afterCompaction.users.length === 4 : null, `user messages: ${s.data.afterCompaction.users.join(", ")}; compaction events: ${s.data.afterCompaction.compactions}; compact: ${s.data.compact.ok ? `success ${s.data.compact.result?.success}` : s.data.compact.error}`);
        const inside = await call("fork inside the compacted part", () => withFork(id, users[1].id, async (copy, list, wf) => ({ ...summary(list), reply: head((await turn(copy, wf, "List every code word I asked you to remember so far, comma separated, nothing else. Do not use any tools.")).text, 100) })), G.opt.turnTimeout + 120_000);
        s.data.forkInsideCompacted = inside.ok ? inside.value : { error: inside.error };
        s.check("Fork at a message from before the compaction", !compacted ? null : inside.ok ? has(inside.value.reply, "ALPHA-1") && !has(inside.value.reply, "BRAVO-2") && !has(inside.value.reply, "DELTA-4") : false, inside.ok ? `user messages in the copy: ${inside.value.users.join(", ") || "none"}; the copy remembers: ${inside.value.reply}` : inside.error);
        if (fourth) {
          const atFourth = await call("fork after the compaction", () => withFork(id, fourth.id, async (_copy, list) => summary(list)), 120_000);
          s.data.forkAfterCompaction = atFourth.ok ? atFourth.value : { error: atFourth.error };
          s.check("Fork at a message after the compaction", !compacted ? null : atFourth.ok ? !atFourth.value.users.includes("DELTA-4") && atFourth.value.compactions > 0 : false, atFourth.ok ? `user messages: ${atFourth.value.users.join(", ")}; compaction events: ${atFourth.value.compactions}` : atFourth.error);
        }
        const cutInside = await call("truncate inside the compacted part", () => withFork(id, null, async (copy, list) => {
          const target = list.find((e) => e.id === users[1].id)?.id ?? list.find((e) => e.type === "user.message" && has(e.data?.content, "BRAVO-2"))?.id;
          const res = await attempt("history.truncate", () => copy.rpc.history.truncate({ eventId: target }));
          return { result: res, ...summary(await copy.getEvents()) };
        }), 120_000);
        s.data.truncateInsideCompacted = cutInside.ok ? cutInside.value : { error: cutInside.error };
        s.check("history.truncate at a message from before the compaction", null, cutInside.ok ? (cutInside.value.result.ok ? `removed ${cutInside.value.result.result?.eventsRemoved} events; user messages left: ${cutInside.value.users.join(", ") || "none"}; compaction events left: ${cutInside.value.compactions}` : cutInside.value.result.error) : cutInside.error);
        s.saveEvents("cut-positions", w);
      } finally {
        await close(session);
      }
    },
  },

  {
    id: "compact",
    title: "Compaction on request through history.compact (today: a /compact prompt, confirmed by the word Compacted)",
    llm: true,
    migration: true,
    async run(s) {
      const client = await getClient();
      const { session, w } = await open(client, { cwd: workspace("compact") });
      const tokens = (from = 0) => w.of("session.usage_info", from).at(-1)?.data?.currentTokens ?? null;
      try {
        await turn(session, w, "Remember the code word PLUM-3. Reply with exactly: STORED. Do not use any tools.");
        await turn(session, w, `The block below is filler data for a context-size test. Do not analyse it and do not use any tools. Reply with exactly: FILLED.\n<filler>\n${filler(24_000, 1)}\n</filler>`);
        const before = tokens();
        const mark = w.mark();
        const t0 = Date.now();
        const res = await call("history.compact", () => session.rpc.history.compact({ trigger: "manual", customInstructions: "Keep every code word the user asked to remember." }), 300_000);
        await sleep(1500);
        const done = w.of("session.compaction_complete", mark).at(-1)?.data;
        s.data.compact = {
          ms: Date.now() - t0,
          result: res.ok ? { success: res.value?.success, tokensRemoved: res.value?.tokensRemoved, messagesRemoved: res.value?.messagesRemoved, summaryLength: String(res.value?.summaryContent ?? "").length, keys: Object.keys(res.value ?? {}) } : { error: res.error },
          events: sequence(w, mark),
          start: sanitize(w.of("session.compaction_start", mark).at(-1)?.data, { depth: 2, max: 60 }),
          complete: sanitize({ ...done, summaryContent: done?.summaryContent ? `[${String(done.summaryContent).length} characters]` : undefined }, { depth: 2, max: 60 }),
          tokensBefore: before,
          tokensAfter: tokens(mark),
          usage: w.of("assistant.usage", mark).map((e) => ({ model: e.data?.model, inputTokens: e.data?.inputTokens, cost: e.data?.cost, initiator: e.data?.initiator })),
        };
        s.check("history.compact compacts the conversation and reports it in its result", res.ok && res.value?.success === true, res.ok ? `success: ${res.value?.success}; tokens removed: ${res.value?.tokensRemoved}; messages removed: ${res.value?.messagesRemoved}; ${s.data.compact.ms} ms; context ${before} -> ${s.data.compact.tokensAfter ?? "no usage_info yet"}` : res.error);
        s.check("… events of the compaction", null, s.data.compact.events.join(", ") || "none");
        const r = await turn(session, w, "What code word did I ask you to remember? Reply with the code word only. Do not use any tools.");
        s.data.afterReply = head(r.text, 60);
        s.data.tokensAfterTurn = tokens(r.from);
        s.check("The session keeps its context after the compaction", has(r.text, "PLUM-3"), `reply: ${head(r.text, 60)}; context after the turn: ${s.data.tokensAfterTurn}`);
        // during a running turn: the keeper may want to compact while the user's turn is still going
        const from = w.mark();
        await session.send({ prompt: LONG_PROMPT });
        await started(w, from);
        const busy = await call("history.compact during a turn", () => session.rpc.history.compact({ trigger: "manual" }), 180_000);
        s.data.duringTurn = busy.ok ? { success: busy.value?.success, tokensRemoved: busy.value?.tokensRemoved, ms: busy.ms } : { error: busy.error, ms: busy.ms };
        s.check("history.compact while a turn is running", null, busy.ok ? `answered after ${busy.ms} ms with success: ${busy.value?.success}` : `refused: ${busy.error}`);
        await session.abort().catch(() => {});
        await idle(w, from, 30_000);
        s.saveEvents("compact", w);
      } finally {
        await session.abort().catch(() => {});
        await close(session);
      }
    },
  },

  {
    id: "slash-commands",
    title: "Slash commands: the list for the popup, commands.invoke, commands.enqueue, and a prompt that starts with /",
    llm: true,
    migration: true,
    async run(s) {
      const client = await getClient();
      // the list, in the repository under test: skills and prompt files of the company show up here
      await part(s, "the list, in the repository under test", async () => {
        const { session, w } = await open(client, { cwd: G.cwd, policy: "read-only", extra: discovery });
        try {
          await sleep(1500);
          const all = await call("commands.list", () => session.rpc.commands.list({ includeBuiltins: true, includeSkills: true, includeClientCommands: true }));
          const plain = await call("commands.list (no options)", () => session.rpc.commands.list());
          const global = await call("client.rpc.commands.list", () => client.rpc.commands.list());
          const list = all.value?.commands ?? [];
          const byKind = {};
          for (const c of list) (byKind[c.kind ?? "?"] ??= []).push(c.name);
          s.data.list = {
            error: all.error,
            count: list.length,
            byKind: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, { count: v.length, names: v.slice(0, 80) }])),
            keys: [...new Set(list.flatMap((c) => Object.keys(c)))],
            sample: Object.fromEntries(Object.keys(byKind).map((k) => [k, ((c) => ({ keys: Object.keys(c), inputKeys: Object.keys(c.input ?? {}), aliases: (c.aliases ?? []).length }))(list.find((c) => c.kind === k))])),
            allowedDuringTurn: list.filter((c) => c.allowDuringAgentExecution).map((c) => c.name).slice(0, 80),
            withoutOptions: plain.ok ? (plain.value?.commands ?? []).length : plain.error,
            clientLevel: global.ok ? (global.value?.commands ?? []).length : global.error,
            changedEvents: w.of("commands.changed").map((e) => (e.data?.commands ?? []).length),
          };
          s.check("commands.list returns the commands for the popup", all.ok && list.length > 0, all.error ?? Object.entries(byKind).map(([k, v]) => `${k}: ${v.length}`).join(", "));
          s.check("… commands.changed event (what ACP sent as available_commands_update)", null, s.data.list.changedEvents.length ? `${s.data.list.changedEvents.length} events, ${s.data.list.changedEvents.at(-1)} commands in the last` : "no event; the list must be read with commands.list");
          const names = String(G.opt.invoke ?? "").split(",").map((x) => x.trim().replace(/^\//, "")).filter(Boolean);
          s.data.invoked = {};
          for (const name of names) {
            const res = await call(`commands.invoke ${name}`, () => session.rpc.commands.invoke({ name }), 60_000);
            s.data.invoked[name] = res.ok ? { kind: res.value?.kind, keys: Object.keys(res.value ?? {}), promptLength: String(res.value?.prompt ?? "").length, textLength: String(res.value?.text ?? res.value?.message ?? "").length } : { error: res.error };
            s.check(`commands.invoke /${name} (asked with --invoke)`, null, res.ok ? `kind: ${res.value?.kind}; fields: ${Object.keys(res.value ?? {}).join(", ")}` : res.error);
          }
        } finally {
          await close(session);
        }
      });
      const prepared = async (name) => {
        const { session, w } = await open(client, { cwd: workspace(name) });
        await turn(session, w, "Remember the code word SLASH-1. Reply with exactly: STORED. Do not use any tools.").catch(async (e) => {
          await close(session);
          throw e;
        });
        return { session, w };
      };
      const compaction = async (w, from) => {
        let done = await w.waitFor((e) => e.type === "session.compaction_complete" || e.type === "session.idle", 180_000, from).catch(() => null);
        if (done?.type === "session.idle") {
          // an idle may come before a queued command runs: give a compaction a minute to show up
          done = await w.waitFor("session.compaction_complete", 60_000, from).catch(() => null);
        }
        return { happened: Boolean(done), success: done?.data?.success ?? null, events: sequence(w, from) };
      };
      // (a) commands.invoke
      await part(s, "(a) commands.invoke", async () => {
        const { session, w } = await prepared("slash-invoke");
        try {
          const from = w.mark();
          const res = await call("commands.invoke compact", () => session.rpc.commands.invoke({ name: "compact" }), 240_000);
          const seen = res.ok ? await compaction(w, from) : null;
          s.data.invoke = res.ok ? { kind: res.value?.kind, keys: Object.keys(res.value ?? {}), message: head(res.value?.message ?? res.value?.text, 160), ...seen } : { error: res.error };
          s.check("commands.invoke runs /compact", res.ok ? seen.happened : false, res.ok ? `result kind: ${res.value?.kind}; compaction ${seen.happened ? `completed (success ${seen.success})` : "not seen within 180 s"}; events: ${seen.events.join(", ")}` : res.error);
          s.saveEvents("slash-commands", w);
        } finally {
          await session.abort().catch(() => {});
          await close(session);
        }
      });
      // (b) commands.enqueue, on a session of its own (right after a compaction there may be nothing left to compact)
      await part(s, "(b) commands.enqueue", async () => {
        const { session, w } = await prepared("slash-enqueue");
        try {
          const from = w.mark();
          const queued = await call("commands.enqueue /compact", () => session.rpc.commands.enqueue({ command: "/compact" }), 60_000);
          const pending = queued.ok ? await attempt("queue.pendingItems", () => session.rpc.queue.pendingItems()) : null;
          const seen = queued.ok ? await compaction(w, from) : null;
          s.data.enqueue = queued.ok ? { result: sanitize(queued.value), pendingRightAfter: pending, commandEvents: w.events.slice(from).filter((e) => /^command\./.test(e.type ?? "")).map((e) => ({ type: e.type, data: sanitize(e.data, { depth: 2, max: 80 }) })), ...seen } : { error: queued.error };
          s.check("commands.enqueue runs /compact", queued.ok ? seen.happened : false, queued.ok ? `queued: ${queued.value?.queued}; compaction ${seen.happened ? `completed (success ${seen.success})` : "did not happen"}; events: ${seen.events.join(", ")}` : queued.error);
          s.saveEvents("slash-enqueue", w);
        } finally {
          await session.abort().catch(() => {});
          await close(session);
        }
      });
      // (c) the way the app does it today: the command as the text of a prompt
      await part(s, "(c) the way the app does it today", async () => {
        const { session, w } = await prepared("slash-prompt");
        try {
          const from = w.mark();
          await session.send({ prompt: "/compact" });
          const first = await w.waitFor((e) => ["session.compaction_start", "session.compaction_complete", "assistant.message", "command.execute"].includes(e.type), G.opt.turnTimeout, from).catch(() => null);
          await w.waitFor((e) => e.type === "session.idle" || e.type === "session.compaction_complete", 180_000, from).catch(() => null);
          await quiet(session, 30_000);
          s.data.asPrompt = { firstEvent: first?.type ?? null, events: sequence(w, from), userMessages: w.of("user.message", from).map((e) => head(e.data?.content, 40)), reply: head(w.text(from), 120), compactions: w.of("session.compaction_complete", from).length };
          s.check("A prompt with the text /compact", null, s.data.asPrompt.compactions > 0 ? `ran the command (events: ${s.data.asPrompt.events.join(", ")})` : `did not compact; it was ${s.data.asPrompt.userMessages.length ? "sent to the model as text" : "not recorded as a user message"}; reply: ${s.data.asPrompt.reply}`);
        } finally {
          await session.abort().catch(() => {});
          await close(session);
        }
      });
    },
  },

  {
    id: "plan-mode",
    title: "Plan mode: where the plan and the to-do list are, and the request to leave plan mode",
    llm: true,
    migration: true,
    async run(s) {
      const client = await getClient();
      const planPrompt = "Plan how to create a file hello.txt that contains the word hi, in three steps. Write the plan and a to-do list with your planning tools. Then ask to leave plan mode so that you can implement the plan.";
      const state = async (session, w, from, dir) => {
        const plan = await call("plan.read", () => session.rpc.plan.read());
        return {
          plan: plan.ok ? { exists: plan.value?.exists, file: plan.value?.path ? path.basename(plan.value.path) : null, insideSessionState: plan.value?.path ? path.resolve(plan.value.path).toLowerCase().startsWith(path.join(G.copilotHome, "session-state").toLowerCase()) : null, length: String(plan.value?.content ?? "").length, head: head(plan.value?.content, 200) } : { error: plan.error },
          todos: await attempt("plan.readSqlTodos", () => session.rpc.plan.readSqlTodos()),
          mode: await attempt("mode.get", () => session.rpc.mode.get()),
          events: sequence(w, from),
          planChanged: w.of("session.plan_changed", from).map((e) => e.data?.operation),
          todosChanged: w.of("session.todos_changed", from).length,
          modeChanged: w.of("session.mode_changed", from).map((e) => sanitize(e.data, { depth: 2 })),
          exitRequested: w.of("exit_plan_mode.requested", from).map((e) => ({ keys: Object.keys(e.data ?? {}), actions: e.data?.actions, recommendedAction: e.data?.recommendedAction, summary: head(e.data?.summary, 120), planLength: String(e.data?.planContent ?? "").length })),
          exitCompleted: w.of("exit_plan_mode.completed", from).map((e) => sanitize(e.data, { depth: 2, max: 80 })),
          tools: [...new Set(w.of("tool.execution_start", from).map((e) => e.data?.toolName))],
          fileCreated: fs.existsSync(path.join(dir, "hello.txt")),
        };
      };
      // (a) with a handler that refuses
      await part(s, "(a) with a handler that refuses", async () => {
        const dir = workspace("plan-a");
        const asked = [];
        const { session, w } = await open(client, { cwd: dir, extra: { interaction: { onExitPlanModeRequest: async (request) => (asked.push({ keys: Object.keys(request ?? {}), actions: request?.actions, recommendedAction: request?.recommendedAction }), { approved: false, feedback: "Not approved by the probe. Do not implement anything; reply with exactly: PLAN-KEPT." }) } } });
        try {
          const from = w.mark();
          s.data.setMode = await attempt("mode.set plan", () => session.rpc.mode.set({ mode: "plan" }));
          const r = await attempt("plan turn", () => turn(session, w, planPrompt, { timeout: G.opt.turnTimeout * 2 }), G.opt.turnTimeout * 2 + 20_000);
          s.data.withHandler = { reply: r.ok ? head(r.result.text, 120) : r.error, handlerCalls: asked, ...(await state(session, w, from, dir)) };
          const x = s.data.withHandler;
          s.check("mode.set switches the session to plan mode", s.data.setMode.ok, s.data.setMode.error ?? `status: ${s.data.setMode.result?.status}; mode.get: ${JSON.stringify(x.mode.result ?? x.mode.error)}`);
          s.check("The plan can be read with plan.read", x.plan.exists === true, x.plan.error ?? `exists: ${x.plan.exists}; file: ${x.plan.file}; inside session-state: ${x.plan.insideSessionState}; ${x.plan.length} characters; session.plan_changed: ${x.planChanged.join(", ") || "none"}`);
          s.check("The to-do list (plan.readSqlTodos, session.todos_changed)", null, `${x.todos.ok ? JSON.stringify(x.todos.result).slice(0, 220) : x.todos.error}; session.todos_changed events: ${x.todosChanged}; tools used: ${x.tools.join(", ")}`);
          s.check("The request to leave plan mode reaches onExitPlanModeRequest", asked.length > 0 ? true : x.exitRequested.length ? false : null, asked.length ? `actions: ${JSON.stringify(asked[0].actions)}; recommended: ${asked[0].recommendedAction}; fields: ${asked[0].keys.join(", ")}` : `no request; reply: ${x.reply}`);
          s.check("A refusal keeps the session in plan mode and nothing is implemented", asked.length ? !x.fileCreated : null, `hello.txt created: ${x.fileCreated}; mode after: ${JSON.stringify(x.mode.result ?? x.mode.error)}; reply: ${x.reply}`);
          s.saveEvents("plan-mode", w);
        } finally {
          await session.abort().catch(() => {});
          await close(session);
        }
      });
      // (b) without a handler: is the request an event to answer by RPC, or is it decided for us
      await part(s, "(b) without a handler", async () => {
        const dir = workspace("plan-b");
        const { session, w } = await open(client, { cwd: dir });
        try {
          await session.rpc.mode.set({ mode: "plan" });
          const from = w.mark();
          await session.send({ prompt: planPrompt });
          const ev = await w.waitFor((e) => e.type === "exit_plan_mode.requested" || e.type === "session.idle", G.opt.turnTimeout * 2, from).catch(() => null);
          let answer = null;
          if (ev?.type === "exit_plan_mode.requested") {
            await sleep(1500);
            answer = await attempt("ui.handlePendingExitPlanMode", () => session.rpc.ui.handlePendingExitPlanMode({ requestId: ev.data?.requestId, response: { approved: true, selectedAction: "interactive" } }));
            if (!answer.ok) await session.abort().catch(() => {}); // nothing will answer the open request now
          }
          await settle(session, w, from, G.opt.turnTimeout * 2);
          s.data.withoutHandler = { firstEvent: ev?.type ?? null, answer, ...(await state(session, w, from, dir)) };
          const x = s.data.withoutHandler;
          s.check("Without a handler the request to leave plan mode", null, ev?.type === "exit_plan_mode.requested" ? `is an event left open; answered through RPC: ${JSON.stringify(answer?.result ?? answer?.error)}; mode after: ${JSON.stringify(x.mode.result ?? x.mode.error)}; hello.txt created: ${x.fileCreated}` : `never arrived as an event (first: ${ev?.type ?? "timeout"}); exit_plan_mode.completed: ${JSON.stringify(x.exitCompleted)}; mode after: ${JSON.stringify(x.mode.result ?? x.mode.error)}`);
        } finally {
          await session.abort().catch(() => {});
          await close(session);
        }
      });
      // (c) without a handler and without an answer: does the turn wait, and what a Stop does to it
      await part(s, "(c) without a handler and without an answer", async () => {
        const dir = workspace("plan-c");
        const { session, w } = await open(client, { cwd: dir });
        try {
          await session.rpc.mode.set({ mode: "plan" });
          const from = w.mark();
          await session.send({ prompt: planPrompt });
          const ev = await w.waitFor((e) => e.type === "exit_plan_mode.requested" || e.type === "session.idle", G.opt.turnTimeout * 2, from).catch(() => null);
          if (ev?.type !== "exit_plan_mode.requested") {
            s.data.unanswered = { firstEvent: ev?.type ?? null };
            s.check("A request to leave plan mode that nobody answers", null, `there was no open request to leave unanswered (first: ${ev?.type ?? "timeout"})`);
          } else {
            const mark = w.mark();
            const moved = await w.waitFor((e) => e.type === "session.idle" || e.type === "exit_plan_mode.completed", 45_000, mark).catch(() => null);
            const stop = w.mark();
            const abort = moved?.type === "session.idle" ? null : await attempt("session.abort", () => session.abort());
            const ended = moved?.type === "session.idle" ? true : await idle(w, stop, 30_000);
            await sleep(1000);
            s.data.unanswered = { within45s: moved?.type ?? "still waiting", abort, endedAfterAbort: ended, afterAbort: sequence(w, stop), ...(await state(session, w, from, dir)) };
            const x = s.data.unanswered;
            s.check("A request to leave plan mode that nobody answers", null, `within 45 s: ${x.within45s}; abort(): ${abort ? (abort.ok ? "accepted" : abort.error) : "not needed"}; turn ended: ${ended}; events after the abort: ${x.afterAbort.join(", ") || "none"}; exit_plan_mode.completed: ${JSON.stringify(x.exitCompleted)}; mode after: ${JSON.stringify(x.mode.result ?? x.mode.error)}`);
          }
        } finally {
          await session.abort().catch(() => {});
          await close(session);
        }
      });
    },
  },

  {
    id: "attachments-limits",
    title: "Attachments at the edges: an image for a model without vision, an image of several megabytes",
    llm: true,
    migration: true,
    async run(s) {
      const client = await getClient();
      const image = (buffer, name) => ({ type: "blob", data: buffer.toString("base64"), mimeType: "image/png", displayName: name });
      const models = await client.listModels().catch(() => []);
      const blind = (Array.isArray(models) ? models : []).filter((m) => m?.capabilities?.supports?.vision === false && !/^(auto|fusion)$/i.test(m.id ?? ""));
      s.data.modelsWithoutVision = blind.map((m) => m.id);
      s.data.visionLimits = (Array.isArray(models) ? models : []).filter((m) => m?.capabilities?.limits?.vision).slice(0, 60).map((m) => ({ id: m.id, vision: sanitize(m.capabilities.limits.vision, { depth: 2, max: 60 }) }));
      s.check("Image limits the models declare (capabilities.limits.vision)", null, s.data.visionLimits.length ? `${s.data.visionLimits.length} models, for example ${JSON.stringify(s.data.visionLimits[0])}` : "none declared");
      if (blind.length) {
        const { session, w } = await open(client, { cwd: workspace("attach-blind"), extra: { model: blind[0].id } });
        try {
          const r = await attempt("image for a model without vision", () => turn(session, w, { prompt: "What is the dominant colour of the attached image? Answer with one word, or NO-IMAGE if you cannot see an image. Do not use any tools.", attachments: [image(solidPng(32, [220, 20, 20]), "probe.png")] }), G.opt.turnTimeout + 20_000);
          s.data.blind = { model: blind[0].id, ...(r.ok ? { reply: head(r.result.text, 120) } : { error: r.error }), errors: w.of("session.error").map((e) => sanitize(e.data, { depth: 2, max: 160 })), warnings: w.of("session.warning").map((e) => sanitize(e.data, { depth: 2, max: 160 })) };
          s.check(`An image sent to a model without vision (${blind[0].id})`, null, r.ok ? `answered: ${head(r.result.text, 80)}; session.error events: ${s.data.blind.errors.length}; warnings: ${s.data.blind.warnings.length}` : `failed: ${r.error}`);
        } finally {
          await session.abort().catch(() => {});
          await close(session);
        }
      } else {
        s.check("An image sent to a model without vision", null, "every model of this account reports vision support (or the list has no such field)");
      }
      // a big image on its own runtime: a refused message must not break the connection the other scenarios use
      const own = await getClient("coding-agent", { fresh: true });
      try {
        for (const size of [900, 1700]) {
          const png = noisePng(size);
          const mb = (png.length / 1048576).toFixed(1);
          const { session, w } = await open(own, { cwd: workspace("attach-big") });
          try {
            const r = await attempt(`image of ${mb} MB`, () => turn(session, w, { prompt: "An image is attached. Reply with exactly: BIG-OK. Do not use any tools.", attachments: [image(png, `noise-${size}.png`)] }), G.opt.turnTimeout + 60_000);
            s.data[`image${size}`] = { megabytes: Number(mb), ...(r.ok ? { reply: head(r.result.text, 80) } : { error: r.error }), errors: w.of("session.error").map((e) => sanitize(e.data, { depth: 2, max: 160 })), inputTokens: w.of("assistant.usage").at(-1)?.data?.inputTokens ?? null };
            s.check(`An image of ${mb} MB (${size} x ${size} pixels of noise)`, null, r.ok ? `answered: ${head(r.result.text, 40)}; input tokens: ${s.data[`image${size}`].inputTokens}` : `failed: ${r.error}`);
          } finally {
            await session.abort().catch(() => {});
            await close(session);
          }
        }
      } finally {
        await stopClient(own);
      }
    },
  },

  {
    id: "runtime-death",
    title: "The runtime started as the app starts it (headless, TCP, token) dies with two sessions connected",
    migration: true,
    async run(s) {
      const dirs = [workspace("death-a"), workspace("death-b")];
      const rt = await headlessRuntime();
      const lifecycle = [];
      const ids = [];
      try {
        try {
          rt.client.onLifecycle?.((e) => lifecycle.push({ at: Date.now(), type: e?.type }));
        } catch {}
        const a = await open(rt.client, { cwd: dirs[0], extra: { name: "sdk-probe death a" } });
        const b = await open(rt.client, { cwd: dirs[1], extra: { name: "sdk-probe death b" } });
        ids.push(a.session.sessionId, b.session.sessionId);
        s.check("Sessions work on a runtime started with --headless --port 0 and a connection token (the app's way)", (await attempt("name.get", () => a.session.rpc.name.get())).ok && ids[0] !== ids[1], `port ${rt.port}; two sessions created`);
        const marks = [a.w.mark(), b.w.mark()];
        const killedAt = Date.now();
        await rt.kill();
        await sleep(3000);
        const rpc = await call("session rpc after the kill", () => a.session.rpc.model.getCurrent(), 15_000);
        const status = await call("client.getStatus after the kill", () => rt.client.getStatus(), 15_000);
        const ping = await call("client.ping after the kill", () => rt.client.ping("probe"), 15_000);
        const create = await call("createSession after the kill", () => rt.client.createSession({ workingDirectory: dirs[0], permissions: { onRequest: () => ({ kind: "reject" }) } }), 15_000);
        s.data.afterKill = {
          processExit: rt.exited() ? { code: rt.exited().code, signal: rt.exited().signal, afterMs: rt.exited().at - killedAt } : null,
          sessionEvents: [sequence(a.w, marks[0]), sequence(b.w, marks[1])],
          shutdown: sanitize(a.w.of("session.shutdown", marks[0]).at(-1)?.data, { depth: 2, max: 80 }),
          lifecycle: lifecycle.filter((e) => e.at >= killedAt).map((e) => e.type),
          sessionRpc: rpc.ok ? "answered" : `${rpc.error} (after ${rpc.ms} ms)`,
          clientStatus: status.ok ? "answered" : `${status.error} (after ${status.ms} ms)`,
          createSession: create.ok ? "succeeded" : `${create.error} (after ${create.ms} ms)`,
          clientPing: ping.ok ? "answered" : `${ping.error} (after ${ping.ms} ms)`,
        };
        s.check("After the runtime process is killed, calls on its sessions fail instead of hanging", !rpc.ok && rpc.ms < 14_000, `session call: ${s.data.afterKill.sessionRpc}; client call: ${s.data.afterKill.clientStatus}`);
        s.check("… what the sessions and the client report by themselves", null, `events on the sessions: ${s.data.afterKill.sessionEvents.map((x) => x.join("+") || "none").join(" / ")}; lifecycle events: ${s.data.afterKill.lifecycle.join(", ") || "none"}; ping: ${s.data.afterKill.clientPing}; createSession: ${s.data.afterKill.createSession}`);
      } finally {
        await rt.kill();
        await stopClient(rt.client, { force: true });
      }
      // both sessions in a new runtime
      const rt2 = await headlessRuntime();
      try {
        const back = [];
        for (const [i, id] of ids.entries()) {
          const w = watcher();
          const r = await call("resumeSession in a new runtime", async () => {
            const session = await rt2.client.resumeSession(id, resumeOptions(w, { cwd: dirs[i] }));
            try {
              return (await session.rpc.name.get())?.name;
            } finally {
              await close(session);
            }
          }, 90_000);
          back.push(r.ok ? r.value : `failed: ${r.error}`);
        }
        s.data.resumed = back;
        s.check("Both sessions resume in a new runtime", back.length === 2 && back.every((x) => /^sdk-probe death/.test(String(x))), back.join("; "));
      } finally {
        await stopClient(rt2.client);
        await rt2.kill();
      }
    },
  },

  {
    id: "two-runtimes",
    title: "One session open in two runtimes at once (the app and a terminal, or two versions of the app), and through ACP",
    llm: true,
    migration: true,
    async run(s) {
      const dir = workspace("shared");
      const first = await getClient("coding-agent", { fresh: true });
      const second = await getClient("coding-agent", { fresh: true });
      try {
        const { session, w } = await open(first, { cwd: dir, extra: { name: "sdk-probe shared" } });
        const id = session.sessionId;
        try {
          await turn(session, w, "Remember the code word GUAVA-5. Reply with exactly: STORED. Do not use any tools.");
          s.data.inUse = { fromOther: await attempt("checkInUse (other runtime)", () => second.rpc.sessions.checkInUse({ sessionIds: [id] })), fromOwner: await attempt("checkInUse (same runtime)", () => first.rpc.sessions.checkInUse({ sessionIds: [id] })) };
          s.check("checkInUse from another runtime reports the session as in use", s.data.inUse.fromOther.ok ? (s.data.inUse.fromOther.result?.inUse ?? []).includes(id) : false, s.data.inUse.fromOther.error ?? `other runtime: ${JSON.stringify(s.data.inUse.fromOther.result?.inUse)}; the runtime that holds it: ${JSON.stringify(s.data.inUse.fromOwner.result?.inUse ?? s.data.inUse.fromOwner.error)}`);
          const w2 = watcher();
          const opened = await call("resumeSession in the second runtime", () => second.resumeSession(id, resumeOptions(w2, { cwd: dir })), 90_000);
          s.data.second = { opened: opened.ok, error: opened.error, resume: sanitize(w2.of("session.resume")[0]?.data, { depth: 2, max: 60 }) };
          s.check("Opening the session in a second runtime while the first holds it", null, opened.ok ? `allowed; session.resume says alreadyInUse: ${JSON.stringify(s.data.second.resume?.alreadyInUse ?? null)}` : `refused: ${opened.error}`);
          if (opened.ok) {
            const other = opened.value;
            try {
              const before = (await session.getEvents()).length;
              const mark = w.mark();
              const r = await attempt("turn in the second runtime", () => turn(other, w2, "What code word did I ask you to remember? Reply with the code word only. Do not use any tools."), G.opt.turnTimeout + 20_000);
              await sleep(1500);
              const after = await call("getEvents in the first runtime", () => session.getEvents());
              s.data.second.turn = r.ok ? head(r.result.text, 60) : r.error;
              s.data.second.firstSaw = { liveEvents: sequence(w, mark), storedBefore: before, storedAfter: after.ok ? after.value.length : after.error };
              s.check("A turn run in the second runtime", null, `${r.ok ? `answered: ${head(r.result.text, 40)}` : `failed: ${r.error}`}; the first runtime got ${w.events.length - mark} live events and its getEvents() went from ${before} to ${s.data.second.firstSaw.storedAfter}`);
              const mine = await attempt("turn in the first runtime afterwards", () => turn(session, w, "Reply with exactly: FIRST-STILL-OK. Do not use any tools."), G.opt.turnTimeout + 20_000);
              const stored = await call("getEvents", () => other.getEvents());
              s.data.first = { turn: mine.ok ? head(mine.result.text, 60) : mine.error, userMessagesOnDisk: stored.ok ? stored.value.filter((e) => e.type === "user.message").length : stored.error, lines: sessionFiles(id).eventsLines };
              s.check("… then a turn in the first runtime: is the history still one line of turns", null, `${mine.ok ? `answered: ${head(mine.result.text, 40)}` : `failed: ${mine.error}`}; user messages seen by the second runtime: ${s.data.first.userMessagesOnDisk} (3 means nothing was lost)`);
            } finally {
              await close(other);
            }
          }
          // the previous release of the app would open the same session through ACP
          const acp = new Acp({ command: G.cli.command, cwd: dir });
          try {
            await withTimeout(acp.start(), 60_000, "ACP initialize");
            await withTimeout(acp.request("session/load", { sessionId: id, cwd: dir, mcpServers: [] }), 90_000, "ACP session/load");
            s.data.acp = { loaded: true };
            s.check("ACP session/load of a session the SDK runtime holds open", null, "allowed");
          } catch (e) {
            s.data.acp = { loaded: false, error: cleanText(e.message, 300) };
            s.check("ACP session/load of a session the SDK runtime holds open", null, `refused: ${cleanText(e.message, 200)}`);
          } finally {
            await acp.kill();
          }
          s.saveEvents("two-runtimes", w);
        } finally {
          await close(session);
        }
        await sleep(1000);
        s.data.inUseAfterClose = await attempt("checkInUse after disconnect", () => second.rpc.sessions.checkInUse({ sessionIds: [id] }));
        s.check("After disconnect the session is no longer in use", s.data.inUseAfterClose.ok ? !(s.data.inUseAfterClose.result?.inUse ?? []).includes(id) : null, JSON.stringify(s.data.inUseAfterClose.result ?? s.data.inUseAfterClose.error));
        // the other direction: the previous release of the app holds the session through ACP, the SDK runtime asks and opens
        const holder = new Acp({ command: G.cli.command, cwd: dir });
        try {
          await withTimeout(holder.start(), 60_000, "ACP initialize");
          await withTimeout(holder.request("session/load", { sessionId: id, cwd: dir, mcpServers: [] }), 90_000, "ACP session/load");
          const inUse = await attempt("checkInUse while ACP holds the session", () => second.rpc.sessions.checkInUse({ sessionIds: [id] }));
          const w3 = watcher();
          const opened = await call("resumeSession while ACP holds the session", () => second.resumeSession(id, resumeOptions(w3, { cwd: dir })), 90_000);
          if (opened.ok) await close(opened.value);
          s.data.acpHolds = { inUse, opened: opened.ok, error: opened.error, resume: sanitize(w3.of("session.resume")[0]?.data, { depth: 2, max: 60 }) };
          s.check("A session held through ACP, seen from the SDK runtime", null, `checkInUse: ${JSON.stringify(inUse.result?.inUse ?? inUse.error)}; resumeSession: ${opened.ok ? `allowed, alreadyInUse: ${JSON.stringify(s.data.acpHolds.resume?.alreadyInUse ?? null)}` : `refused: ${opened.error}`}`);
        } catch (e) {
          s.data.acpHolds = { error: cleanText(e.message, 300) };
          s.check("A session held through ACP, seen from the SDK runtime", null, `could not run: ${cleanText(e.message, 200)}`);
        } finally {
          await holder.kill();
        }
      } finally {
        await stopClient(first);
        await stopClient(second);
      }
    },
  },

  {
    id: "delete",
    title: "Delete: files and rows in session-store.db, a session that is still connected, bulkDelete",
    llm: true,
    migration: true,
    async run(s) {
      const client = await getClient();
      const state = async (id) => ({ files: sessionFiles(id).exists, store: await storeRows(id), list: await listed(client, id) });
      // true only with proof: the session had rows in the database before, and none are left in any table
      const removed = (before, after) => {
        if (after.list.error) return null; // the list could not be read: no verdict
        if (after.files !== false || after.list.listed !== false) return false;
        if (!(before.store.sessions > 0) || typeof after.store.sessions !== "number") return null;
        return after.store.sessions === 0 && after.store.relatedTotal === 0;
      };
      const make = async (name) => {
        const { session, w } = await open(client, { cwd: workspace(name) });
        await turn(session, w, "Reply with exactly: DELETE-ME. Do not use any tools.").catch(async (e) => {
          await close(session);
          throw e;
        });
        return session;
      };
      // (a) a closed session
      await part(s, "(a) a closed session", async () => {
        const session = await make("delete-a");
        const id = session.sessionId;
        await close(session);
        await sleep(800);
        const before = await state(id);
        const res = await attempt("deleteSession", () => client.deleteSession(id));
        await sleep(800);
        const after = await state(id);
        s.data.closed = { before, result: res, after };
        s.check("deleteSession removes the folder, the list entry and the rows in session-store.db", res.ok ? removed(before, after) : false, res.error ?? `before: ${JSON.stringify(before)}; after: ${JSON.stringify(after)}`);
      });
      // (b) a session that is still connected (the app deletes the open session from its menu)
      await part(s, "(b) a session that is still connected (the app deletes the open session from its menu)", async () => {
        const session = await make("delete-b");
        const id = session.sessionId;
        try {
          const res = await attempt("deleteSession (connected)", () => client.deleteSession(id));
          await sleep(800);
          const after = await state(id);
          const alive = await attempt("a call on the deleted session", () => session.rpc.name.get(), 15_000);
          s.data.connected = { result: res, after, callAfter: alive };
          s.check("deleteSession on a connected session", null, `${res.ok ? "accepted" : `refused: ${res.error}`}; after: ${JSON.stringify(after)}; a later call on it: ${alive.ok ? "still answers" : head(alive.error, 100)}`);
        } finally {
          await close(session);
        }
        await sleep(800);
        s.data.connected.afterDisconnect = await state(id);
        s.check("… after disconnecting it", null, JSON.stringify(s.data.connected.afterDisconnect));
      });
      // (c) bulkDelete
      await part(s, "(c) bulkDelete", async () => {
        const session = await make("delete-c");
        const id = session.sessionId;
        await close(session);
        await sleep(800);
        const before = await state(id);
        const res = await attempt("sessions.bulkDelete", () => client.rpc.sessions.bulkDelete({ sessionIds: [id] }));
        await sleep(800);
        const after = await state(id);
        s.data.bulk = { before, result: res, after };
        s.check("rpc.sessions.bulkDelete removes a session the same way", res.ok ? removed(before, after) : false, res.error ?? `freed: ${JSON.stringify(res.result?.freedBytes ?? null)}; before: ${JSON.stringify(before)}; after: ${JSON.stringify(after)}`);
      });
    },
  },

  {
    id: "turn-error",
    title: "A turn of the main agent that fails (its model is not available): the events that end it",
    llm: true,
    migration: true,
    async run(s) {
      const client = await getClient();
      const { session, w } = await open(client, { cwd: workspace("turn-error") });
      try {
        // without requireAvailable the runtime takes any id; the turn then fails before a model request is made
        const before = await attempt("model.getCurrent", () => session.rpc.model.getCurrent(), 15_000);
        s.data.switch = await attempt("switchTo a model that does not exist", () => session.rpc.model.switchTo({ modelId: "sdk-probe-no-such-model" }));
        if (!s.data.switch.ok) {
          // the prompt would run on a real model, and every check below would fail without saying why
          s.check("switchTo takes a model id that does not exist (without requireAvailable)", false, `refused: ${s.data.switch.error}; the scenario needs another way to make a turn fail`);
          return;
        }
        const from = w.mark();
        const sent = await call("send", () => session.send({ prompt: "Reply with exactly: OK. Do not use any tools." }));
        const ended = await idle(w, from, 90_000);
        await sleep(1000);
        const errors = w.of("session.error", from);
        const first = errors[0];
        const at = (type) => w.events.findIndex((e, i) => i >= from && e.type === type);
        s.data.sendError = sent.ok ? null : sent.error;
        s.data.events = sequence(w, from);
        s.data.error = sanitize(first?.data, { depth: 2, max: 200 });
        s.data.errorIsStored = first ? !first.raw?.ephemeral : null;
        s.data.userMessages = w.of("user.message", from).length;
        s.data.processingAfter = await attempt("metadata.isProcessing", () => session.rpc.metadata.isProcessing(), 15_000);
        s.check("A failed turn reports session.error", errors.length > 0, errors.length ? `${errors.length} event(s); errorType: ${first.data?.errorType}; ${head(first.data?.message, 120)}` : `none; events: ${s.data.events.join(", ")}`);
        s.check("… and the error names the prompt (originatingMessageId is the id send() returned)", first ? (sent.ok && typeof sent.value === "string" ? first.data?.originatingMessageId === sent.value : null) : false, first ? `keys: ${Object.keys(first.data ?? {}).join(", ")}` : "no error event");
        s.check("… and the turn still ends with assistant.idle and session.idle after it", first ? at("session.error") < at("assistant.idle") && at("assistant.idle") < at("session.idle") && ended : false, s.data.events.join(", "));
        s.check("… a user.message for the failed prompt", null, s.data.userMessages ? `${s.data.userMessages} recorded` : "none: the prompt never became a message of the conversation");
        s.saveEvents("turn-error", w);
        // the session must still work with a real model
        const back = await attempt("switchTo back", () => session.rpc.model.switchTo({ modelId: (before.ok && before.result?.modelId) || G.opt.model || "auto" }));
        const r = back.ok ? await turn(session, w, "Reply with exactly: BACK. Do not use any tools.").catch((e) => ({ text: "", error: cleanText(e.message, 200) })) : { text: "", error: back.error };
        s.check("The session answers again after a switch to a model that exists", has(r.text, "BACK"), r.error ?? head(r.text, 60));
      } finally {
        await close(session);
      }
    },
  },

  {
    id: "subagent-background",
    title: "A sub-agent in background mode and read_agent (the app links them by the agent_id line)",
    llm: true,
    migration: true,
    async run(s) {
      const dir = workspace("sub-bg");
      for (const n of ["one.txt", "two.txt", "three.txt"]) fs.writeFileSync(path.join(dir, n), `${n}\n`);
      const client = await getClient();
      const { session, w } = await open(client, { cwd: dir, extra: { events: { includeSubAgentStreamingEvents: true } } });
      try {
        const r = await turn(
          session,
          w,
          "Start a sub-agent with the task tool in background mode (agent_type explore, mode background): it must count the .txt files in the current directory. After starting it, fetch its result with read_agent (wait for it). Then reply with the number only.",
          { timeout: G.opt.turnTimeout * 2 },
        );
        await settle(session, w, r.from, 60_000);
        const starts = w.of("tool.execution_start");
        const task = starts.find((e) => e.data?.toolName === "task");
        const read = starts.find((e) => e.data?.toolName === "read_agent");
        const done = (start) => (start ? w.of("tool.execution_complete").find((e) => e.data?.toolCallId === start.data.toolCallId) : undefined);
        const sub = w.of("subagent.started")[0];
        const agentId = sub?.raw?.agentId ?? null;
        const index = (e) => (e ? w.events.indexOf(e) : -1);
        const subEnd = w.events.find((e) => /^subagent\.(completed|failed)$/.test(e.type ?? ""));
        const readText = String(done(read)?.data?.result?.content ?? "");
        s.data.reply = head(r.text, 60);
        s.data.taskArguments = sanitize(task?.data?.arguments, { depth: 2, max: 80 });
        s.data.started = sanitize(sub?.data, { depth: 2, max: 80 });
        s.data.taskResult = head(done(task)?.data?.result?.content, 200);
        s.data.readArguments = sanitize(read?.data?.arguments, { depth: 2, max: 80 });
        s.data.readResult = head(readText, 300);
        s.data.subagentEnd = subEnd?.type ?? null;
        s.data.notifications = w.of("system.notification").length;
        s.data.events = sequence(w, r.from, 80);
        s.check("The task ran in background mode", task ? task.data?.arguments?.mode === "background" && sub?.data?.executionMode === "background" : null, task ? `arguments.mode: ${task.data?.arguments?.mode}; subagent.started.executionMode: ${sub?.data?.executionMode}` : "the model did not call the task tool");
        s.check("… its tool call completes before the sub-agent ends", task && subEnd ? index(done(task)) >= 0 && index(done(task)) < index(subEnd) : null, `task completed at ${index(done(task))}, ${subEnd?.type ?? "no end event"} at ${index(subEnd)}`);
        s.check("… and its result names the sub-agent (agent_id is the agentId of the sub-agent's events)", task ? (agentId ? String(done(task)?.data?.result?.content ?? "").includes(`agent_id: ${agentId}`) : false) : null, s.data.taskResult);
        s.check("read_agent answers with the line the app parses (agent_id: <id>, …, status: <word>)", read ? new RegExp(`agent_id: ${agentId}\\b.*\\bstatus: \\w+`).test(readText) : null, read ? s.data.readResult : "the model did not call read_agent");
      } finally {
        // also when the turn timed out: the events up to there are what the next reader needs
        try {
          s.saveEvents("subagent-background", w);
        } finally {
          await close(session);
        }
      }
    },
  },
];
