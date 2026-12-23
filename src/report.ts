import { join, relative } from "node:path";
import { openReportHistory } from "./report-history.js";
import { readAccountPlan } from "./doctor-evidence.js";
import { parseOutcome } from "./adapters.js";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { Agent, agents, configSchema, TaskType } from "./config.js";
import { quotaPacing, type QuotaPacing } from "./pacing.js";
import { taskDispositions, terminal } from "./store.js";
import type {
  AttemptOutcome,
  Store,
  Task,
  TaskDisposition,
  Usage,
} from "./store.js";

/**
 * Read-only usage analytics over saved task records. Only closed enums, model identifiers,
 * counts, timings and allowance numbers are rendered: goals, paths, summaries, errors, routing
 * text, session IDs and task IDs never appear in the report.
 */
const HOUR = 3600_000;
const DAY = 24 * HOUR;
export const reportPeriods = {
  "24h": DAY,
  "7d": 7 * DAY,
  "30d": 30 * DAY,
  "90d": 90 * DAY,
} as const;
type PeriodName = keyof typeof reportPeriods;
const outcomes: AttemptOutcome[] = [
  "success",
  "quota",
  "availability",
  "permission",
  "failure",
];
type ModelSource =
  "observed" | "resolved" | "native_session" | "cli_default" | "unknown";
interface AttemptRow {
  agent: Agent;
  provider: string;
  model: string;
  modelSource: ModelSource;
  outcome: AttemptOutcome | "unknown";
  blocked: boolean;
  at: number;
  durationMs?: number;
  tokens?: number;
  retry: boolean;
  fallback?: boolean;
  authFailure?: boolean;
  timedOut?: boolean;
  surplusModel?: boolean;
}
export interface AttemptGroup {
  agent: Agent;
  provider: string;
  model: string;
  modelSource: ModelSource;
  attempts: number;
  retries: number;
  fallbacks: number;
  quota: number;
  permission: number;
  auth: number;
  timedOut: number;
  surplusModelRuns: number;
  activeDays: number;
  successes: number;
  blocks: number;
  unavailable: number;
  failures: number;
  unknownOutcome: number;
  totalTokens: number | null;
  attemptsWithTokens: number;
  /** Mean over attempts with recorded timing; null when none had it. */
  meanDurationMs: number | null;
}
export interface AssignmentGroup {
  agent: Agent | "unassigned";
  provider: string;
  tasks: number;
  completed: number;
  blocked: number;
  failed: number;
  active: number;
  other: number;
  preflightBlocks: number;
  workTypes: Record<
    "implementation" | "investigation" | "review" | "maintenance" | "unknown",
    number
  >;
  dispositions: Record<TaskDisposition | "unknown", number>;
}
export interface PeriodReport {
  since: number;
  tasks: number;
  activeDays: number;
  assignments: AssignmentGroup[];
  attempts: AttemptGroup[];
  historical: {
    /** Tasks with attempts but no per-attempt metadata in SQLite. */
    tasksWithoutAttemptMetadata: number;
    /** Of those attempts, how many were recovered (agent and outcome only) from artifacts. */
    attemptsFromArtifacts: number;
    /** Attempts counted on a task but with no recoverable agent or outcome. */
    attemptsUnattributed: number;
  };
}
export interface AllowanceReport {
  agent: Agent;
  provider: string;
  /** provider_reported: measured from the provider; manual_estimate: usage-set; unknown otherwise. */
  source: "provider_reported" | "manual_estimate" | "unknown" | "none";
  observedAt: number | null;
  ageSeconds: number | null;
  freshness: "fresh" | "stale" | "unknown";
  remainingPercent: number | null;
  resetsAt: number | null;
  cooldownUntil: number | null;
  allowanceIssue?: Usage["allowanceIssue"];
  account?: ReturnType<typeof readAccountPlan>;
  windows: {
    label: string;
    group?: string;
    remainingPercent: number;
    resetsAt: number | null;
  }[];
  /** Dispatcher-recorded attempts only; never an allowance or provider quota figure. */
  localAttempts: { "5h": number; "24h": number; "7d": number };
}
export interface UsageReport {
  generatedAt: number;
  oldestTaskAt: number | null;
  codexReservePercent: number;
  pacingEnabled: boolean;
  pacing: QuotaPacing;
  note: string;
  periods: Record<PeriodName, PeriodReport>;
  allowance: AllowanceReport[];
}
const modelPattern = /^[A-Za-z0-9][A-Za-z0-9._:/@()\- ]{0,119}$/;
const cleanModel = (v: unknown) =>
  typeof v === "string" && modelPattern.test(v) ? v : undefined;
