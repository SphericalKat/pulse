import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PULSE = fileURLToPath(new URL("../pulse", import.meta.url));

const ZSTD_VALID_B64 =
  "KLUv/SSsPQQAAokdHnA1zgEIdrfI6u/ufjqk/tIJCBxGsI+9erhUfdyCA4Hoq3kIzRsDtnl6a34IpYEO4SBPNxipRaogCyzVSjVgya5n3NG8LumnKEqjI3zKXHp+q8A+dGReEp++nutb8nRDFar3PchqWzwW5PplG3SH9AtwMK87FAQAeYJNxEFxkwuShNoDj7OAfA==";
const ZSTD_VALID = Buffer.from(ZSTD_VALID_B64, "base64");
const ZSTD_TRUNCATED = ZSTD_VALID.subarray(0, 74);

const CLAUDE_HEALTHY = (id: string, model: string, project: string) =>
  JSON.stringify({
    message: { model, id, usage: { input_tokens: 100, output_tokens: 50 } },
    timestamp: "2026-01-02T03:04:05Z",
    cwd: project,
    requestId: "r_" + id,
  }) + "\n";

type FixtureKind =
  | "healthy_claude"
  | "healthy_pi"
  | "truncated_jsonl"
  | "invalid_utf8"
  | "empty_jsonl"
  | "huge_whitespace"
  | "array_primitive"
  | "ansi_names"
  | "tail_space"
  | "overflow_single"
  | "overflow_add"
  | "huge_cost_pi"
  | "zstd_garbage"
  | "zstd_truncated"
  | "zstd_valid"
  | "db_zero"
  | "db_garbage"
  | "db_wrong_schema"
  | "db_truncated"
  | "db_hostile";

interface FixtureSpec {
  root: "jsonl" | "db";
  expected: number;
  write(home: string): void;
}

