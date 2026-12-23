import { DatabaseSync } from "node:sqlite";

/** Read the latest root turn without opening a Codex session or contacting a model. */
export function codexTurnState(historyPath: string, threadId: string) {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(historyPath, { readOnly: true, timeout: 100 });
    const latest = db
      .prepare(
        `SELECT status FROM thread_turns
       WHERE thread_id = ? AND (root_turn_id IS NULL OR root_turn_id = turn_id)
       ORDER BY rollout_ordinal DESC LIMIT 1`,
      )
      .get(threadId);
    if (latest?.status === "inProgress") return "active";
    if (
      !latest ||
      ["completed", "failed", "interrupted"].includes(String(latest.status))
    )
      return "idle";
    return "unknown";
  } catch {
    // A busy, missing, or incompatible database can't establish that queueing is safe.
    return "unknown";
  } finally {
    db?.close();
  }
}