const cleanProvider = (v: unknown) =>
  typeof v === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(v) ? v : "unknown";
const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;
/** Recover closed categories and unambiguous structured provider fields only. */
function artifactAttempt(
  state: string,
  task: Task,
  attempt: number,
):
  | {
      agent: Agent;
      outcome: AttemptOutcome;
      model?: string;
      tokens?: number;
      authFailure?: boolean;
      timedOut?: boolean;
      sessionId?: string;
    }
  | undefined {
  // Derived from the task ID, not the stored path, so a report never reads outside state.
  if (!/^[0-9a-f-]{36}$/i.test(task.id)) return undefined;
  const path = join(state, "tasks", task.id, `attempt-${attempt}.json`);
  try {
    if (
      relative(realpathSync(state), realpathSync(path)) !==
      relative(state, path)
    )
      return undefined;
    const info = lstatSync(path);
    if (!info.isFile() || info.size > MAX_ARTIFACT_BYTES) return undefined;
    const data = JSON.parse(readFileSync(path, "utf8")) as {
      agent?: unknown;
      outcome?: {
        kind?: unknown;
        model?: unknown;
        tokens?: unknown;
        authFailure?: unknown;
        sessionId?: unknown;
      };
      stdout?: unknown;
      code?: unknown;
      stopReason?: unknown;
    };
    const agent = Agent.safeParse(data.agent);
    const kind = data.outcome?.kind;
    if (!agent.success || !outcomes.includes(kind as AttemptOutcome))
      return undefined;
    const model =
      cleanModel(data.outcome?.model) ??
      (typeof data.stdout === "string"
        ? cleanModel(
            parseOutcome(agent.data, {
              code: typeof data.code === "number" ? data.code : 1,
              stdout: data.stdout,
              stderr: "",
            }).model,
          )
        : undefined);
    const tokens = data.outcome?.tokens;
    return {
      agent: agent.data,
      outcome: kind as AttemptOutcome,
      model,
      tokens:
        typeof tokens === "number" && Number.isFinite(tokens) && tokens >= 0
          ? tokens
          : undefined,
      authFailure: typeof data.outcome?.authFailure === "string",
      timedOut: data.stopReason === "timeout",
      sessionId:
        typeof data.outcome?.sessionId === "string"
          ? data.outcome.sessionId
          : undefined,
    };
  } catch {
    return undefined;
  }
}
function attemptRows(
  state: string,
  task: Task,
  since: number,
  now: number,
  history: ReturnType<typeof openReportHistory>,
) {
  const rows: AttemptRow[] = [];
  let fromArtifacts = 0,
    unattributed = 0;
  const log = Array.isArray(task.attemptLog) ? task.attemptLog : [];
  for (const r of log) {
    const agent = Agent.safeParse(r?.agent);
    if (!agent.success) continue;
    const observed = cleanModel(r.observedModel);
    const resolved = cleanModel(r.resolvedModel);
    rows.push({
      agent: agent.data,
      provider: cleanProvider(r.provider),
      model: observed ?? resolved ?? "cli-default",
      modelSource: observed
        ? "observed"
        : resolved
          ? "resolved"
          : "cli_default",
      outcome: outcomes.includes(r.outcome) ? r.outcome : "unknown",
      blocked: r.outcome === "permission" || r.authFailure === true,
      at: typeof r.startedAt === "number" ? r.startedAt : task.createdAt,
      durationMs:
        typeof r.durationMs === "number" && r.durationMs >= 0
          ? r.durationMs
          : undefined,
      tokens:
        typeof r.tokens === "number" &&
        Number.isFinite(r.tokens) &&
        r.tokens >= 0
          ? r.tokens
          : undefined,
      retry: r.attempt > 1,
      fallback: r.routing === "fallback" || r.routing === "review_retry",
      authFailure: r.authFailure === true,
      timedOut: r.stopReason === "timeout",
      surplusModel: r.surplusModel === true,
    });
  }
  const counted =
    task.createdAt >= since &&
    task.createdAt <= now &&
    Number.isSafeInteger(task.attempts)
      ? task.attempts
      : 0;
  // Attempts without metadata: older records, or a runner that stopped mid-attempt.
  for (let attempt = log.length + 1; attempt <= counted; attempt++) {
    const recovered = artifactAttempt(state, task, attempt);
    if (recovered) fromArtifacts++;
    else unattributed++;
    const agent = recovered?.agent;
    if (!agent) continue;
    const sessionId =
      recovered.sessionId ??
      (attempt === task.attempts && agent === task.agent
        ? task.workerSessionId
        : undefined);
    const expectedWorktree = join(state, "tasks", task.id, "worktree");
    const native =
      !recovered.model && sessionId && task.worktree === expectedWorktree
        ? history.lookup(agent, sessionId, expectedWorktree)
        : undefined;
    const nativeModel = cleanModel(native?.model);
    rows.push({
      agent,
      provider:
        nativeModel && native?.provider
          ? native.provider
          : recovered.model?.startsWith("opencode-go/") && agent === "opencode"
            ? "opencode-go"
            : "unknown",
      model: recovered.model ?? nativeModel ?? "unknown",
      modelSource: recovered.model
        ? "observed"
        : nativeModel
          ? "native_session"
          : "unknown",
      outcome: recovered.outcome,
      blocked: recovered.outcome === "permission" || !!recovered.authFailure,
      tokens: recovered.tokens,
      authFailure: recovered.authFailure,
      timedOut: recovered.timedOut,
      at: task.createdAt,
      retry: attempt > 1,
    });
  }
  return { rows, fromArtifacts, unattributed, legacy: counted > log.length };
}
function taskBucket(status: Task["status"]) {
  if (status === "completed") return "completed";
  if (status === "blocked") return "blocked";
  if (status === "failed") return "failed";
  if (status === "queued" || status === "running") return "active";
  return "other";
}
export function buildReport(
  store: Store,
  now = Date.now(),
  policy = configSchema.parse({}),
): UsageReport {
  const tasks = store.all();
  const history = openReportHistory(policy.reportHistory);
  const perTask = (() => {
    try {
      return tasks.map((task) => ({
        task,
        ...attemptRows(
          store.state,
          task,
          now - reportPeriods["90d"],
          now,
          history,
        ),
      }));
    } finally {
      history.close();
    }
  })();
  const periods = {} as Record<PeriodName, PeriodReport>;
  for (const [name, span] of Object.entries(reportPeriods) as [
    PeriodName,
    number,
  ][]) {
    const since = now - span;
    const assignments = new Map<string, AssignmentGroup>();
    const groups = new Map<
      string,
      AttemptGroup & { timed: number[]; days: Set<number> }
    >();
    const activeDays = new Set<number>();
    const historical = {
      tasksWithoutAttemptMetadata: 0,
      attemptsFromArtifacts: 0,
      attemptsUnattributed: 0,
    };
    let count = 0;
    for (const { task, rows, fromArtifacts, unattributed, legacy } of perTask) {
      if (task.createdAt >= since && task.createdAt <= now) {
        count++;
        const agent = Agent.safeParse(task.agent);
        const last = (task.attemptLog ?? []).at(-1);
        const assigned = agent.success ? agent.data : "unassigned";
        // Provider comes only from a recorded attempt; never inferred from current config.
        const provider =
          last && last.agent === assigned
            ? cleanProvider(last.provider)
            : "unknown";
        const key = `${assigned}\0${provider}`;
        const a = assignments.get(key) ?? {
          agent: assigned,
          provider,
          tasks: 0,
          completed: 0,
          blocked: 0,
          failed: 0,
          active: 0,
          other: 0,
          preflightBlocks: 0,
          workTypes: {
            implementation: 0,
            investigation: 0,
            review: 0,
            maintenance: 0,
            unknown: 0,
          },
          dispositions: {
            accepted: 0,
            applied: 0,
            partial_applied: 0,
            finished_elsewhere: 0,
            rejected: 0,
            unknown: 0,
          },
        };
        a.tasks++;
        a[taskBucket(task.status)]++;
        if (task.status === "blocked" && task.attempts === 0)
          a.preflightBlocks++;
        const type = TaskType.safeParse(task.input.taskType);
        a.workTypes[type.success ? type.data : "unknown"]++;
        if (terminal(task.status)) {
          const kind = task.disposition?.kind;
          a.dispositions[
            kind && taskDispositions.includes(kind) ? kind : "unknown"
          ]++;
        }
        assignments.set(key, a);
        if (legacy) {
          historical.tasksWithoutAttemptMetadata++;
          historical.attemptsFromArtifacts += fromArtifacts;
          historical.attemptsUnattributed += unattributed;
        }
      }
      for (const row of rows) {
        if (row.at < since || row.at > now) continue;
        const key = [row.agent, row.provider, row.model, row.modelSource].join(
          "\0",
        );
        const g = groups.get(key) ?? {
          agent: row.agent,
          provider: row.provider,
          model: row.model,
          modelSource: row.modelSource,
          attempts: 0,
          retries: 0,
          fallbacks: 0,
          quota: 0,
          permission: 0,
          auth: 0,
          timedOut: 0,
          surplusModelRuns: 0,
          activeDays: 0,
          days: new Set<number>(),
          successes: 0,
          blocks: 0,
          unavailable: 0,
          failures: 0,
          unknownOutcome: 0,
          totalTokens: null,
          attemptsWithTokens: 0,
          meanDurationMs: null,
          timed: [],
        };
        g.attempts++;
        const day = Math.floor(row.at / DAY);
        g.days.add(day);
        activeDays.add(day);
        if (row.retry) g.retries++;
        if (row.fallback) g.fallbacks++;
        if (row.outcome === "quota") g.quota++;
        if (row.outcome === "permission") g.permission++;
        if (row.authFailure) g.auth++;
        if (row.timedOut) g.timedOut++;
        if (row.surplusModel) g.surplusModelRuns++;
        if (row.tokens !== undefined) {
          g.totalTokens = (g.totalTokens ?? 0) + row.tokens;
          g.attemptsWithTokens++;
        }
        if (row.outcome === "success") g.successes++;
        else if (row.blocked) g.blocks++;
        else if (row.outcome === "quota" || row.outcome === "availability")
          g.unavailable++;
        else if (row.outcome === "failure") g.failures++;
        else g.unknownOutcome++;
        if (row.durationMs !== undefined) g.timed.push(row.durationMs);
        groups.set(key, g);
      }
    }
    periods[name] = {
      since,
      tasks: count,
      activeDays: activeDays.size,
      assignments: [...assignments.values()].sort(
        (a, b) => b.tasks - a.tasks || a.agent.localeCompare(b.agent),
      ),
      attempts: [...groups.values()]
        .map(({ timed, days, ...g }) => ({
          ...g,
          activeDays: days.size,
          meanDurationMs: timed.length
            ? Math.round(timed.reduce((s, d) => s + d, 0) / timed.length)
            : null,
        }))
        .sort(
          (a, b) =>
            b.attempts - a.attempts ||
            a.agent.localeCompare(b.agent) ||
            a.model.localeCompare(b.model),
        ),
      historical,
    };
  }
  const allRows = perTask.flatMap((t) => t.rows);
  const local = (agent: Agent, span: number) =>
    allRows.filter(
      (r) => r.agent === agent && r.at >= now - span && r.at <= now,
    ).length;
  const allowance = agents.map((agent) => ({
    ...allowanceFor(
      agent,
      store.usage(agent),
      now,
      {
        "5h": local(agent, 5 * HOUR),
        "24h": local(agent, reportPeriods["24h"]),
        "7d": local(agent, reportPeriods["7d"]),
      },
      policy.usageMaxAgeSeconds,
    ),
    account: readAccountPlan(store, agent),
  }));
  return {
    generatedAt: now,
    oldestTaskAt: tasks.reduce<number | null>(
      (oldest, task) =>
        oldest === null ? task.createdAt : Math.min(oldest, task.createdAt),
      null,
    ),
    codexReservePercent: policy.reservePercent,
    pacingEnabled: policy.pacing.enabled,
    pacing: quotaPacing(store, policy, now),
    note: "Dispatcher history only. Assignments count tasks by final agent. Attempts count worker runs, and active days use UTC. Older records may lack model, routing, or coordinator outcomes. Allowance figures are independent of local attempt counts.",
    periods,
    allowance,
  };
}
const finite = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) ? v : null;
function windowLabel(w: NonNullable<Usage["windows"]>[number]) {
  const minutes = finite(w.windowMinutes);
  if (minutes === 300 || w.kind === "5h") return "5h";
  if (minutes === 10080 || w.kind === "weekly") return "weekly";
  if (minutes) return minutes % 60 ? `${minutes}m` : `${minutes / 60}h`;
  return /^[A-Za-z0-9_-]{1,32}$/.test(String(w.kind))
    ? `${w.kind} (duration unreported)`
    : "unknown";
}
function allowanceFor(
  agent: Agent,
  u: Usage | undefined,
  now: number,
  localAttempts: AllowanceReport["localAttempts"],
  maxAgeSeconds: number,
): AllowanceReport {
  const observedAt = finite(u?.observedAt);
  const cooldown = finite(u?.blockedUntil);
  return {
    agent,
    provider: u ? cleanProvider(u.pool) : "unknown",
    source: !u
      ? "none"
      : u.quality === "measured"
        ? "provider_reported"
        : u.quality === "estimated"
          ? "manual_estimate"
          : "unknown",
    observedAt,
    ageSeconds:
      observedAt === null
        ? null
        : Math.max(0, Math.round((now - observedAt) / 1000)),
    freshness:
      !u || u.quality === "unknown" || observedAt === null || observedAt > now
        ? "unknown"
        : now - observedAt <= maxAgeSeconds * 1000
          ? "fresh"
          : "stale",
    remainingPercent: finite(u?.remainingPercent),
    resetsAt: finite(u?.resetsAt),
    cooldownUntil: cooldown !== null && cooldown > now ? cooldown : null,
    ...(u?.allowanceIssue ? { allowanceIssue: u.allowanceIssue } : {}),
    // Windows are only ever provider-reported; manual estimates carry none.
    windows: (u?.quality === "measured" && Array.isArray(u.windows)
      ? u.windows
      : []
    )
      .filter((w) => finite(w?.remainingPercent) !== null)
      .map((w) => ({
        label: windowLabel(w),
        ...(typeof w.group === "string" && modelPattern.test(w.group)
          ? { group: w.group }
          : {}),
        remainingPercent: Math.round(w.remainingPercent * 10) / 10,
        resetsAt: finite(w.resetsAt),
      })),
    localAttempts,
  };
}
const iso = (ms: number | null) =>
  ms === null ? "-" : new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