function writeRel(home: string, rel: string, data: string | Uint8Array): void {
  const path = join(home, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}

function freshDbPath(home: string): string {
  const dir = join(home, ".local/share/opencode");
  mkdirSync(dir, { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(join(dir, "opencode.db" + suffix), { force: true });
  }
  return join(dir, "opencode.db");
}

const SESSION_V2_SQL =
  "CREATE TABLE session_v2 (id TEXT, directory TEXT, model TEXT, cost REAL, tokens_input INTEGER, tokens_output INTEGER, tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_updated INTEGER, time_created INTEGER)";

function makeSessionDb(home: string, rows: [string, string, string, number, number, number][]): void {
  const dbPath = freshDbPath(home);
  const db = new Database(dbPath);
  db.run(SESSION_V2_SQL);
  const stmt = db.prepare("INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,?,?)");
  for (const [id, directory, model, cost, input, output] of rows) {
    stmt.run(id, directory, model, cost, input, output, 0, 0, 0, 1767323045000, 0);
  }
  db.close();
}

const FIXTURES: Record<FixtureKind, FixtureSpec> = {
  healthy_claude: {
    root: "jsonl",
    expected: 1,
    write: (home) =>
      writeRel(home, ".claude/projects/healthy/a.jsonl", CLAUDE_HEALTHY("m_healthy", "claude-sonnet-4-5", "/work/healthy")),
  },
  healthy_pi: {
    root: "jsonl",
    expected: 1,
    write: (home) =>
      writeRel(
        home,
        ".pi/agent/sessions/demo/healthy.jsonl",
        [
          '{"type":"session","id":"sess_pi_healthy","cwd":"/work/pi"}',
          '{"type":"message","id":"top_pi_healthy","timestamp":"2026-01-02T03:04:07Z","message":{"role":"assistant","model":"gpt-6.1-sol","usage":{"input":1000,"output":200,"cacheRead":300,"cacheWrite":40,"reasoning":15,"cost":{"total":0.025}},"responseId":"resp_pi_healthy"}}',
        ].join("\n") + "\n",
      ),
  },
  truncated_jsonl: {
    root: "jsonl",
    expected: 1,
    write: (home) =>
      writeRel(
        home,
        ".claude/projects/corrupt/truncated.jsonl",
        CLAUDE_HEALTHY("m_trunc", "claude-sonnet-4-5", "/work/trunc") + '{"message":{"usage":',
      ),
  },
  invalid_utf8: {
    root: "jsonl",
    expected: 0,
    write: (home) =>
      writeRel(
        home,
        ".claude/projects/corrupt/invalid_utf8.jsonl",
        Buffer.concat([
          Buffer.from('{"message":{"model":"bad'),
          Buffer.from([0xff, 0xfe]),
          Buffer.from(
            '","id":"m_inv","usage":{"input_tokens":10,"output_tokens":5}},"timestamp":"2026-01-02T03:04:05Z","cwd":"/work/bad","requestId":"r_inv"}\n',
          ),
        ]),
      ),
  },
  empty_jsonl: {
    root: "jsonl",
    expected: 0,
    write: (home) => writeRel(home, ".claude/projects/corrupt/empty.jsonl", ""),
  },
  huge_whitespace: {
    root: "jsonl",
    expected: 1,
    write: (home) =>
      writeRel(
        home,
        ".claude/projects/corrupt/huge_ws.jsonl",
        " ".repeat(32 * 1024) + CLAUDE_HEALTHY("m_ws", "claude-sonnet-4-5", "/work/ws"),
      ),
  },
  array_primitive: {
    root: "jsonl",
    expected: 0,
    write: (home) =>
      writeRel(
        home,
        ".claude/projects/corrupt/weird.jsonl",
        ['[1,2,3]', '123', '"usage"', "null", "true", '["usage"]', '{"usage":1}'].join("\n") + "\n",
      ),
  },
  ansi_names: {
    root: "jsonl",
    expected: 1,
    write: (home) =>
      writeRel(
        home,
        ".claude/projects/corrupt/ansi.jsonl",
        JSON.stringify({
          message: {
            model: "evil\u001b[31mmodel\u001b[0m\t\n\u202e",
            id: "m_ansi",
            usage: { input_tokens: 10, output_tokens: 5 },
          },
          timestamp: "2026-01-02T03:04:05Z",
          cwd: "/work/evil\u001b[2Jproj\r\nline\t😀",
          requestId: "r_ansi",
        }) + "\n",
      ),
  },
  tail_space: {
    root: "jsonl",
    expected: 1,
    write: (home) =>
      writeRel(
        home,
        ".claude/projects/corrupt/tail_space.jsonl",
        CLAUDE_HEALTHY("m_tail", "claude-sonnet-4-5", "/work/tail").trimEnd() + " ",
      ),
  },
  overflow_single: {
    root: "jsonl",
    expected: 1,
    write: (home) =>
      writeRel(
        home,
        ".claude/projects/corrupt/overflow_single.jsonl",
        '{"message":{"model":"unknown-model","id":"m_ov1","usage":{"input_tokens":18446744073709551615,"output_tokens":1}},"timestamp":"2026-01-02T03:04:05Z","cwd":"/work/ov","requestId":"r_ov1"}\n',
      ),
  },
  overflow_add: {
    root: "jsonl",
    expected: 2,
    write: (home) =>
      writeRel(
        home,
        ".claude/projects/corrupt/overflow_add.jsonl",
        '{"message":{"model":"unknown-model","id":"m_ov2a","usage":{"input_tokens":18446744073709551615,"output_tokens":0}},"timestamp":"2026-01-02T03:04:05Z","cwd":"/work/ov","requestId":"r_ov2a"}\n' +
          '{"message":{"model":"unknown-model","id":"m_ov2b","usage":{"input_tokens":18446744073709551615,"output_tokens":0}},"timestamp":"2026-01-02T03:04:06Z","cwd":"/work/ov","requestId":"r_ov2b"}\n',
      ),
  },
  huge_cost_pi: {
    root: "jsonl",
    expected: 2,
    write: (home) =>
      writeRel(
        home,
        ".pi/agent/sessions/huge/huge_cost.jsonl",
        [
          '{"type":"session","id":"sess_hc","cwd":"/work/hc"}',
          '{"type":"message","id":"hc1","timestamp":"2026-01-02T03:04:05Z","message":{"role":"assistant","model":"unknown-model","usage":{"input":10,"output":5,"cost":{"total":1e308}},"responseId":"hc1"}}',
          '{"type":"message","id":"hc2","timestamp":"2026-01-02T03:04:06Z","message":{"role":"assistant","model":"unknown-model","usage":{"input":10,"output":5,"cost":{"total":1e308}},"responseId":"hc2"}}',
        ].join("\n") + "\n",
      ),
  },
  zstd_garbage: {
    root: "jsonl",
    expected: 0,
    write: (home) =>
      writeRel(
        home,
        ".claude/projects/corrupt/zstd_garbage.jsonl.zst",
        Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x67, 0x61, 0x72, 0x62, 0x61, 0x67, 0x65]),
      ),
  },
  zstd_truncated: {
    root: "jsonl",
    expected: 0,
    write: (home) =>
      writeRel(
        home,
        ".claude/projects/corrupt/zstd_truncated.jsonl.zst",
        ZSTD_TRUNCATED,
      ),
  },
  zstd_valid: {
    root: "jsonl",
    expected: 1,
    write: (home) => writeRel(home, ".claude/projects/corrupt/zstd_valid.jsonl.zst", ZSTD_VALID),
  },
  db_zero: {
    root: "db",
    expected: 0,
    write: (home) => writeFileSync(freshDbPath(home), Buffer.alloc(0)),
  },
  db_garbage: {
    root: "db",
    expected: 0,
    write: (home) => writeFileSync(freshDbPath(home), Buffer.from("\x00\x01\x02garbage not sqlite")),
  },
  db_wrong_schema: {
    root: "db",
    expected: 0,
    write: (home) => {
      const db = new Database(freshDbPath(home));
      db.run("CREATE TABLE foo (x TEXT)");
      db.run("INSERT INTO foo VALUES (?)", ["bar"]);
      db.close();
    },
  },
  db_truncated: {
    root: "db",
    expected: 0,
    write: (home) => {
      makeSessionDb(home, [["s_trunc", "/work/a", "m", 0.1, 10, 5]]);
      const dbPath = join(home, ".local/share/opencode/opencode.db");
      const bytes = readFileSync(dbPath);
      writeFileSync(dbPath, bytes.subarray(0, Math.min(200, bytes.length)));
    },
  },
  db_hostile: {
    root: "db",
    expected: 1,
    write: (home) =>
      makeSessionDb(home, [
        ["s_hostile", "/work/evil\u001b[2Jproj\r\nline\t😀", "evil\u001b[31mmodel\u001b[0m\t\n", 0.5, 10, 5],
      ]),
  },
};

