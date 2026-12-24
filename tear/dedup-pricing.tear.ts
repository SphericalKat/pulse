import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";

const PULSE = fileURLToPath(new URL("../pulse", import.meta.url));

type TokenDetail = {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
};

type Row = {
  key: string;
  event_count: number;
  tokens: TokenDetail;
  total_tokens: number;
  cache_hit_pct: number;
  cost_usd: number;
  models: string[];
};

type Summary = {
  group_by: string;
  rows: Row[];
  total_events: number;
  total_tokens_detail: TokenDetail;
  total_tokens: number;
  total_cache_hit_pct: number;
  total_cost_usd: number;
};

type Action = { op: "basic" | "dedup" | "model-edge" | "format-edge" | "overflow" };

type Snap = {
  gen: number;
  scenario: string;
  errors?: Record<string, string>;
  views?: Record<string, Summary>;
  harness?: Array<{ key: string; summary: Summary }>;
  exact?: Array<{ date: string; summary: Summary }>;
  since?: Array<{ date: string; summary: Summary }>;
  projectFilters?: Array<{ key: string; summary: Summary }>;
  reversed?: Summary;
  models?: Summary;
  table?: string;
  formatJson?: Summary;
  overflow?: { status: number; error: string };
};

type App = {
  home: string;
  gen: number;
  scenario: string;
  cache: Snap | null;
};

const TOKEN_KEYS: Array<keyof TokenDetail> = [
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "reasoning_tokens",
];

function resetHome(home: string) {
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
}

function writeLines(path: string, lines: string[]) {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, lines.join("\n") + "\n");
}

function claudeLine(
  model: string,
  msgId: string,
  reqId: string,
  ts: string,
  cwd: string,
  usage: Record<string, number>,
): string {
  return JSON.stringify({
    message: { model, id: msgId, usage },
    timestamp: ts,
    cwd,
    requestId: reqId,
    uuid: `uuid-${msgId}`,
  });
}

function createOpenCodeDb(home: string, rows: Array<{
  id: string;
  directory: string;
  model: string;
  cost: number;
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  updated: number;
  created: number;
}>) {
  const dir = join(home, ".local/share/opencode");
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "opencode.db"));
  db.exec(
    `CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY,
      directory TEXT,
      model TEXT,
      cost REAL,
      tokens_input INTEGER,
      tokens_output INTEGER,
      tokens_reasoning INTEGER,
      tokens_cache_read INTEGER,
      tokens_cache_write INTEGER,
      time_updated INTEGER,
      time_created INTEGER
    );`,
  );
  const stmt = db.query("INSERT INTO session_v2 VALUES (?,?,?,?,?,?,?,?,?,?,?)");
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
      r.updated,
      r.created,
    );
  }
  db.close();
}

