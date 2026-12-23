import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { chmodSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { QuotaPacing } from "./pacing.js";
import {
  privateDir,
  taskSchema,
  type Agent,
  type TaskInput,
} from "./config.js";
export type Status =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "blocked"
  | "cancelled"
  | "interrupted"
  | "expired";
export type Delivery =
  | "pending"
  | "inbox"
  | "sending"
  | "queued"
  | "delivered"
  | "acknowledged"
  | "failed"
  | "unknown";
export type PermissionScope =
  "workspace" | "host" | "network" | "provider" | "unknown";
/**
 * Coordinator handoff for a genuine runtime permission block. Built only from closed enums and
 * fixed text, so it never carries host paths, credentials or command bodies.
 */
export interface NeedsInput {
  kind: "permission";
  /** native_denial: the provider's permission system recorded a denied tool use. */
  source: "native_denial" | "worker_report";
  scopes: PermissionScope[];
  action: "review_denied_operation" | "inspect_attempt";
  instruction: string;
  attempt: number;
  /** File name inside the task's artifact directory. */
  attemptArtifact: string;
}
/** Attempt outcome categories from the adapter's closed Outcome kinds. */
export type AttemptOutcome =
  "success" | "quota" | "availability" | "permission" | "failure";
/** How the agent for an attempt was chosen; a closed set so no coordinator text is persisted. */
export type RoutingCategory =
  | "explicit"
  | "capability"
  | "preference"
  | "fallback"
  | "review_retry"
  | "model_retry";
/**
 * Compact per-attempt metadata for analytics. Holds only closed enums, model identifiers,
 * timings and allowance numbers: never goals, paths, prompts, output or error text.
 */
export interface AttemptRecord {
  attempt: number;
  agent: Agent;
  /** Configured billing pool at attempt time. */
  provider: string;
  /** Model the task input requested; null when the caller left it to the dispatcher. */
  requestedModel: string | null;
  /** Model passed to the worker CLI; null means the CLI's own default, unknown locally. */
  resolvedModel: string | null;
  /** Model named in the worker's structured output; omitted unless reported unambiguously. */
  observedModel?: string;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  /** Total tokens reported by the adapter, when available. */
  tokens?: number;
  outcome: AttemptOutcome;
  authFailure?: boolean;
  /** The provider explicitly rejected resolvedModel before any worker progress. */
  modelRejected?: boolean;
  /** Same-provider retry with the model flag omitted after a startup model rejection. */
  modelFallback?: { from: string; reason: "model_rejected" };
  stopReason?: "timeout" | "cancelled" | "other";
  routing: RoutingCategory;
  pacingStatus?: QuotaPacing[Agent]["status"];
  surplusModel?: boolean;
  /** Cached allowance state the router saw when the attempt started. */
  usageAtStart: {
    quality: Usage["quality"] | "none";
    observedAt?: number;
    ageSeconds?: number;
    remainingPercent?: number;
    blocked?: boolean;
  };
}
export const taskDispositions = [
  "accepted",
  "applied",
  "partial_applied",
  "finished_elsewhere",
  "rejected",
] as const;
export type TaskDisposition = (typeof taskDispositions)[number];

export interface Task {
  id: string;
  input: TaskInput;
  status: Status;
  createdAt: number;
  updatedAt: number;
  agent?: Agent;
  reason?: string;
  attempts: number;
  runnerPid?: number;
  runnerIdentity?: string;
  workerSessionId?: string;
  permissionDenialsObserved?: boolean;
  workerPid?: number;
  workerIdentity?: string;
  worktree?: string;
  baseCommit?: string;
  artifactDir?: string;
  summary?: string;
  error?: string;
  needsInput?: NeedsInput;
  delivery: Delivery;
  snoozeJobId?: string;
  /** Unix ms of the first terminal transition; absent on records written before it existed. */
  finishedAt?: number;
  /** Per-attempt analytics metadata; absent on records written before it existed. */
  attemptLog?: AttemptRecord[];
  disposition?: { kind: TaskDisposition; recordedAt: number };
}
export interface Usage {
  agent: Agent;
  pool: string;
  quality: "measured" | "estimated" | "unknown";
  observedAt: number;
  remainingPercent?: number;
  resetsAt?: number;
  blockedUntil?: number;
  cooldownReason?: "quota" | "auth" | "manual";
  note?: string;
  lastTaskTokens?: number;
  allowanceIssue?: "credential_rejected" | "access_denied" | "unavailable";
  windows?: {
    id: string;
    group?: string;
    kind: string;
    windowMinutes?: number | null;
    remainingPercent: number;
    resetsAt?: number;
  }[];
}
export class Store {
  db: DatabaseSync;
  constructor(
    public state: string,
    options: { readOnly?: boolean } = {},
  ) {
    const path = join(state, "dispatcher.sqlite");
    if (options.readOnly) {
      // Reporting must not create, migrate or re-permission state.
      if (!existsSync(path)) throw new Error("No dispatcher state database");
      this.db = new DatabaseSync(path, { readOnly: true });
      this.db.exec("PRAGMA busy_timeout=5000;");
      return;
    }
    privateDir(state);
    this.db = new DatabaseSync(path);
    chmodSync(path, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, idem TEXT UNIQUE NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage(agent TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  }
  create(input: TaskInput): Task {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const old = this.db
        .prepare("SELECT data FROM tasks WHERE idem=?")
        .get(input.idempotencyKey) as { data: string } | undefined;
      if (old) {
        const task = JSON.parse(old.data) as Task;
        task.input = taskSchema.parse(task.input);
        // Coordinator attribution is reporting metadata, not a change of work.
        if (
          JSON.stringify({ ...task.input, coordinatorClient: undefined }) !==
          JSON.stringify({ ...input, coordinatorClient: undefined })
        )
          throw new Error(
            "Idempotency key already belongs to a different task",
          );
        this.db.exec("COMMIT");
        return task;
      }
      const now = Date.now();
      const task: Task = {
        id: randomUUID(),
        input,
        status: "queued",
        createdAt: now,
        updatedAt: now,
        attempts: 0,
        delivery: input.origin ? "pending" : "inbox",
      };
      this.db
        .prepare("INSERT INTO tasks VALUES(?,?,?)")
        .run(task.id, input.idempotencyKey, JSON.stringify(task));
      this.db.exec("COMMIT");
      return task;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  hasIdempotencyKey(key: string) {
    return !!this.db.prepare("SELECT 1 FROM tasks WHERE idem=?").get(key);
  }
  get(id: string): Task {
    const row = this.db.prepare("SELECT data FROM tasks WHERE id=?").get(id) as
      { data: string } | undefined;
    if (!row) throw new Error("Task not found");
    return JSON.parse(row.data);
  }
  list(limit = 50): Task[] {
    return (
      this.db
        .prepare("SELECT data FROM tasks ORDER BY rowid DESC LIMIT ?")
        .all(limit) as { data: string }[]
    ).map((r) => JSON.parse(r.data));
  }
  all(): Task[] {
    return (
      this.db.prepare("SELECT data FROM tasks ORDER BY rowid").all() as {
        data: string;
      }[]
    ).map((r) => JSON.parse(r.data));
  }
  update(id: string, patch: Partial<Task>): Task {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const task = { ...this.get(id), ...patch, updatedAt: Date.now() };
      this.db
        .prepare("UPDATE tasks SET data=? WHERE id=?")
        .run(JSON.stringify(task), id);
      this.db.exec("COMMIT");
      return task;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  recordDisposition(id: string, kind: TaskDisposition): Task {
    const task = this.transition(
      id,
      (current) =>
        terminal(current.status) &&
        ((kind !== "accepted" && kind !== "applied") ||
          current.status === "completed") &&
        (kind !== "partial_applied" || current.status !== "completed") &&
        (current.disposition?.kind !== "applied" || kind === "applied") &&
        (current.disposition?.kind !== "partial_applied" ||
          kind === "partial_applied") &&
        current.disposition?.kind !== kind,
      { disposition: { kind, recordedAt: Date.now() } },
    );
    if (task) return task;
    const current = this.get(id);
    if (current.disposition?.kind === kind) return current;
    throw new Error("Disposition requires a compatible terminal task");
  }
  // Atomic compare-and-set so a concurrent cancel or expiry is never overwritten.
  transition(
    id: string,
    allowed: (task: Task) => boolean,
    patch: Partial<Task>,
  ): Task | undefined {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const current = this.get(id);
      if (!allowed(current)) {
        this.db.exec("COMMIT");
        return undefined;
      }
      const task = { ...current, ...patch, updatedAt: Date.now() };
      this.db
        .prepare("UPDATE tasks SET data=? WHERE id=?")
        .run(JSON.stringify(task), id);
      this.db.exec("COMMIT");
      return task;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  claimDelivery(id: string, allowed: Delivery[]): Task | undefined {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const task = this.get(id);
      if (!allowed.includes(task.delivery)) {
        this.db.exec("COMMIT");
        return undefined;
      }
      task.delivery = "sending";
      task.updatedAt = Date.now();
      this.db
        .prepare("UPDATE tasks SET data=? WHERE id=?")
        .run(JSON.stringify(task), id);
      this.db.exec("COMMIT");
      return task;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  usage(agent: Agent): Usage | undefined {
    const row = this.db
      .prepare("SELECT data FROM usage WHERE agent=?")
      .get(agent) as { data: string } | undefined;
    return row ? JSON.parse(row.data) : undefined;
  }
  setUsage(u: Usage) {
    this.db
      .prepare("INSERT OR REPLACE INTO usage VALUES(?,?)")
      .run(u.agent, JSON.stringify(u));
  }
  meta(key: string) {
    return (
      this.db.prepare("SELECT value FROM meta WHERE key=?").get(key) as
        { value: string } | undefined
    )?.value;
  }
  setMeta(key: string, value: string) {
    this.db.prepare("INSERT OR REPLACE INTO meta VALUES(?,?)").run(key, value);
  }
  close() {
    this.db.close();
  }
}
export const terminal = (s: Status) => !["queued", "running"].includes(s);
/** End-to-end deadline in Unix ms, measured from creation; undefined when the caller omitted one. */
export const deadlineAt = (task: Task) =>
  task.input.deadlineSeconds === undefined
    ? undefined
    : task.createdAt + task.input.deadlineSeconds * 1000;
export const expired = (task: Task, now = Date.now()) => {
  const at = deadlineAt(task);
  return at !== undefined && now >= at;
};
