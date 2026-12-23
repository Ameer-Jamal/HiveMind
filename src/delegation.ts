import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { z } from "zod";
import { privateDir, Agent } from "./config.js";
import { existsSync } from "node:fs";
import { Store } from "./store.js";

export const decisionSchema = z.object({
  key: z.string().uuid(),
  taskId: z.string().uuid().optional(),
  reason: z
    .enum([
      "host_access",
      "unavailable",
      "user_requested",
      "trivial",
      "verification",
    ])
    .optional(),
});
const lifetime = 30 * 60 * 1000;
function transaction<T>(state: string, fn: (db: DatabaseSync) => T) {
  const db = new DatabaseSync(join(privateDir(state), "delegation.sqlite"));
  try {
    db.exec(
      "PRAGMA busy_timeout=2000; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS windows (id TEXT PRIMARY KEY, client TEXT, session TEXT, started INTEGER, calls INTEGER DEFAULT 0, edits INTEGER DEFAULT 0, denied INTEGER DEFAULT 0, outcome TEXT, task TEXT)",
    );
    db.prepare("DELETE FROM windows WHERE started < ?").run(
      Date.now() - 30 * 86400000,
    );
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } finally {
    db.close();
  }
}
function fingerprint(client: string, id: string) {
  return createHash("sha256")
    .update(client + "|" + id)
    .digest("hex");
}
export function guard(
  state: string,
  client: string,
  input: Record<string, unknown>,
) {
  if (process.env.AGENT_DISPATCHER_WORKER === "1") return {};
  Agent.parse(client);
  const id =
    input.session_id ??
    input.conversation_id ??
    input.conversationId ??
    input.sessionID;
  const call = input.toolCall as { name?: unknown; args?: unknown } | undefined;
  const tool = String(
    call?.name ?? input.tool_name ?? input.toolName ?? input.tool ?? "",
  ).toLowerCase();
  const edit =
    /^(edit|multiedit|write|apply_patch|write_file|edit_file|strreplace|delete|notebookedit|patch)$/.test(
      tool,
    );
  if (
    typeof id !== "string" ||
    !id ||
    (!edit &&
      !/^(bash|shell|run_command|read|readfile|read_file|grep|glob|search|list_dir|exec_command|task|agent)$/.test(
        tool,
      ))
  )
    return {};
  const session = fingerprint(client, id);
  const key = transaction(state, (db) => {
    const now = Date.now();
    let row = db
      .prepare(
        "SELECT id FROM windows WHERE session=? AND started>? ORDER BY rowid DESC LIMIT 1",
      )
      .get(session, now - lifetime);
    if (!row) {
      row = { id: randomUUID() };
      db.prepare(
        "INSERT INTO windows(id,client,session,started) VALUES(?,?,?,?)",
      ).run(row.id!, client, session, now);
    }
    const r = db
      .prepare(
        "UPDATE windows SET calls=calls+1, edits=edits+? WHERE id=? RETURNING *",
      )
      .get(Number(edit), row.id!)!;
    if (
      r.outcome ||
      (Number(r.calls) <= 5 &&
        Number(r.edits) <= 1 &&
        !["task", "agent"].includes(tool))
    )
      return;
    if (
      (client === "codex" || client === "claude") &&
      existsSync(join(state, "dispatcher.sqlite"))
    ) {
      const source = new Store(state, { readOnly: true });
      try {
        const match = source.db
          .prepare(
            "SELECT id FROM tasks WHERE json_extract(data,'$.input.origin.client')=? AND json_extract(data,'$.input.origin.sessionId')=? AND json_extract(data,'$.createdAt')>=? ORDER BY rowid DESC LIMIT 1",
          )
          .get(client, id, Number(r.started));
        if (match) {
          db.prepare(
            "UPDATE windows SET outcome='delegated',task=? WHERE id=?",
          ).run(match.id!, row.id!);
          return;
        }
      } finally {
        source.close();
      }
    }
    const args =
      call?.args ?? input.tool_input ?? input.toolInput ?? input.args;
    if (
      r.denied &&
      args &&
      typeof args === "object" &&
      "command" in args &&
      args.command === "echo dispatcher-unavailable-" + row.id
    ) {
      db.prepare("UPDATE windows SET outcome='unavailable' WHERE id=?").run(
        row.id!,
      );
      return;
    }
    db.prepare("UPDATE windows SET denied=denied+1 WHERE id=?").run(row.id!);
    return row.id;
  });
  if (!key) return {};
  const reason =
    "Delegation checkpoint. Dispatch bounded work before continuing. Call delegation_decision with key " +
    key +
    " and the current taskId (reuse existing work). For necessary local work explain why and supply reason host_access, unavailable, user_requested, trivial or verification instead. Never resubmit uncertain work. Only if dispatcher MCP is offline, run exactly: echo dispatcher-unavailable-" +
    key;
  if (client === "cursor" || client === "antigravity" || client === "opencode")
    return { decision: "deny", reason };
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}
export function decide(
  state: string,
  store: Store,
  input: z.infer<typeof decisionSchema>,
) {
  const { key, taskId, reason } = decisionSchema.parse(input);
  if (Boolean(taskId) === Boolean(reason))
    throw Error("Provide either taskId or reason");
  const task = taskId ? store.get(taskId) : undefined;
  return transaction(state, (db) => {
    const row = db
      .prepare("SELECT * FROM windows WHERE id=? AND started>? AND denied>0")
      .get(key, Date.now() - lifetime);
    if (!row) throw Error("Unknown or expired checkpoint");
    if (
      task?.input.coordinatorClient &&
      task.input.coordinatorClient !== row.client
    )
      throw Error("Different task client");
    const origin = task?.input.origin;
    if (
      origin &&
      (origin.client !== row.client ||
        fingerprint(origin.client, origin.sessionId) !== row.session)
    )
      throw Error("Different task session");
    if (task && task.createdAt < Number(row.started) - lifetime)
      throw Error("Task too old for this checkpoint");
    db.prepare(
      "UPDATE windows SET outcome=?,task=? WHERE id=? AND outcome IS NULL",
    ).run(reason ?? "delegated", taskId ?? null, key);
    return { recorded: true };
  });
}
export function efficiency(state: string, store: Store) {
  const windows = transaction(state, (db) =>
    db
      .prepare(
        "SELECT client,coalesce(outcome,case when denied>0 then 'unresolved' else 'below_threshold' end) outcome,count(*) windows,sum(calls) calls,sum(denied) denied FROM windows GROUP BY 1,2",
      )
      .all(),
  );
  const tasks: Record<string, Record<string, number>> = {};
  for (const t of store.all()) {
    if (t.createdAt < Date.now() - 30 * 86400000) continue;
    const counts = (tasks[
      t.input.origin?.client ?? t.input.coordinatorClient ?? "unknown"
    ] ??= {});
    counts[t.status] = (counts[t.status] ?? 0) + 1;
  }
  const coverage = dbCoverage(windows);
  return { days: 30, coverage, windows, tasks };
}
function dbCoverage(rows: Record<string, unknown>[]) {
  const summary: Record<
    string,
    { substantial: number; delegated: number; percent: number }
  > = {};
  for (const row of rows) {
    if (row.outcome === "below_threshold") continue;
    const client = String(row.client);
    const count = (summary[client] ??= {
      substantial: 0,
      delegated: 0,
      percent: 0,
    });
    count.substantial += Number(row.windows);
    if (row.outcome === "delegated") count.delegated += Number(row.windows);
    count.percent = Math.round((100 * count.delegated) / count.substantial);
  }
  return summary;
}