interface RunSpec {
  id: string;
  args: string[];
  useHome: boolean;
  expect: "ok" | "err";
  isJson: boolean;
  plainView: boolean;
  command: string;
  unfiltered: boolean;
}

function ok(id: string, args: string[], isJson: boolean, unfiltered = true): RunSpec {
  return { id, args, useHome: true, expect: "ok", isJson, plainView: true, command: args[0] ?? "", unfiltered };
}

function err(id: string, args: string[], useHome = true): RunSpec {
  return { id, args, useHome, expect: "err", isJson: false, plainView: false, command: "", unfiltered: false };
}

const RUN_SPECS: RunSpec[] = [
  ok("json_daily", ["daily", "--json"], true),
  ok("json_monthly", ["monthly", "--json"], true),
  ok("json_models", ["models", "--json"], true),
  ok("json_projects", ["projects", "--json"], true),
  ok("json_harnesses", ["harnesses", "--json"], true),
  ok("json_today", ["today", "--json"], true, false),
  ok("json_filtered", ["models", "--json", "--project", "evil"], true, false),
  ok("table_daily", ["daily"], false),
  ok("table_projects", ["projects"], false),
  ok("table_models", ["models"], false),
  ok("table_today", ["today"], false, false),
  err("err_unknown_command", ["bogus"]),
  err("err_unknown_flag", ["--bogus"]),
  err("err_unknown_short_flag", ["-Z"]),
  err("err_bad_since", ["--since", "2026-99-99"]),
  err("err_bad_until", ["--until", "not-a-date"]),
  err("err_bad_since_feb30", ["--since", "2026-02-30"]),
  err("err_unknown_harness", ["--harness", "bogus"]),
  err("err_extra_arg", ["daily", "extra"]),
  err("err_empty_arg", [""]),
  err("err_missing_home", ["--home"], false),
  err("err_missing_since", ["--since"], false),
  err("err_missing_until", ["--until"], false),
  err("err_missing_harness", ["--harness"], false),
  err("err_missing_project", ["--project"], false),
  err("err_missing_model", ["--model"], false),
];

