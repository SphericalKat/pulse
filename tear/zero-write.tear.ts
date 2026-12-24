/**
 * Read-only harness reader model test for pulse.
 *
 * Each trial builds an isolated fake home with Claude (both roots), Codex (plain + zstd),
 * Pi, a CodexBar ClaudeProbe file, and an OpenCode SQLite database. Actions append unique
 * or duplicate usage events, add OpenCode rows in rollback / WAL-no-shm / checkpointed-WAL
 * layouts, rewrite JSONL files, or rerun `pulse daily|harnesses --json`.
 *
 * Invariants checked after every pulse run:
 * - zero-write: no file under the fake home is created, removed, resized, re-hashed, or
 *   has its mtime changed by pulse (including no new -wal / -shm sidecars).
 * - exit-zero: pulse exits 0.
 * - valid-json / finite-numbers: stdout parses as JSON with only finite numbers.
 * - probe-never-counted: CodexBar ClaudeProbe rows never appear in totals or rows.
 * - monotonic-append: adding a non-duplicate event increases total tokens and event count.
 * - duplicate-no-change: appending a duplicate request id leaves totals unchanged.
 * - repeat-run-stable: rerunning without file changes leaves totals unchanged.
 */
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";

const PULSE = fileURLToPath(new URL("../pulse", import.meta.url));
const FIXED_TS = "2026-01-02T03:04:05Z";
const FIXED_TS_MS = 1767323045000;
const PROBE_MODEL = "codexbar-probe-model";
const PROBE_INPUT = 999_999_999;

type OpenCodeMode = "rollback" | "wal-no-shm" | "wal-checkpointed";

type Act =
  | { op: "appendClaude"; dup: boolean }
  | { op: "appendClaudePersonal" }
  | { op: "appendCodex"; zst: boolean; dup: boolean }
  | { op: "appendPi"; dup: boolean }
  | { op: "addOpenCodeRow"; mode: OpenCodeMode }
  | { op: "addProbe" }
  | { op: "truncateClaude" }
  | { op: "rewriteClaude" }
  | { op: "runDaily" }
  | { op: "runHarnesses" };

interface OpenCodeRow {
  id: string;
  directory: string;
  model: string;
  cost: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  timeUpdated: number;
  timeCreated: number;
}

interface RunRecord {
  cmd: "daily" | "harnesses";
  exit: number | null;
  stderr: string;
  parseError: string | null;
  summary: unknown;
  nonFinite: string[];
  zeroWrite: boolean;
  diffs: string[];
  totalTokens: number | null;
  totalEvents: number | null;
  prevTotalTokens: number | null;
  prevTotalEvents: number | null;
}

interface App {
  home: string;
  cmd: "daily" | "harnesses";
  seq: number;
  claudeLines: string[];
  claudePersonalLines: string[];
  probeLines: string[];
  codexPlainLines: string[];
  codexZstLines: string[];
  codexPlainCum: number;
  codexZstCum: number;
  piLines: string[];
  opencodeRows: OpenCodeRow[];
  lastRun: RunRecord | null;
}

interface Expect {
  total: "increase" | "same" | "any";
  label: string;
  note: string;
}

interface State {
  expect: Expect;
  actions: number;
}

interface Snap {
  lastRun: RunRecord | null;
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(full, { bigint: true });
      if (st.isDirectory()) {
        out[r] = `dir:${st.mtimeNs}`;
        walk(full, r);
      } else if (st.isFile()) {
        const bytes = readFileSync(full);
        const hash = createHash("sha256").update(bytes).digest("hex");
        out[r] = `file:${st.size}:${st.mtimeNs}:${hash}`;
      } else {
        out[r] = `other:${st.mtimeNs}`;
      }
    }
  };
  walk(root, "");
  return out;
}