function writeBasic(home: string) {
  resetHome(home);
  const c1 = claudeLine(
    "anthropic/claude-sonnet-4-5-20250929",
    "msgA",
    "reqA",
    "2025-12-31T23:59:59Z",
    "/work/alpha",
    { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 500, cache_creation_input_tokens: 50 },
  );
  const c2 = claudeLine(
    "claude-opus-4.6",
    "msgB",
    "reqB",
    "2026-01-01T00:00:00Z",
    "/work/beta",
    { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 200, cache_creation_input_tokens: 0 },
  );
  const c3 = claudeLine(
    "claude-sonnet-4.5",
    "msgC",
    "reqC",
    "2026-01-31T23:59:59Z",
    "/work/alpha",
    { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  );
  const c4 = claudeLine(
    "openai/gpt-5.2-codex",
    "msgD",
    "reqD",
    "2026-02-01T00:00:00Z",
    "/work/beta",
    { input_tokens: 500, output_tokens: 50, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 },
  );
  writeLines(join(home, ".claude/projects/projA/s1.jsonl"), [c1, c2, c3, c4]);
  writeLines(join(home, ".claude/projects/projA/s2.jsonl"), [c1]);

  const codex = [
    JSON.stringify({
      timestamp: "2026-01-01T11:59:00Z",
      type: "session_meta",
      payload: { session_id: "sess-basic", cwd: "/work/beta" },
    }),
    JSON.stringify({
      timestamp: "2026-01-01T11:59:30Z",
      type: "turn_context",
      payload: { model: "openai/gpt-5-codex", cwd: "/work/beta" },
    }),
    JSON.stringify({
      timestamp: "2026-01-01T12:00:00Z",
      type: "token_usage_record",
      payload: {
        usage: {
          input_tokens: 2000,
          cached_input_tokens: 800,
          cache_write_input_tokens: 20,
          output_tokens: 200,
          reasoning_output_tokens: 10,
          total_tokens: 2200,
        },
        thread_token_usage: { total_tokens: 2200 },
      },
    }),
  ];
  writeLines(join(home, ".codex/sessions/2026/01/rollout.jsonl"), codex);
  writeLines(join(home, ".codex/sessions/2026/01/rollout-copy.jsonl"), codex);

  const pi = [
    JSON.stringify({ type: "session", id: "pi-basic", cwd: "/work/alpha" }),
    JSON.stringify({
      type: "message",
      id: "pi-top-1",
      timestamp: "2026-01-01T06:00:00Z",
      message: {
        role: "assistant",
        model: "claude-haiku-4-5-20251001",
        usage: {
          input: 300,
          output: 30,
          cacheRead: 100,
          cacheWrite: 0,
          reasoning: 0,
          cost: { total: 0.0123 },
        },
        responseId: "resp-basic",
      },
    }),
  ];
  writeLines(join(home, ".pi/agent/sessions/pi.jsonl"), pi);
  writeLines(join(home, ".pi/agent/sessions/pi-copy.jsonl"), pi);

  const dsh = [
    JSON.stringify({ type: "session", version: 4, id: "dsh-basic", cwd: "/work/beta" }),
    JSON.stringify({
      type: "assistant/message",
      seq: 1,
      time: Date.parse("2026-02-01T06:00:00Z"),
      data: {
        message: { role: "assistant", id: "dsh-msg-basic", source: { model: "deepseek/deepseek-v4" } },
        usage: { inputTokens: 400, outputTokens: 40, cacheReadTokens: 200, cacheWriteTokens: 0 },
      },
    }),
  ];
  writeLines(join(home, ".dsh/sessions/dsh.jsonl"), dsh);
  writeLines(join(home, ".dsh/sessions/dsh-copy.jsonl"), dsh);

  createOpenCodeDb(home, [
    {
      id: "ses-basic",
      directory: "/work/alpha",
      model: JSON.stringify({ id: "claude-sonnet-4-5", providerID: "anthropic" }),
      cost: 0,
      input: 1000,
      output: 100,
      reasoning: 0,
      cacheRead: 500,
      cacheWrite: 50,
      updated: Date.parse("2026-01-01T18:00:00Z"),
      created: Date.parse("2026-01-01T17:00:00Z"),
    },
  ]);
}

function writeDedup(home: string) {
  resetHome(home);
  const dup = claudeLine(
    "claude-sonnet-4-5",
    "dup-msg",
    "dup-req",
    "2026-01-02T03:04:05Z",
    "/work/dedup",
    { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 },
  );
  writeLines(join(home, ".claude/projects/projA/a.jsonl"), [dup, dup]);
  writeLines(join(home, ".claude/projects/projA/b.jsonl"), [dup]);
  const sharedClaude = claudeLine(
    "claude-sonnet-4-5",
    "shared",
    "",
    "2026-01-02T04:00:00Z",
    "/work/dedup",
    { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  );
  writeLines(join(home, ".claude/projects/projA/c.jsonl"), [sharedClaude]);
  const piShared = [
    JSON.stringify({ type: "session", id: "pi-dup", cwd: "/work/dedup" }),
    JSON.stringify({
      type: "message",
      id: "pi-top-dup",
      timestamp: "2026-01-02T05:00:00Z",
      message: {
        role: "assistant",
        model: "claude-sonnet-4-5",
        usage: { input: 20, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
        responseId: "shared",
      },
    }),
  ];
  writeLines(join(home, ".pi/agent/sessions/pi.jsonl"), piShared);
  writeLines(join(home, ".pi/agent/sessions/pi-copy.jsonl"), piShared);
}

function writeModelEdge(home: string) {
  resetHome(home);
  const models = [
    // Documented normalization variants that must collapse and price correctly.
    "claude-sonnet-4-5",
    "anthropic/claude-sonnet-4-5-20250929",
    "claude-sonnet-4.5",
    "claude-opus-4-5",
    "claude-opus-4.6-20260101",
    "openai/gpt-5.2-codex",
    "gpt-5.2-codex-2025-09-15",
    "google/gemini-2.5-pro@20250101",
    "deepseek/deepseek-v4",
    // Real-world provider-prefixed Claude IDs and suffix-order variants.
    "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "claude-sonnet-4-5-latest-20250929",
    // Versioned GPT-5.2 variants.
    "gpt-5.2",
    "gpt-5.2-mini",
    "gpt-5.2-pro",
  ];
  const lines = models.map((model, i) =>
    claudeLine(
      model,
      `model-${i}`,
      `model-req-${i}`,
      "2026-01-02T03:04:05Z",
      "/work/models",
      { input_tokens: 1_000_000, output_tokens: 0 },
    ),
  );
  writeLines(join(home, ".claude/projects/projA/models.jsonl"), lines);
}

function writeFormatEdge(home: string) {
  resetHome(home);
  const line = claudeLine(
    "unknown-model",
    "fmt-1",
    "fmt-req-1",
    "2026-01-02T03:04:05Z",
    "/work/format",
    { input_tokens: 999_950_000_000, output_tokens: 0 },
  );
  writeLines(join(home, ".claude/projects/projA/format.jsonl"), [line]);
}

function writeOverflow(home: string) {
  resetHome(home);
  const line = claudeLine(
    "unknown-model",
    "over-1",
    "over-req-1",
    "2026-01-02T03:04:05Z",
    "/work/overflow",
    {
      input_tokens: 9_000_000_000_000_000_000,
      output_tokens: 0,
      cache_read_input_tokens: 9_000_000_000_000_000_000,
      cache_creation_input_tokens: 9_000_000_000_000_000_000,
    },
  );
  writeLines(join(home, ".claude/projects/projA/overflow.jsonl"), [line]);
}

function pulseJson(home: string, args: string[]): { ok: boolean; summary?: Summary; error?: string } {
  const r = spawnSync(PULSE, [...args, "--home", home, "--json"], { encoding: "utf8" });
  if (r.status !== 0) {
    return { ok: false, error: `${r.status}:${(r.stderr || "").split("\n")[0].slice(0, 160)}` };
  }
  try {
    return { ok: true, summary: JSON.parse(r.stdout) as Summary };
  } catch {
    return { ok: false, error: "invalid JSON" };
  }
}

function collectInvariants(home: string, dates: string[], projects: string[]): Partial<Snap> {
  const errors: Record<string, string> = {};
  const views: Record<string, Summary> = {};
  for (const view of ["daily", "monthly", "models", "projects", "harnesses"]) {
    const r = pulseJson(home, [view]);
    if (r.ok && r.summary) views[view] = r.summary;
    else errors[`view:${view}`] = r.error ?? "failed";
  }
  const harness: Array<{ key: string; summary: Summary }> = [];
  for (const key of ["claude", "codex", "opencode", "pi", "dsh"]) {
    const r = pulseJson(home, ["harnesses", "--harness", key]);
    if (r.ok && r.summary) harness.push({ key, summary: r.summary });
    else errors[`harness:${key}`] = r.error ?? "failed";
  }
  const exact: Array<{ date: string; summary: Summary }> = [];
  const since: Array<{ date: string; summary: Summary }> = [];
  for (const date of dates) {
    const e = pulseJson(home, ["daily", "--since", date, "--until", date]);
    if (e.ok && e.summary) exact.push({ date, summary: e.summary });
    else errors[`exact:${date}`] = e.error ?? "failed";
    const s = pulseJson(home, ["daily", "--since", date]);
    if (s.ok && s.summary) since.push({ date, summary: s.summary });
    else errors[`since:${date}`] = s.error ?? "failed";
  }
  const projectFilters: Array<{ key: string; summary: Summary }> = [];
  for (const key of projects) {
    const p = pulseJson(home, ["daily", "--project", key]);
    if (p.ok && p.summary) projectFilters.push({ key, summary: p.summary });
    else errors[`project:${key}`] = p.error ?? "failed";
  }
  const rev = pulseJson(home, ["daily", "--since", "2026-12-31", "--until", "2026-01-01"]);
  if (!rev.ok || !rev.summary) errors["reversed"] = rev.error ?? "failed";
  return {
    errors,
    views,
    harness,
    exact,
    since,
    projectFilters,
    reversed: rev.summary,
  };
}

function approx(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
}

function checkInvariants(snap: Snap) {
  const errors = snap.errors ?? {};
  const errorKeys = Object.keys(errors);
  assert(errorKeys.length === 0, "pulse-command-ok", errorKeys.length ? `${errorKeys[0]}: ${errors[errorKeys[0]]}` : "");
  const views = snap.views!;
  const base = views.daily;
  assert(base !== undefined, "daily-view-present");

  for (const view of ["daily", "monthly", "models", "projects", "harnesses"]) {
    const s = views[view];
    assert(s !== undefined, `view-present-${view}`);
    assert(s.total_events === base.total_events, `events-conserved-${view}`, `${view}: ${s.total_events} != ${base.total_events}`);
    assert(s.total_tokens === base.total_tokens, `tokens-conserved-${view}`, `${view}: ${s.total_tokens} != ${base.total_tokens}`);
    assert(approx(s.total_cost_usd, base.total_cost_usd), `cost-conserved-${view}`, `${view}: ${s.total_cost_usd} != ${base.total_cost_usd}`);
    for (const k of TOKEN_KEYS) {
      assert(
        s.total_tokens_detail[k] === base.total_tokens_detail[k],
        `detail-conserved-${view}-${k}`,
        `${view}: ${s.total_tokens_detail[k]} != ${base.total_tokens_detail[k]}`,
      );
    }
    assert(
      Number.isFinite(s.total_cache_hit_pct) && s.total_cache_hit_pct >= 0 && s.total_cache_hit_pct <= 100,
      `total-cache-pct-range-${view}`,
      `${view}: ${s.total_cache_hit_pct}`,
    );
    assert(
      s.total_tokens ===
        s.total_tokens_detail.input_tokens +
          s.total_tokens_detail.output_tokens +
          s.total_tokens_detail.cache_read_tokens +
          s.total_tokens_detail.cache_write_tokens,
      `total-token-sum-${view}`,
      `${view}: ${s.total_tokens}`,
    );
    let events = 0;
    let tokens = 0;
    let cost = 0;
    const detail: TokenDetail = {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
    };
    for (const row of s.rows) {
      events += row.event_count;
      tokens += row.total_tokens;
      cost += row.cost_usd;
      for (const k of TOKEN_KEYS) detail[k] += row.tokens[k];
      assert(
        Number.isFinite(row.cache_hit_pct) && row.cache_hit_pct >= 0 && row.cache_hit_pct <= 100,
        `row-cache-pct-range-${view}`,
        `${view}/${row.key}: ${row.cache_hit_pct}`,
      );
      assert(
        row.total_tokens ===
          row.tokens.input_tokens + row.tokens.output_tokens + row.tokens.cache_read_tokens + row.tokens.cache_write_tokens,
        `row-token-sum-${view}`,
        `${view}/${row.key}: ${row.total_tokens}`,
      );
    }
    assert(events === s.total_events, `row-events-sum-${view}`, `${view}: ${events} != ${s.total_events}`);
    assert(tokens === s.total_tokens, `row-tokens-sum-${view}`, `${view}: ${tokens} != ${s.total_tokens}`);
    assert(approx(cost, s.total_cost_usd), `row-cost-sum-${view}`, `${view}: ${cost} != ${s.total_cost_usd}`);
    for (const k of TOKEN_KEYS) {
      assert(detail[k] === s.total_tokens_detail[k], `row-detail-sum-${view}-${k}`, `${view}: ${detail[k]} != ${s.total_tokens_detail[k]}`);
    }
  }

  let harnessEvents = 0;
  let harnessTokens = 0;
  let harnessCost = 0;
  for (const h of snap.harness!) {
    harnessEvents += h.summary.total_events;
    harnessTokens += h.summary.total_tokens;
    harnessCost += h.summary.total_cost_usd;
    for (const row of h.summary.rows) {
      assert(row.key === h.key, `harness-row-key-${h.key}`, `got ${row.key}`);
    }
  }
  assert(harnessEvents === base.total_events, "harness-partition-events", `${harnessEvents} != ${base.total_events}`);
  assert(harnessTokens === base.total_tokens, "harness-partition-tokens", `${harnessTokens} != ${base.total_tokens}`);
  assert(approx(harnessCost, base.total_cost_usd), "harness-partition-cost", `${harnessCost} != ${base.total_cost_usd}`);

  const dailyByKey = new Map(base.rows.map((r) => [r.key, r]));
  for (const e of snap.exact!) {
    const row = dailyByKey.get(e.date);
    assert(row !== undefined, `daily-row-exists-${e.date}`);
    assert(e.summary.total_events === row.event_count, `exact-date-events-${e.date}`, `${e.summary.total_events} != ${row.event_count}`);
    assert(e.summary.total_tokens === row.total_tokens, `exact-date-tokens-${e.date}`, `${e.summary.total_tokens} != ${row.total_tokens}`);
    assert(approx(e.summary.total_cost_usd, row.cost_usd), `exact-date-cost-${e.date}`, `${e.summary.total_cost_usd} != ${row.cost_usd}`);
    assert(e.summary.rows.length === 1 && e.summary.rows[0].key === e.date, `exact-date-single-row-${e.date}`, JSON.stringify(e.summary.rows.map((r) => r.key)));
  }

  for (const s of snap.since!) {
    let expEvents = 0;
    let expTokens = 0;
    let expCost = 0;
    for (const row of base.rows) {
      if (row.key !== "unknown" && row.key >= s.date) {
        expEvents += row.event_count;
        expTokens += row.total_tokens;
        expCost += row.cost_usd;
      }
    }
    assert(s.summary.total_events === expEvents, `since-inclusive-events-${s.date}`, `${s.summary.total_events} != ${expEvents}`);
    assert(s.summary.total_tokens === expTokens, `since-inclusive-tokens-${s.date}`, `${s.summary.total_tokens} != ${expTokens}`);
    assert(approx(s.summary.total_cost_usd, expCost), `since-inclusive-cost-${s.date}`, `${s.summary.total_cost_usd} != ${expCost}`);
  }

  const projectRows = new Map(views.projects.rows.map((r) => [r.key, r]));
  for (const p of snap.projectFilters!) {
    const row = projectRows.get(p.key);
    assert(row !== undefined, `project-row-exists-${p.key}`);
    assert(p.summary.total_events === row.event_count, `project-filter-events-${p.key}`, `${p.summary.total_events} != ${row.event_count}`);
    assert(p.summary.total_tokens === row.total_tokens, `project-filter-tokens-${p.key}`, `${p.summary.total_tokens} != ${row.total_tokens}`);
    assert(approx(p.summary.total_cost_usd, row.cost_usd), `project-filter-cost-${p.key}`, `${p.summary.total_cost_usd} != ${row.cost_usd}`);
  }

  assert(snap.reversed!.total_events === 0, "reversed-range-empty-events", `${snap.reversed!.total_events}`);
  assert(snap.reversed!.rows.length === 0, "reversed-range-empty-rows", `${snap.reversed!.rows.length}`);
}

function checkBasic(snap: Snap) {
  checkInvariants(snap);
  const base = snap.views!.daily;
  assert(base.total_events === 8, "basic-dedup-events", `${base.total_events}`);
  assert(base.total_tokens === 7450, "basic-total-tokens", `${base.total_tokens}`);
  assert(base.total_tokens_detail.input_tokens === 4400, "basic-input-tokens", `${base.total_tokens_detail.input_tokens}`);
  assert(base.total_tokens_detail.output_tokens === 520, "basic-output-tokens", `${base.total_tokens_detail.output_tokens}`);
  assert(base.total_tokens_detail.cache_read_tokens === 2400, "basic-cache-read-tokens", `${base.total_tokens_detail.cache_read_tokens}`);
  assert(base.total_tokens_detail.cache_write_tokens === 130, "basic-cache-write-tokens", `${base.total_tokens_detail.cache_write_tokens}`);
  assert(base.total_tokens_detail.reasoning_tokens === 10, "basic-reasoning-tokens", `${base.total_tokens_detail.reasoning_tokens}`);
  assert(Math.abs(base.total_cost_usd - 0.027476) < 1e-9, "basic-total-cost", `${base.total_cost_usd}`);
  const dayCounts = new Map(base.rows.map((r) => [r.key, r.event_count]));
  assert(dayCounts.get("2025-12-31") === 1, "basic-day-2025-12-31", `${dayCounts.get("2025-12-31")}`);
  assert(dayCounts.get("2026-01-01") === 4, "basic-day-2026-01-01", `${dayCounts.get("2026-01-01")}`);
  assert(dayCounts.get("2026-01-31") === 1, "basic-day-2026-01-31", `${dayCounts.get("2026-01-31")}`);
  assert(dayCounts.get("2026-02-01") === 2, "basic-day-2026-02-01", `${dayCounts.get("2026-02-01")}`);
  const monthCounts = new Map(snap.views!.monthly.rows.map((r) => [r.key, r.event_count]));
  assert(monthCounts.get("2025-12") === 1, "basic-month-2025-12", `${monthCounts.get("2025-12")}`);
  assert(monthCounts.get("2026-01") === 5, "basic-month-2026-01", `${monthCounts.get("2026-01")}`);
  assert(monthCounts.get("2026-02") === 2, "basic-month-2026-02", `${monthCounts.get("2026-02")}`);
}

function checkDedup(snap: Snap) {
  checkInvariants(snap);
  const base = snap.views!.daily;
  assert(base.total_events === 3, "dedup-events-not-doubled", `${base.total_events}`);
  assert(base.total_tokens === 165, "dedup-tokens-not-doubled", `${base.total_tokens}`);
  assert(Math.abs(base.total_cost_usd - 0.00056475) < 1e-9, "dedup-cost-not-doubled", `${base.total_cost_usd}`);
  const harness = new Map(snap.harness!.map((h) => [h.key, h.summary.total_events]));
  assert(harness.get("claude") === 2, "dedup-claude-events", `${harness.get("claude")}`);
  assert(harness.get("pi") === 1, "dedup-pi-events", `${harness.get("pi")}`);
}

function checkModelEdge(snap: Snap) {
  const s = snap.models;
  assert(s !== undefined, "models-view-present");
  const rows = new Map(s.rows.map((r) => [r.key, r]));
  const opus = rows.get("claude-opus-4-5");
  assert(opus !== undefined && opus.event_count === 1, "model-opus-normalization", `keys=${[...rows.keys()].join(",")}`);
  assert(opus !== undefined && approx(opus.cost_usd, 5.0), "model-opus-pricing", `${opus?.cost_usd}`);
  const opus6 = rows.get("claude-opus-4-6");
  assert(opus6 !== undefined && opus6.event_count === 1 && approx(opus6.cost_usd, 5.0), "model-opus46-pricing", `${opus6?.cost_usd}`);
  const codex = rows.get("gpt-5.2-codex");
  assert(codex !== undefined && codex.event_count === 2, "model-gpt52-codex-normalization", `keys=${[...rows.keys()].join(",")}`);
  assert(codex !== undefined && approx(codex.cost_usd, 3.5), "model-gpt52-codex-pricing", `${codex?.cost_usd}`);
  const gemini = rows.get("gemini-2.5-pro");
  assert(gemini !== undefined && gemini.event_count === 1 && approx(gemini.cost_usd, 1.25), "model-gemini-pricing", `${gemini?.cost_usd}`);
  const deepseek = rows.get("deepseek-v4");
  assert(deepseek !== undefined && deepseek.event_count === 1 && approx(deepseek.cost_usd, 0.27), "model-deepseek-pricing", `${deepseek?.cost_usd}`);

  const sonnet = rows.get("claude-sonnet-4-5");
  assert(
    sonnet !== undefined && sonnet.event_count === 5,
    "model-sonnet-normalization",
    `expected 5 sonnet-4-5 events (provider-prefixed + suffix-order variants), rows=${JSON.stringify([...rows.entries()].map(([k, r]) => [k, r.event_count, r.cost_usd]))}`,
  );
  assert(sonnet !== undefined && approx(sonnet.cost_usd, 15.0), "model-sonnet-pricing", `${sonnet?.cost_usd}`);

  const full = rows.get("gpt-5.2");
  const mini = rows.get("gpt-5.2-mini");
  const pro = rows.get("gpt-5.2-pro");
  assert(full !== undefined && mini !== undefined && pro !== undefined, "model-gpt52-rows", `keys=${[...rows.keys()].join(",")}`);
  assert(mini !== undefined && full !== undefined && mini.cost_usd < full.cost_usd, "model-gpt52-mini-cheaper", `mini=${mini?.cost_usd} full=${full?.cost_usd}`);
  assert(pro !== undefined && full !== undefined && pro.cost_usd > full.cost_usd, "model-gpt52-pro-pricier", `pro=${pro?.cost_usd} full=${full?.cost_usd}`);
}

function checkFormatEdge(snap: Snap) {
  assert(snap.formatJson !== undefined, "format-json-present");
  assert(snap.formatJson.total_tokens === 999_950_000_000, "format-json-token-total", `${snap.formatJson.total_tokens}`);
  const table = snap.table ?? "";
  const totalLine = table.split("\n").find((l) => l.startsWith("TOTAL")) ?? "";
  assert(
    !table.includes("1000B") && totalLine.includes("1T"),
    "tokens-promote-terabyte",
    `expected 1T, got TOTAL line: ${totalLine.trim()}`,
  );
}

function checkOverflow(snap: Snap) {
  const o = snap.overflow;
  assert(o !== undefined, "overflow-snapshot-present");
  assert(o.status === 0, "no-token-overflow-trap", `pulse exited ${o.status}: ${o.error}`);
}

const pulse = host<App, Action, unknown, Snap>({
  open() {
    const home = mkdtempSync(join(tmpdir(), "pulse-tear-"));
    return { home, gen: 0, scenario: "empty", cache: null };
  },
  act(app, action) {
    if (action.op === "basic") writeBasic(app.home);
    else if (action.op === "dedup") writeDedup(app.home);
    else if (action.op === "model-edge") writeModelEdge(app.home);
    else if (action.op === "format-edge") writeFormatEdge(app.home);
    else writeOverflow(app.home);
    app.gen += 1;
    app.scenario = action.op;
    app.cache = null;
  },
  observe(app) {
    if (app.cache && app.cache.gen === app.gen) return app.cache;
    let snap: Snap = { gen: app.gen, scenario: app.scenario };
    if (app.scenario === "basic") {
      snap = {
        ...snap,
        ...collectInvariants(app.home, ["2025-12-31", "2026-01-01", "2026-01-31", "2026-02-01"], ["/work/alpha", "/work/beta"]),
      };
    } else if (app.scenario === "dedup") {
      snap = {
        ...snap,
        ...collectInvariants(app.home, ["2026-01-02"], ["/work/dedup"]),
      };
    } else if (app.scenario === "model-edge") {
      const m = pulseJson(app.home, ["models"]);
      snap.models = m.summary;
      if (!m.ok) snap.errors = { models: m.error ?? "failed" };
    } else if (app.scenario === "format-edge") {
      const r = spawnSync(PULSE, ["daily", "--home", app.home], { encoding: "utf8" });
      const j = pulseJson(app.home, ["daily"]);
      snap.table = r.stdout;
      snap.formatJson = j.summary;
      if (r.status !== 0 || !j.ok) snap.errors = { "format-edge": `${r.status}:${(r.stderr || "").split("\n")[0]}` };
    } else if (app.scenario === "overflow") {
      const r = spawnSync(PULSE, ["daily", "--home", app.home, "--json"], { encoding: "utf8" });
      snap.overflow = {
        status: r.status ?? -1,
        error: (r.stderr || "").split("\n")[0].slice(0, 160),
      };
    }
    app.cache = snap;
    return snap;
  },
  close(app) {
    rmSync(app.home, { recursive: true, force: true });
  },
});

export default test<Action, undefined, { pulse: typeof pulse }>({
  id: "dedup-pricing",
  maxSteps: 3,
  hosts: { pulse },
  choices(): Choice<Action>[] {
    return [
      choice<Action>({ op: "format-edge" }, 1000),
      choice<Action>({ op: "basic" }, 100),
      choice<Action>({ op: "dedup" }, 50),
      choice<Action>({ op: "overflow" }, 20),
      choice<Action>({ op: "model-edge" }, 1),
    ];
  },
  act(w, action) {
    w.hosts.pulse.send(action);
  },
  check(w) {
    const snap = w.snapshots.pulse;
    if (snap.scenario === "empty") return;
    if (snap.errors && Object.keys(snap.errors).length > 0 && snap.scenario !== "overflow") {
      const key = Object.keys(snap.errors)[0];
      assert(false, "pulse-command-ok", `${key}: ${snap.errors[key]}`);
    }
    if (snap.scenario === "basic") checkBasic(snap);
    else if (snap.scenario === "dedup") checkDedup(snap);
    else if (snap.scenario === "model-edge") checkModelEdge(snap);
    else if (snap.scenario === "format-edge") checkFormatEdge(snap);
    else if (snap.scenario === "overflow") checkOverflow(snap);
  },
});