function table(headers: string[], rows: (string | number)[][]) {
  if (!rows.length) return "  (none)";
  const cells = [headers, ...rows.map((r) => r.map(String))];
  const widths = headers.map((_, i) =>
    Math.max(...cells.map((r) => r[i]!.length)),
  );
  return cells
    .map((r) => "  " + r.map((c, i) => c.padEnd(widths[i]!)).join("  "))
    .join("\n")
    .replace(/ +$/gm, "");
}
export function renderReport(report: UsageReport) {
  const out = [`Agent Dispatcher usage report (${iso(report.generatedAt)})`];
  for (const [name, p] of Object.entries(report.periods)) {
    out.push(
      "",
      `== Last ${name} (since ${iso(p.since)}): ${p.tasks} task(s) ==`,
      "Assignments (tasks by final agent):",
      table(
        [
          "agent",
          "provider",
          "tasks",
          "completed",
          "blocked",
          "failed",
          "active",
          "other",
          "preflight",
          "accepted",
          "applied",
          "partial applied",
          "finished elsewhere",
          "rejected",
          "unknown review",
        ],
        p.assignments.map((a) => [
          a.agent,
          a.provider,
          a.tasks,
          a.completed,
          a.blocked,
          a.failed,
          a.active,
          a.other,
          a.preflightBlocks,
          a.dispositions.accepted,
          a.dispositions.applied,
          a.dispositions.partial_applied,
          a.dispositions.finished_elsewhere,
          a.dispositions.rejected,
          a.dispositions.unknown,
        ]),
      ),
      "Attempts (worker runs by model):",
      table(
        [
          "agent",
          "provider",
          "model",
          "model source",
          "attempts",
          "retries",
          "fallbacks",
          "quota",
          "permission",
          "auth",
          "timeouts",
          "active days",
          "success",
          "blocked",
          "unavailable",
          "failed",
          "unknown",
          "mean s",
          "tokens",
          "token samples",
        ],
        p.attempts.map((g) => [
          g.agent,
          g.provider,
          g.model,
          g.modelSource,
          g.attempts,
          g.retries,
          g.fallbacks,
          g.quota,
          g.permission,
          g.auth,
          g.timedOut,
          g.activeDays,
          g.successes,
          g.blocks,
          g.unavailable,
          g.failures,
          g.unknownOutcome,
          g.meanDurationMs === null
            ? "-"
            : (g.meanDurationMs / 1000).toFixed(1),
          g.totalTokens ?? "unknown",
          g.attemptsWithTokens,
        ]),
      ),
    );
    const h = p.historical;
    if (h.tasksWithoutAttemptMetadata)
      out.push(
        `Historical: ${h.tasksWithoutAttemptMetadata} task(s) predate attempt metadata; ${h.attemptsFromArtifacts} attempt(s) recovered from artifacts, ${h.attemptsUnattributed} unattributed.`,
      );
  }
  out.push(
    "",
    `== Current allowance (Codex worker reserve ${report.codexReservePercent}%) ==`,
    table(
      [
        "agent",
        "source",
        "observed",
        "age s",
        "remaining %",
        "resets",
        "cooldown until",
      ],
      report.allowance.map((a) => [
        a.agent,
        a.source,
        iso(a.observedAt),
        a.ageSeconds ?? "-",
        a.remainingPercent ?? "unknown",
        iso(a.resetsAt),
        iso(a.cooldownUntil),
      ]),
    ),
    `Quota pacing (${report.pacingEnabled ? "enabled" : "preview"}):`,
    table(
      ["agent", "window", "source", "% left", "% target", "resets", "status"],
      agents.flatMap((agent) =>
        report.pacing[agent].windows.map((w) => [
          agent,
          w.name,
          w.source,
          w.remainingPercent.toFixed(1),
          w.targetPercent ?? "unknown",
          iso(w.resetsAt),
          w.status,
        ]),
      ),
    ),
    "Provider-reported windows:",
    table(
      ["agent", "window", "group", "remaining %", "resets"],
      report.allowance.flatMap((a) =>
        a.windows.map((w) => [
          a.agent,
          w.label,
          w.group ?? "-",
          w.remainingPercent,
          iso(w.resetsAt),
        ]),
      ),
    ),
    "Local dispatcher attempts (task counts, not provider allowance):",
    table(
      ["agent", "5h", "24h", "7d"],
      report.allowance.map((a) => [
        a.agent,
        a.localAttempts["5h"],
        a.localAttempts["24h"],
        a.localAttempts["7d"],
      ]),
    ),
    "",
    report.note,
  );
  return out.join("\n");
}