function diffSnapshots(before: Record<string, string>, after: Record<string, string>): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const diffs: string[] = [];
  for (const key of [...keys].sort()) {
    if (!(key in before)) diffs.push(`created ${key}`);
    else if (!(key in after)) diffs.push(`removed ${key}`);
    else if (before[key] !== after[key]) diffs.push(`modified ${key}`);
  }
  return diffs;
}

function findNonFinite(value: unknown, path = "$", out: string[] = []): string[] {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) out.push(path);
  } else if (Array.isArray(value)) {
    value.forEach((item, index) => findNonFinite(item, `${path}[${index}]`, out));
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) findNonFinite(item, `${path}.${key}`, out);
  }
  return out;
}

function claudeLine(seq: number, project: string, prefix: string): string {
  return (
    JSON.stringify({
      message: {
        model: "claude-sonnet-4-5",
        id: `msg_${prefix}_${seq}`,
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_read_input_tokens: 200,
          cache_creation_input_tokens: 30,
        },
      },
      timestamp: FIXED_TS,
      cwd: project,
      requestId: `req_${prefix}_${seq}`,
      uuid: `uuid_${prefix}_${seq}`,
    }) + "\n"
  );
}

function probeLine(seq: number): string {
  return (
    JSON.stringify({
      message: {
        model: PROBE_MODEL,
        id: `msg_probe_${seq}`,
        usage: { input_tokens: PROBE_INPUT, output_tokens: PROBE_INPUT },
      },
      timestamp: FIXED_TS,
      cwd: "/work/probe",
      requestId: `req_probe_${seq}`,
      uuid: `probe_${seq}`,
    }) + "\n"
  );
}

function codexMeta(sessionId: string, cwd: string): string[] {
  return [
    JSON.stringify({
      timestamp: FIXED_TS,
      type: "session_meta",
      payload: {
        session_id: sessionId,
        id: sessionId,
        cwd,
        base_instructions: { provenance: { model: "gpt-5-codex" } },
      },
    }),
    JSON.stringify({
      timestamp: FIXED_TS,
      type: "turn_context",
      payload: { model: "gpt-5-codex", cwd },
    }),
  ];
}

function codexRecord(cum: number): string {
  return JSON.stringify({
    timestamp: FIXED_TS,
    type: "token_usage_record",
    payload: {
      usage: {
        input_tokens: 100,
        cached_input_tokens: 20,
        cache_write_input_tokens: 0,
        output_tokens: 10,
        reasoning_output_tokens: 0,
        total_tokens: 110,
      },
      thread_token_usage: { total_tokens: cum },
    },
  });
}

function piSessionLines(): string[] {
  return [
    JSON.stringify({ type: "session", id: "pi-sess", cwd: "/work/piA", timestamp: FIXED_TS }),
    JSON.stringify({ type: "model_change", modelId: "pi-model", timestamp: FIXED_TS }),
  ];
}

function piMessageLine(seq: number): string {
  return (
    JSON.stringify({
      type: "message",
      id: `pi-top_${seq}`,
      timestamp: FIXED_TS,
      message: {
        role: "assistant",
        model: "pi-model",
        responseId: `resp_pi_${seq}`,
        usage: {
          input: 40,
          output: 20,
          cacheRead: 10,
          cacheWrite: 5,
          reasoning: 0,
          cost: { total: 0.001 },
        },
      },
    }) + "\n"
  );
}

const OPENCODE_SCHEMA =
  "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, model TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_updated INTEGER, time_created INTEGER);";

function insertOpenCodeRows(db: Database, rows: OpenCodeRow[]): void {
  const stmt = db.prepare(
    "INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (const r of rows) {
    stmt.run(
      r.id,
      r.directory,
      r.model,
      r.cost,
      r.input,
      r.output,
      r.reasoning,
      r.cacheRead,
      r.cacheWrite,
      r.timeUpdated,
      r.timeCreated,
    );
  }
}

function removeDbFiles(dbPath: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    rmSync(`${dbPath}${suffix}`, { force: true });
  }
}