const RUN_BY_ID = new Map(RUN_SPECS.map((s) => [s.id, s]));

interface RunResult {
  label: string;
  exit: number;
  stdout: string;
  stderr: string;
  stdoutUtf8: boolean;
  hasEsc: boolean;
  expect: "ok" | "err";
  isJson: boolean;
  plainView: boolean;
  command: string;
  unfiltered: boolean;
}

interface App {
  home: string;
  last: RunResult | null;
  present: Map<FixtureKind, number>;
}

interface Snap {
  fixtures: string[];
  expectedEvents: number;
  last: RunResult | null;
}

type Act = { op: "fixture"; kind: FixtureKind } | { op: "run"; spec: string };
type Reply = { wrote?: string; ran?: string };

function runPulse(home: string, spec: RunSpec): RunResult {
  const argv = [PULSE, ...spec.args];
  if (spec.useHome) argv.push("--home", home);
  const proc = Bun.spawnSync(argv, {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, HOME: home },
  });
  const outBytes = Buffer.from(proc.stdout ?? []);
  const errBytes = Buffer.from(proc.stderr ?? []);
  let stdoutUtf8 = true;
  let stdout = "";
  try {
    stdout = new TextDecoder("utf-8", { fatal: true }).decode(outBytes);
  } catch {
    stdoutUtf8 = false;
    stdout = outBytes.toString("utf8");
  }
  return {
    label: spec.id,
    exit: proc.exitCode ?? -999,
    stdout,
    stderr: errBytes.toString("utf8").replace(/0x[0-9a-fA-F]+/g, "0x?"),
    stdoutUtf8,
    hasEsc: outBytes.includes(0x1b),
    expect: spec.expect,
    isJson: spec.isJson,
    plainView: spec.plainView,
    command: spec.command,
    unfiltered: spec.unfiltered,
  };
}

const pulseHost = host<App, Act, Reply, Snap>({
  open() {
    const home = mkdtempSync(join(tmpdir(), "pulse-tear-"));
    return { home, last: null, present: new Map() };
  },
  act(app, action) {
    if (action.op === "fixture") {
      const fixture = FIXTURES[action.kind];
      if (fixture.root === "db") {
        for (const kind of [...app.present.keys()]) {
          if (FIXTURES[kind].root === "db") app.present.delete(kind);
        }
      }
      fixture.write(app.home);
      app.present.set(action.kind, fixture.expected);
      app.last = null;
      return { wrote: action.kind };
    }
    const spec = RUN_BY_ID.get(action.spec);
    if (!spec) throw new Error("unknown run spec: " + action.spec);
    app.last = runPulse(app.home, spec);
    return { ran: spec.id };
  },
  observe(app) {
    let expectedEvents = 0;
    for (const n of app.present.values()) expectedEvents += n;
    return {
      fixtures: [...app.present.keys()].sort(),
      expectedEvents,
      last: app.last,
    };
  },
  close(app) {
    if (existsSync(app.home)) rmSync(app.home, { recursive: true, force: true });
  },
});

