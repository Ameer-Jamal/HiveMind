import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { Agent, Config } from "./config.js";

type HistoryConfig = Config["reportHistory"];
type Evidence = { model: string; provider?: "opencode-go" };

export function openReportHistory(config: HistoryConfig) {
  const connections: DatabaseSync[] = [];
  function prepare(path: string | undefined, sql: string) {
    if (!path) return;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(path, { readOnly: true, timeout: 100 });
      const statement = db.prepare(sql);
      connections.push(db);
      return statement;
    } catch {
      db?.close();
    }
  }
  const codex = prepare(
    config?.codex,
    `
    SELECT model FROM threads
    WHERE id = ? AND cwd = ? AND source = 'exec' AND model IS NOT NULL
  `,
  );
  const opencode = prepare(
    config?.opencode,
    `
    SELECT DISTINCT json_extract(m.data, '$.model.providerID') AS provider,
      coalesce(json_extract(m.data, '$.model.modelID'), json_extract(m.data, '$.model.id')) AS model
    FROM session_message AS m
    JOIN session_v2 AS s ON s.id = m.session_id
    WHERE m.session_id = ? AND s.directory = ? AND m.type = 'assistant'
  `,
  );

  return {
    lookup(agent: Agent, id: string, cwd: string): Evidence | undefined {
      const statement: StatementSync | undefined =
        agent === "codex" ? codex : agent === "opencode" ? opencode : undefined;
      if (!statement) return;
      try {
        const rows = statement.all(id, cwd);
        const row = rows[0];
        if (rows.length !== 1 || typeof row?.model !== "string") return;
        if (agent === "opencode") {
          if (row.provider !== "opencode-go") return;
          return { model: `opencode-go/${row.model}`, provider: "opencode-go" };
        }
        return { model: row.model };
      } catch {
        // Native histories can be missing, busy, or from a different CLI release.
      }
    },
    close() {
      for (const db of connections) db.close();
    },
  };
}