function writeOpenCodeDb(dbPath: string, rows: OpenCodeRow[], mode: OpenCodeMode): void {
  removeDbFiles(dbPath);
  if (mode === "rollback") {
    const db = new Database(dbPath);
    try {
      db.exec("PRAGMA journal_mode=DELETE;");
      db.exec(OPENCODE_SCHEMA);
      insertOpenCodeRows(db, rows);
    } finally {
      db.close();
    }
    return;
  }

  // Build a WAL database in a scratch directory, then copy the main file (and WAL
  // when uncheckpointed) into the fake home. For wal-no-shm, deliberately omit -shm.
  const scratch = mkdtempSync(join(tmpdir(), "pulse-tear-src-"));
  const src = join(scratch, "opencode.db");
  try {
    const db = new Database(src);
    try {
      db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
      db.exec(OPENCODE_SCHEMA);
      insertOpenCodeRows(db, rows);
      if (mode === "wal-checkpointed") {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      }
      // Copy while the writer is still open so the WAL is not auto-checkpointed away.
      copyFileSync(src, dbPath);
      if (mode === "wal-no-shm" && existsSync(`${src}-wal`)) {
        copyFileSync(`${src}-wal`, `${dbPath}-wal`);
      }
      if (mode === "wal-checkpointed" && existsSync(`${src}-wal`)) {
        copyFileSync(`${src}-wal`, `${dbPath}-wal`);
      }
    } finally {
      db.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function runPulse(app: App, cmd: "daily" | "harnesses"): RunRecord {
  const before = snapshotTree(app.home);
  const proc = Bun.spawnSync([PULSE, cmd, "--home", app.home, "--json"], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 15000,
  });
  const after = snapshotTree(app.home);
  const stdout = proc.stdout.toString();
  const stderr = proc.stderr.toString();
  let summary: unknown = null;
  let parseError: string | null = null;
  try {
    summary = JSON.parse(stdout);
  } catch (err) {
    parseError = String(err);
  }
  const diffs = diffSnapshots(before, after);
  const nonFinite = findNonFinite(summary);
  const obj = summary !== null && typeof summary === "object" ? (summary as Record<string, unknown>) : null;
  const totalTokens = obj && typeof obj.total_tokens === "number" ? obj.total_tokens : null;
  const totalEvents = obj && typeof obj.total_events === "number" ? obj.total_events : null;
  const prev = app.lastRun;
  const rec: RunRecord = {
    cmd,
    exit: proc.exitCode,
    stderr,
    parseError,
    summary,
    nonFinite,
    zeroWrite: diffs.length === 0,
    diffs,
    totalTokens,
    totalEvents,
    prevTotalTokens: prev ? prev.totalTokens : null,
    prevTotalEvents: prev ? prev.totalEvents : null,
  };
  app.lastRun = rec;
  return rec;
}

function expectationFor(action: Act): Expect {
  switch (action.op) {
    case "appendClaude":
      return action.dup
        ? { total: "same", label: "duplicate-no-change", note: "duplicate Claude line" }
        : { total: "increase", label: "monotonic-append", note: "new Claude line" };
    case "appendClaudePersonal":
      return { total: "increase", label: "monotonic-append", note: "new personal Claude line" };
    case "appendCodex":
      return action.dup
        ? { total: "same", label: "duplicate-no-change", note: "duplicate Codex record" }
        : { total: "increase", label: "monotonic-append", note: `new Codex ${action.zst ? "zst" : "plain"} record` };
    case "appendPi":
      return action.dup
        ? { total: "same", label: "duplicate-no-change", note: "duplicate Pi line" }
        : { total: "increase", label: "monotonic-append", note: "new Pi line" };
    case "addOpenCodeRow":
      return { total: "increase", label: "monotonic-append", note: `new OpenCode row (${action.mode})` };
    case "addProbe":
      return { total: "same", label: "probe-never-counted", note: "ClaudeProbe row" };
    case "truncateClaude":
    case "rewriteClaude":
      return { total: "any", label: "rewrite-any", note: action.op };
    case "runDaily":
    case "runHarnesses":
      return { total: "same", label: "repeat-run-stable", note: "rerun without changes" };
  }
}

const pulseHost = host<App, Act, RunRecord, Snap>({
  open(ctx) {
    const home = mkdtempSync(join(ctx.dataDir ?? tmpdir(), "pulse-home-"));
    const claudePath = join(home, ".claude/projects/projA/s1.jsonl");
    const claudePersonalPath = join(home, ".claude-personal/projects/projA/s1.jsonl");
    const probePath = join(home, ".claude/projects/CodexBar-ClaudeProbe/probe.jsonl");
    const codexPlainPath = join(home, ".codex/sessions/2026/12/24/rollout-1.jsonl");
    const codexZstPath = join(home, ".codex/sessions/2026/12/24/rollout-1.jsonl.zst");
    const piPath = join(home, ".pi/agent/sessions/projA/s1.jsonl");
    const dbPath = join(home, ".local/share/opencode/opencode.db");

    const claude0 = claudeLine(0, "/work/claudeA", "c");
    const claudePersonal0 = claudeLine(0, "/work/claudeP", "p");
    const probe0 = probeLine(0);
    const codexPlainLines = [...codexMeta("sess-plain", "/work/codexP"), codexRecord(1000)];
    const codexZstLines = [...codexMeta("sess-zst", "/work/codexZ"), codexRecord(1000)];
    const piLines = [...piSessionLines(), piMessageLine(0)];
    const opencodeRows: OpenCodeRow[] = [
      {
        id: "ses_0",
        directory: "/work/opencode",
        model: JSON.stringify({ id: "claude-sonnet-4-5", providerID: "anthropic" }),
        cost: 0.01,
        input: 100,
        output: 50,
        reasoning: 0,
        cacheRead: 20,
        cacheWrite: 10,
        timeUpdated: FIXED_TS_MS,
        timeCreated: FIXED_TS_MS,
      },
    ];

    for (const dir of [
      join(home, ".claude/projects/projA"),
      join(home, ".claude-personal/projects/projA"),
      join(home, ".claude/projects/CodexBar-ClaudeProbe"),
      join(home, ".codex/sessions/2026/12/24"),
      join(home, ".pi/agent/sessions/projA"),
      join(home, ".local/share/opencode"),
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(claudePath, claude0);
    writeFileSync(claudePersonalPath, claudePersonal0);
    writeFileSync(probePath, probe0);
    writeFileSync(codexPlainPath, codexPlainLines.join("\n") + "\n");
    writeFileSync(
      codexZstPath,
      Bun.zstdCompressSync(new TextEncoder().encode(codexZstLines.join("\n") + "\n")),
    );
    writeFileSync(piPath, piLines.join("\n"));
    writeOpenCodeDb(dbPath, opencodeRows, "rollback");

    const app: App = {
      home,
      cmd: "daily",
      seq: 1,
      claudeLines: [claude0],
      claudePersonalLines: [claudePersonal0],
      probeLines: [probe0],
      codexPlainLines,
      codexZstLines,
      codexPlainCum: 1000,
      codexZstCum: 1000,
      piLines,
      opencodeRows,
      lastRun: null,
    };
    // Baseline scan so the first mutation is compared with a real prior total.
    runPulse(app, "daily");
    return app;
  },

  act(app, action) {
    const claudePath = join(app.home, ".claude/projects/projA/s1.jsonl");
    const claudePersonalPath = join(app.home, ".claude-personal/projects/projA/s1.jsonl");
    const probePath = join(app.home, ".claude/projects/CodexBar-ClaudeProbe/probe.jsonl");
    const codexPlainPath = join(app.home, ".codex/sessions/2026/12/24/rollout-1.jsonl");
    const codexZstPath = join(app.home, ".codex/sessions/2026/12/24/rollout-1.jsonl.zst");
    const piPath = join(app.home, ".pi/agent/sessions/projA/s1.jsonl");
    const dbPath = join(app.home, ".local/share/opencode/opencode.db");

    switch (action.op) {
      case "appendClaude": {
        const line = action.dup ? app.claudeLines[app.claudeLines.length - 1] : claudeLine(app.seq++, "/work/claudeA", "c");
        if (!action.dup) app.claudeLines.push(line);
        writeFileSync(claudePath, app.claudeLines.join(""));
        break;
      }
      case "appendClaudePersonal": {
        const line = claudeLine(app.seq++, "/work/claudeP", "p");
        app.claudePersonalLines.push(line);
        writeFileSync(claudePersonalPath, app.claudePersonalLines.join(""));
        break;
      }
      case "appendCodex": {
        if (action.zst) {
          if (!action.dup) {
            app.codexZstCum += 1000;
            app.codexZstLines.push(codexRecord(app.codexZstCum));
          } else {
            app.codexZstLines.push(app.codexZstLines[app.codexZstLines.length - 1]);
          }
          writeFileSync(
            codexZstPath,
            Bun.zstdCompressSync(new TextEncoder().encode(app.codexZstLines.join("\n") + "\n")),
          );
        } else {
          if (!action.dup) {
            app.codexPlainCum += 1000;
            app.codexPlainLines.push(codexRecord(app.codexPlainCum));
          } else {
            app.codexPlainLines.push(app.codexPlainLines[app.codexPlainLines.length - 1]);
          }
          writeFileSync(codexPlainPath, app.codexPlainLines.join("\n") + "\n");
        }
        break;
      }
      case "appendPi": {
        if (action.dup) {
          app.piLines.push(app.piLines[app.piLines.length - 1]);
        } else {
          app.piLines.push(piMessageLine(app.seq++));
        }
        writeFileSync(piPath, app.piLines.join("\n"));
        break;
      }
      case "addOpenCodeRow": {
        app.opencodeRows.push({
          id: `ses_${app.seq++}`,
          directory: "/work/opencode",
          model: JSON.stringify({ id: "claude-sonnet-4-5", providerID: "anthropic" }),
          cost: 0.01,
          input: 100,
          output: 50,
          reasoning: 0,
          cacheRead: 20,
          cacheWrite: 10,
          timeUpdated: FIXED_TS_MS,
          timeCreated: FIXED_TS_MS,
        });
        writeOpenCodeDb(dbPath, app.opencodeRows, action.mode);
        break;
      }
      case "addProbe": {
        const line = probeLine(app.seq++);
        app.probeLines.push(line);
        writeFileSync(probePath, app.probeLines.join(""));
        break;
      }
      case "truncateClaude": {
        app.claudeLines = [app.claudeLines[0]];
        writeFileSync(claudePath, app.claudeLines.join(""));
        break;
      }
      case "rewriteClaude": {
        const line = claudeLine(app.seq++, "/work/claudeRewrite", "r");
        app.claudeLines = [line];
        writeFileSync(claudePath, line);
        break;
      }
      case "runDaily":
        app.cmd = "daily";
        break;
      case "runHarnesses":
        app.cmd = "harnesses";
        break;
    }

    const cmd = action.op === "runHarnesses" ? "harnesses" : action.op === "runDaily" ? "daily" : app.cmd;
    return runPulse(app, cmd);
  },

  observe(app) {
    return { lastRun: app.lastRun };
  },

  close(app) {
    rmSync(app.home, { recursive: true, force: true });
  },
});

export default test<Act, State, { pulse: typeof pulseHost }>({
  id: "pulse-readers-zero-write",
  maxSteps: 8,
  hosts: { pulse: pulseHost },
  state: () => ({
    expect: { total: "any", label: "initial", note: "baseline" },
    actions: 0,
  }),
  choices(): Choice<Act>[] {
    return [
      choice<Act>({ op: "appendClaude", dup: false }, 2),
      choice<Act>({ op: "appendClaude", dup: true }),
      choice<Act>({ op: "appendClaudePersonal" }),
      choice<Act>({ op: "appendCodex", zst: false, dup: false }),
      choice<Act>({ op: "appendCodex", zst: true, dup: false }),
      choice<Act>({ op: "appendCodex", zst: false, dup: true }),
      choice<Act>({ op: "appendPi", dup: false }),
      choice<Act>({ op: "appendPi", dup: true }),
      choice<Act>({ op: "addOpenCodeRow", mode: "rollback" }),
      choice<Act>({ op: "addOpenCodeRow", mode: "wal-no-shm" }, 2),
      choice<Act>({ op: "addOpenCodeRow", mode: "wal-checkpointed" }),
      choice<Act>({ op: "addProbe" }),
      choice<Act>({ op: "truncateClaude" }),
      choice<Act>({ op: "rewriteClaude" }),
      choice<Act>({ op: "runDaily" }),
      choice<Act>({ op: "runHarnesses" }),
    ];
  },
  act(w, action) {
    w.state.expect = expectationFor(action);
    w.state.actions += 1;
    w.hosts.pulse.send(action);
  },
  check(w) {
    const run = w.snapshots.pulse.lastRun;
    if (!run) return;

    assert(
      run.exit === 0,
      "exit-zero",
      `pulse ${run.cmd} exited ${run.exit}; stderr=${run.stderr}`,
    );
    assert(
      run.parseError === null && run.summary !== null,
      "valid-json",
      `pulse ${run.cmd} did not print valid JSON: ${run.parseError}`,
    );
    assert(
      run.nonFinite.length === 0,
      "finite-numbers",
      `pulse ${run.cmd} printed non-finite numbers at ${run.nonFinite.join(", ")}`,
    );
    assert(
      run.zeroWrite,
      "zero-write",
      `pulse ${run.cmd} modified the fake home: ${run.diffs.join(", ")}`,
    );

    const summary = run.summary as Record<string, any> | null;
    if (summary) {
      const rows: any[] = Array.isArray(summary.rows) ? summary.rows : [];
      const probeRow = rows.some(
        (row) =>
          String(row.key ?? "").toLowerCase().includes("probe") ||
          (Array.isArray(row.models) && row.models.some((m: string) => m.toLowerCase().includes("probe"))),
      );
      const inputTotal = summary.total_tokens_detail?.input_tokens;
      assert(
        !probeRow && typeof inputTotal === "number" && inputTotal < PROBE_INPUT,
        "probe-never-counted",
        `ClaudeProbe usage leaked into totals: input=${inputTotal}, keys=${rows.map((r) => r.key).join(",")}`,
      );
    }

    const expect = w.state.expect;
    if (summary && run.prevTotalTokens !== null && run.prevTotalEvents !== null) {
      if (expect.total === "increase") {
        assert(
          run.totalTokens !== null &&
            run.totalEvents !== null &&
            run.totalTokens > run.prevTotalTokens &&
            run.totalEvents > run.prevTotalEvents,
          "monotonic-append",
          `${expect.note}: expected tokens/events to grow from ${run.prevTotalTokens}/${run.prevTotalEvents}, got ${run.totalTokens}/${run.totalEvents}`,
        );
      } else if (expect.total === "same") {
        assert(
          run.totalTokens === run.prevTotalTokens && run.totalEvents === run.prevTotalEvents,
          expect.label,
          `${expect.note}: expected totals to stay ${run.prevTotalTokens}/${run.prevTotalEvents}, got ${run.totalTokens}/${run.totalEvents}`,
        );
      }
    }
  },
});