export default test<Act, undefined, { pulse: typeof pulseHost }>({
  id: "cli-malformed",
  description:
    "pulse survives corrupt harness files, hostile names, and bad CLI flags with valid JSON and clean tables",
  maxSteps: 12,
  hosts: { pulse: pulseHost },
  choices(w): Choice<Act>[] {
    const snap = w.snapshots.pulse;
    const present = new Set(snap.fixtures);
    const out: Choice<Act>[] = [];
    for (const kind of Object.keys(FIXTURES) as FixtureKind[]) {
      if (!present.has(kind)) out.push(choice<Act>({ op: "fixture", kind }, 1));
    }
    for (const spec of RUN_SPECS) {
      const weight = spec.expect === "ok" ? 2 : 1;
      out.push(choice<Act>({ op: "run", spec: spec.id }, weight));
    }
    return out;
  },
  act(w, action) {
    w.hosts.pulse.send(action);
  },
  check(w) {
    const snap = w.snapshots.pulse;
    const last = snap.last;
    if (!last) return;

    const where = `${last.label} exit=${last.exit} stderr=${JSON.stringify(last.stderr.slice(0, 200))}`;

    // 1. Corrupted input or hostile CLI args must never trap the binary.
    assert(last.exit === 0 || last.exit === 1, "no-crash-exit", `${where}`);
    assert(!/blood trap|backtrace:/i.test(last.stderr), "no-blood-trap", `${where}`);
    if (last.expect === "ok") {
      assert(last.exit === 0, "valid-run-exit-zero", `${where}`);
      assert(last.stderr === "", "valid-run-stderr-empty", `${where}`);
    } else {
      assert(last.exit === 1, "invalid-run-exit-one", `${where}`);
      assert(last.stderr.startsWith("error:"), "invalid-run-helpful-stderr", `${where}`);
    }

    // 2. Stdout must be valid UTF-8, and --json must be strict JSON with no raw escapes.
    assert(last.stdoutUtf8, "stdout-valid-utf8", `${last.label}: stdout has invalid UTF-8`);
    if (last.isJson && last.expect === "ok") {
      assert(!last.hasEsc, "json-no-raw-esc", `${last.label}: raw ESC byte in JSON stdout`);
      let parsed: any;
      try {
        parsed = JSON.parse(last.stdout);
      } catch (e) {
        assert(false, "json-parse", `${last.label}: ${String(e)} stdout=${JSON.stringify(last.stdout.slice(0, 200))}`);
      }
      assert(parsed !== null && typeof parsed === "object" && !Array.isArray(parsed), "json-object", `${last.label}`);
      assert(Array.isArray(parsed.rows), "json-rows-array", `${last.label}`);
      assert(typeof parsed.total_events === "number", "json-total-events-number", `${last.label}: ${parsed.total_events}`);
      assert(
        typeof parsed.total_cost_usd === "number" && Number.isFinite(parsed.total_cost_usd),
        "json-total-cost-finite",
        `${last.label}: total_cost_usd=${JSON.stringify(parsed.total_cost_usd)}`,
      );
      assert(
        typeof parsed.total_cache_hit_pct === "number" && Number.isFinite(parsed.total_cache_hit_pct),
        "json-total-cache-pct-finite",
        `${last.label}: total_cache_hit_pct=${JSON.stringify(parsed.total_cache_hit_pct)}`,
      );
    }

    // 3. Table output must not carry raw control characters, ESC, C1, or BiDi/line hazards.
    if (!last.isJson && last.expect === "ok") {
      assert(!last.hasEsc, "table-no-raw-esc", `${last.label}: raw ESC byte in table stdout`);
      for (const ch of last.stdout) {
        const c = ch.codePointAt(0)!;
        const bad =
          (c < 0x20 && c !== 0x0a) ||
          c === 0x7f ||
          (c >= 0x80 && c <= 0x9f) ||
          c === 0x061c ||
          (c >= 0x200e && c <= 0x200f) ||
          (c >= 0x2028 && c <= 0x202e) ||
          (c >= 0x2066 && c <= 0x2069);
        assert(
          !bad,
          "table-no-control-chars",
          `${last.label}: U+${c.toString(16).padStart(4, "0")} in ${JSON.stringify(last.stdout.slice(0, 200))}`,
        );
      }
    }

    // 4. Healthy and recoverable events must survive; bad files must not add phantom events.
    if (last.isJson && last.unfiltered && last.plainView && last.expect === "ok" && last.command !== "today") {
      const parsed = JSON.parse(last.stdout);
      assert(
        parsed.total_events === snap.expectedEvents,
        "unfiltered-event-count",
        `${last.label}: expected ${snap.expectedEvents} events, got ${parsed.total_events}`,
      );
    }
  },
});
