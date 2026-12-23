import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Store, type AttemptRecord, type Task } from "../src/store.js";
import { buildReport, renderReport } from "../src/report.js";
import { renderReportHtml } from "../src/report-html.js";
import { previewRoute } from "../src/routing-preview.js";
import { parseOutcome } from "../src/adapters.js";
import { configSchema, privateDir, taskSchema } from "../src/config.js";

const NOW = Date.parse("2026-11-25T12:00:00Z");
const HOUR = 3600_000;
// Private task content that must never reach a report.
const SECRET = {
  goal: "SECRET-GOAL rotate prod keys",
  cwd: "/Users/someone/SECRET-REPO",
  summary: "SECRET-SUMMARY worker output",
  error: "SECRET-ERROR stack trace",
  reason: "Capability advantage: SECRET-REASON",
  capabilityReason: "SECRET-REASON",
  session: "SECRET-SESSION",
};
function attempt(
  overrides: Partial<AttemptRecord> & Pick<AttemptRecord, "agent">,
): AttemptRecord {
  return {
    attempt: 1,
    provider: `${overrides.agent}-primary`,
    requestedModel: null,
    resolvedModel: null,
    startedAt: NOW - HOUR,
    finishedAt: NOW - HOUR + 30_000,
    durationMs: 30_000,
    outcome: "success",
    routing: "preference",
    usageAtStart: { quality: "unknown" },
    ...overrides,
  };
}
function seed(store: Store, task: Partial<Task> & { createdAt: number }) {
  const id = randomUUID();
  const full: Task = {
    id,
    input: {
      goal: SECRET.goal,
      cwd: SECRET.cwd,
      files: ["SECRET-FILE.ts"],
      acceptanceChecks: [],
      taskType: "implementation",
      capabilityReason: SECRET.capabilityReason,
      idempotencyKey: id,
    },
    status: "completed",
    updatedAt: task.createdAt,
    attempts: 0,
    delivery: "acknowledged",
    summary: SECRET.summary,
    error: SECRET.error,
    reason: SECRET.reason,
    workerSessionId: SECRET.session,
    ...task,
  };
  store.db
    .prepare("INSERT INTO tasks VALUES(?,?,?)")
    .run(id, id, JSON.stringify(full));
  return full;
}
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dispatcher-report-")));
  const state = join(root, "state");
  const store = new Store(state);
  // New record with an observed model and recorded timing.
  seed(store, {
    createdAt: NOW - 2 * HOUR,
    agent: "claude",
    attempts: 1,
    attemptLog: [
      attempt({
        agent: "claude",
        observedModel: "claude-opus-5-5",
        startedAt: NOW - 2 * HOUR,
        tokens: 150,
      }),
    ],
  });
  // Quota on Claude then Codex fallback with only a resolved (configured) model.
  seed(store, {
    createdAt: NOW - 3 * HOUR,
    agent: "codex",
    attempts: 2,
    attemptLog: [
      attempt({
        agent: "claude",
        outcome: "quota",
        observedModel: "claude-opus-5-5",
        startedAt: NOW - 3 * HOUR,
        durationMs: 10_000,
      }),
      attempt({
        attempt: 2,
        agent: "codex",
        provider: "chatgpt-primary",
        resolvedModel: "gpt-6-codex",
        routing: "fallback",
        startedAt: NOW - 3 * HOUR + 20_000,
      }),
    ],
  });
  // Blocked by native permission with the CLI's own default model.
  seed(store, {
    createdAt: NOW - 6 * HOUR,
    agent: "antigravity",
    status: "blocked",
    attempts: 1,
    attemptLog: [
      attempt({
        agent: "antigravity",
        outcome: "permission",
        startedAt: NOW - 6 * HOUR,
      }),
    ],
  });
  // Legacy record (pre-metadata) with a recoverable attempt artifact: 3 days old.
  const legacy = seed(store, {
    createdAt: NOW - 72 * HOUR,
    agent: "opencode",
    status: "failed",
    attempts: 1,
  });
  writeFileSync(
    join(privateDir(join(state, "tasks", legacy.id)), "attempt-1.json"),
    JSON.stringify({
      agent: "opencode",
      code: 1,
      stdout: SECRET.summary,
      stderr: SECRET.error,
      outcome: { kind: "failure", summary: SECRET.summary },
    }),
  );
  // Legacy record with no artifact at all: agent recorded, attempt unattributable.
  seed(store, {
    createdAt: NOW - 30 * HOUR,
    agent: "cursor",
    status: "completed",
    attempts: 1,
  });
  // Outside every window.
  seed(store, {
    createdAt: NOW - 9 * 24 * HOUR,
    agent: "claude",
    attempts: 1,
    attemptLog: [attempt({ agent: "claude", startedAt: NOW - 9 * 24 * HOUR })],
  });
  // Provider-reported Codex windows, including 5h, and a manual Claude estimate.
  store.setUsage({
    agent: "codex",
    pool: "chatgpt-primary",
    quality: "measured",
    observedAt: NOW - 60_000,
    remainingPercent: 40,
    resetsAt: NOW + HOUR,
    note: SECRET.error,
    windows: [
      {
        id: "default",
        kind: "primary",
        windowMinutes: 300,
        remainingPercent: 40,
        resetsAt: NOW + HOUR,
      },
      {
        id: "default",
        kind: "secondary",
        windowMinutes: 10080,
        remainingPercent: 82,
        resetsAt: NOW + 72 * HOUR,
      },
    ],
  });
  store.setUsage({
    agent: "claude",
    pool: "claude-primary",
    quality: "estimated",
    observedAt: NOW - 2 * HOUR,
    remainingPercent: 50,
    note: SECRET.error,
    windows: [
      {
        id: "x",
        kind: "5h",
        windowMinutes: 300,
        remainingPercent: 99,
      },
    ],
  });
  const f = {
    root,
    state,
    store,
    legacy,
    cleanup: () => {
      if (f.store.db.isOpen) f.store.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  return f;
}
function assertNoPrivateContent(text: string, ids: string[]) {
  for (const value of [
    ...Object.values(SECRET),
    "SECRET",
    "SECRET-FILE",
    ...ids,
  ])
    assert.equal(text.includes(value), false, `report leaked ${value}`);
}

test("report distinguishes assignments from attempts and never fabricates historical models", () => {
  const f = fixture();
  try {
    const report = buildReport(f.store, NOW);
    const day = report.periods["24h"];
    assert.equal(day.tasks, 3);
    // Assignments: one task per final agent; the fallback task counts once, under Codex.
    assert.deepEqual(
      day.assignments.map((a) => [
        a.agent,
        a.provider,
        a.tasks,
        a.completed,
        a.blocked,
      ]),
      [
        ["antigravity", "antigravity-primary", 1, 0, 1],
        ["claude", "claude-primary", 1, 1, 0],
        ["codex", "chatgpt-primary", 1, 1, 0],
      ],
    );
    // Attempts: the Claude quota attempt counts even though the task was assigned to Codex.
    const claude = day.attempts.find((g) => g.agent === "claude")!;
    assert.equal(claude.model, "claude-opus-5-5");
    assert.equal(claude.modelSource, "observed");
    assert.equal(claude.attempts, 2);
    assert.equal(claude.totalTokens, 150);
    assert.equal(claude.attemptsWithTokens, 1);
    assert.equal(claude.successes, 1);
    assert.equal(claude.unavailable, 1);
    assert.equal(claude.meanDurationMs, 20_000);
    const codex = day.attempts.find((g) => g.agent === "codex")!;
    assert.equal(codex.model, "gpt-6-codex");
    assert.equal(codex.modelSource, "resolved");
    assert.equal(codex.retries, 1);
    assert.equal(codex.totalTokens, null);
    const agy = day.attempts.find((g) => g.agent === "antigravity")!;
    assert.equal(agy.model, "cli-default");
    assert.equal(agy.modelSource, "cli_default");
    assert.equal(agy.blocks, 1);
    assert.equal(
      day.attempts.reduce((s, g) => s + g.attempts, 0),
      4,
    );

    const week = report.periods["7d"];
    assert.equal(week.tasks, 5);
    assert.deepEqual(week.historical, {
      tasksWithoutAttemptMetadata: 2,
      attemptsFromArtifacts: 1,
      attemptsUnattributed: 1,
    });
    // Legacy artifact yields agent and outcome only; model and provider stay unknown.
    const legacy = week.attempts.find((g) => g.agent === "opencode")!;
    assert.deepEqual(
      [legacy.model, legacy.modelSource, legacy.provider, legacy.failures],
      ["unknown", "unknown", "unknown", 1],
    );
    assert.equal(legacy.meanDurationMs, null);
    const cursor = week.assignments.find((a) => a.agent === "cursor")!;
    assert.equal(cursor.provider, "unknown");
    assert.equal(
      week.attempts.some((g) => g.agent === "cursor"),
      false,
      "unattributed legacy attempts are not invented",
    );

    const text = renderReport(report);
    const json = JSON.stringify(report);
    const ids = f.store.all().map((t) => t.id);
    assertNoPrivateContent(text, ids);
    assertNoPrivateContent(json, ids);
    assert.match(text, /Last 24h/);
    assert.match(text, /Last 7d/);
    assert.match(text, /predate attempt metadata/);
  } finally {
    f.cleanup();
  }
});

test("allowance windows separate provider-reported figures from local task counts", () => {
  const f = fixture();
  try {
    const report = buildReport(f.store, NOW);
    const codex = report.allowance.find((a) => a.agent === "codex")!;
    assert.equal(codex.source, "provider_reported");
    assert.equal(codex.ageSeconds, 60);
    assert.deepEqual(
      codex.windows.map((w) => [w.label, w.remainingPercent]),
      [
        ["5h", 40],
        ["weekly", 82],
      ],
    );
    assert.deepEqual(codex.localAttempts, { "5h": 1, "24h": 1, "7d": 1 });
    // Manual estimates are labelled and never presented as provider windows.
    const claude = report.allowance.find((a) => a.agent === "claude")!;
    assert.equal(claude.source, "manual_estimate");
    assert.equal(claude.remainingPercent, 50);
    assert.deepEqual(claude.windows, []);
    assert.deepEqual(claude.localAttempts, { "5h": 2, "24h": 2, "7d": 2 });
    // No usage record: unknown allowance, not zero and not inferred from task counts.
    const opencode = report.allowance.find((a) => a.agent === "opencode")!;
    assert.equal(opencode.source, "none");
    assert.equal(opencode.remainingPercent, null);
    assert.deepEqual(opencode.windows, []);
    assert.equal(opencode.localAttempts["7d"], 1);
    const text = renderReport(report);
    assert.match(
      text,
      /Provider-reported windows:\n.*\n\s+codex\s+5h\s+-\s+40/,
    );
    assert.match(text, /task counts, not provider allowance/);
  } finally {
    f.cleanup();
  }
});

test("report CLI is read-only and renders no private task content", () => {
  const f = fixture();
  try {
    f.store.close();
    const before = readdirSync(f.state).sort();
    const cli = join(import.meta.dirname, "..", "dist", "src", "cli.js");
    const env = { ...process.env };
    delete env.AGENT_DISPATCHER_STATE;
    const text = execFileSync(
      process.execPath,
      [cli, "--state", f.state, "report"],
      { encoding: "utf8", env },
    );
    const json = execFileSync(
      process.execPath,
      [cli, "--state", f.state, "report", "--json"],
      { encoding: "utf8", env },
    );
    const parsed = JSON.parse(json);
    assert.ok(parsed.periods["24h"] && parsed.periods["7d"]);
    assert.match(text, /Assignments \(tasks by final agent\)/);
    // Opens SQLite read-only and never initializes config.
    assert.equal(existsSync(join(f.state, "config.json")), false);
    assert.deepEqual(
      readdirSync(f.state)
        .filter((n) => !/-(wal|shm)$/.test(n))
        .sort(),
      before.filter((n) => !/-(wal|shm)$/.test(n)),
    );
    const reopened = new Store(f.state, { readOnly: true });
    const ids = reopened.all().map((t) => t.id);
    reopened.close();
    assertNoPrivateContent(text, ids);
    assertNoPrivateContent(json, ids);
  } finally {
    f.cleanup();
  }
});

test("longer periods count jobs once and keep coordinator outcomes independent of delivery", () => {
  const f = fixture();
  try {
    const task = seed(f.store, {
      createdAt: NOW - 55 * 24 * HOUR,
      agent: "opencode",
    });
    const missing = seed(f.store, {
      createdAt: NOW - 55 * 24 * HOUR,
      agent: "opencode",
    });
    f.store.recordDisposition(task.id, "accepted");
    const first = f.store.recordDisposition(task.id, "applied");
    assert.deepEqual(
      f.store.recordDisposition(task.id, "applied").disposition,
      first.disposition,
    );
    assert.throws(() => f.store.recordDisposition(task.id, "rejected"));
    const blocked = seed(f.store, { createdAt: NOW - HOUR, status: "blocked" });
    assert.throws(() => f.store.recordDisposition(blocked.id, "accepted"));
    f.store.recordDisposition(blocked.id, "finished_elsewhere");

    const report = buildReport(f.store, NOW);
    assert.equal(report.periods["90d"].tasks, report.periods["30d"].tasks + 2);
    const openCode = report.periods["90d"].assignments.find(
      (g) => g.agent === "opencode",
    );
    assert.equal(openCode?.dispositions.applied, 1);
    assert.equal(openCode?.dispositions.unknown, 2);
    const day = report.periods["24h"];
    assert.equal(day.activeDays, 1);
    assert.equal(day.attempts.find((g) => g.agent === "codex")?.fallbacks, 1);
    assert.equal(day.attempts.find((g) => g.agent === "claude")?.quota, 1);
    assert.equal(
      day.assignments.find((g) => g.agent === "unassigned")?.preflightBlocks,
      1,
    );
    const html = renderReportHtml(report);
    assert.match(html, /90d/);
    assertNoPrivateContent(html, [task.id, missing.id]);
  } finally {
    f.cleanup();
  }
});

test("emergency preview requires credible pressure and an unavailable subscription route", () => {
  const f = fixture();
  try {
    const config = configSchema.parse({});
    const task = taskSchema.parse({
      cwd: SECRET.cwd,
      goal: SECRET.goal,
      capabilityReason: SECRET.capabilityReason,
      idempotencyKey: "emergency-preview",
    });
    const request = { urgentCompanyWork: true, claudeLow: false };
    // Cached 40% Codex and a manual Claude estimate are insufficient.
    assert.equal(
      previewRoute(f.store, config, task, request, NOW).bedrock
        .worthConsidering,
      false,
    );
    f.store.setUsage({
      agent: "codex",
      pool: "chatgpt-primary",
      quality: "measured",
      observedAt: NOW,
      remainingPercent: 25,
    });
    const stressed = previewRoute(f.store, config, task, request, NOW);
    assert.equal(stressed.bedrock.mode, "preview_only");
    assert.equal(stressed.bedrock.worthConsidering, true);
    assert.equal(
      previewRoute(f.store, config, task, request, NOW + HOUR).bedrock
        .worthConsidering,
      false,
    );
    assert.equal(
      previewRoute(
        f.store,
        config,
        { ...task, requiredAccess: ["connected_tools"] },
        request,
        NOW,
      ).bedrock.worthConsidering,
      false,
    );
    f.store.setMeta("auth:claude", "true");
    const alternative = previewRoute(f.store, config, task, request, NOW);
    assert.equal(alternative.liveAgent, "claude");
    assert.equal(alternative.bedrock.worthConsidering, false);
    assertNoPrivateContent(JSON.stringify(alternative), []);
  } finally {
    f.cleanup();
  }
});

test("observed model comes only from unambiguous structured provider output", () => {
  const ok = { code: 0, stderr: "" };
  const done = "Done\nDISPATCHER_STATUS: completed";
  assert.equal(
    parseOutcome("claude", {
      ...ok,
      stdout: JSON.stringify({
        result: done,
        modelUsage: { "claude-opus-5-5": { inputTokens: 1 } },
      }),
    }).model,
    "claude-opus-5-5",
  );
  // Several models (e.g. a helper model) are ambiguous: none is recorded.
  assert.equal(
    parseOutcome("claude", {
      ...ok,
      stdout: JSON.stringify({
        result: done,
        modelUsage: { "claude-opus-5-5": {}, "claude-haiku-5-5": {} },
      }),
    }).model,
    undefined,
  );
  // A model named only in worker text is never trusted.
  assert.equal(
    parseOutcome("claude", {
      ...ok,
      stdout: JSON.stringify({ result: `I am gpt-9\n${done}` }),
    }).model,
    undefined,
  );
  assert.equal(
    parseOutcome("opencode", {
      ...ok,
      stdout: [
        {
          type: "step_start",
          part: { providerID: "opencode-go", modelID: "minimax-m3" },
        },
        { type: "text", part: { text: done } },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n"),
    }).model,
    "opencode-go/minimax-m3",
  );
});

test("read-only store refuses to create missing state", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dispatcher-report-")));
  try {
    assert.throws(
      () => new Store(join(root, "absent"), { readOnly: true }),
      /No dispatcher state/,
    );
    assert.equal(existsSync(join(root, "absent")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy model recovery uses structured event fields and keeps private output out of reports", () => {
  const f = fixture();
  try {
    const record = seed(f.store, {
      createdAt: NOW - HOUR,
      agent: "claude",
      attempts: 1,
    });
    writeFileSync(
      join(privateDir(join(f.state, "tasks", record.id)), "attempt-1.json"),
      JSON.stringify({
        agent: "claude",
        code: 0,
        stdout: JSON.stringify({
          type: "result",
          result: SECRET.summary,
          modelUsage: { "claude-opus-5-7": { inputTokens: 12 } },
        }),
        outcome: { kind: "success", tokens: 12 },
      }),
    );
    const report = buildReport(f.store, NOW);
    const row = report.periods["24h"].attempts.find(
      (a) => a.model === "claude-opus-5-7",
    );
    assert.equal(row?.modelSource, "observed");
    assert.equal(row?.totalTokens, 12);
    assert.equal(row?.provider, "unknown");
    assertNoPrivateContent(JSON.stringify(report), [record.id]);
  } finally {
    f.cleanup();
  }
});

test("legacy report only joins an exact native session and matching worker checkout", () => {
  const f = fixture();
  try {
    const task = seed(f.store, {
      createdAt: NOW - HOUR,
      agent: "codex",
      attempts: 1,
    });
    const artifact = privateDir(join(f.state, "tasks", task.id));
    const worktree = join(artifact, "worktree");
    f.store.update(task.id, { worktree, workerSessionId: SECRET.session });
    writeFileSync(
      join(artifact, "attempt-1.json"),
      JSON.stringify({ agent: "codex", outcome: { kind: "success" } }),
    );
    const path = join(f.root, "native.sqlite");
    const db = new DatabaseSync(path);
    try {
      db.exec(
        "CREATE TABLE threads (id TEXT, cwd TEXT, source TEXT, model TEXT)",
      );
      const insert = db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?)");
      insert.run(SECRET.session, SECRET.cwd, "exec", "wrong-worktree-model");
      insert.run(SECRET.session, worktree, "vscode", "direct-use-model");
      insert.run(SECRET.session, worktree, "exec", "gpt-6-astra");
    } finally {
      db.close();
    }

    const report = buildReport(
      f.store,
      NOW,
      configSchema.parse({ reportHistory: { codex: path } }),
    );
    const row = report.periods["24h"].attempts.find(
      (attempt) => attempt.model === "gpt-6-astra",
    );
    assert.equal(row?.modelSource, "native_session");
    assert.equal(row?.provider, "unknown");
    assert.doesNotMatch(
      JSON.stringify(report),
      /wrong-worktree-model|direct-use-model/,
    );
    const html = renderReportHtml(report);
    assert.match(html, /Matched CLI session/);
    assert.match(html, /Data coverage/);
    assertNoPrivateContent(html, [task.id]);
  } finally {
    f.cleanup();
  }
});
