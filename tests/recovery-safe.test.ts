import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "./helpers.js";
import { submit, runTask, provenNotStarted } from "../src/dispatcher.js";
import { parseOutcome } from "../src/adapters.js";
import type { RunResult } from "../src/process.js";
import type { Config } from "../src/config.js";

const missing: RunResult = {
  code: 127,
  launchMissing: true,
  stdout: "",
  stderr:
    "/opt/bin/claude: line 1: /opt/claude/bin/claude: No such file or directory",
};
const check = (result: RunResult) =>
  provenNotStarted(result, parseOutcome("claude", result));

test("proof of a never-started worker requires a clean missing-executable launch failure", () => {
  assert.equal(check(missing), true);
  assert.equal(check({ ...missing, launchMissing: undefined }), false);
  assert.equal(check({ ...missing, stderr: "spawn claude ENOENT" }), true);
  // Timeouts, cancellation and output limits are never replayed.
  for (const stopReason of ["timeout", "cancelled", "output_limit"])
    assert.equal(check({ ...missing, stopReason }), false);
  // Any output, other exit codes or ambiguous stderr counts as uncertain execution.
  assert.equal(
    check({ ...missing, stdout: JSON.stringify({ result: "partial" }) }),
    false,
  );
  assert.equal(check({ ...missing, code: 1 }), false);
  assert.equal(check({ ...missing, code: 126 }), false);
  assert.equal(check({ ...missing, stderr: "service unavailable" }), false);
  assert.equal(
    check({ ...missing, stderr: "sh: /bin/claude: Permission denied" }),
    false,
  );
  assert.equal(
    check({ ...missing, stderr: "x".repeat(5000) + "ENOENT" }),
    false,
  );
  // Permission, auth, model rejection or progress signals on the outcome always block recovery.
  const base = parseOutcome("claude", missing);
  for (const signal of [
    { kind: "permission" as const },
    { authFailure: "expired" },
    { modelRejected: true },
    { nativePermission: true },
    { tokens: 12 },
    { sessionId: "s" },
  ])
    assert.equal(provenNotStarted(missing, { ...base, ...signal }), false);
});

// Shim that answers readiness probes through the mock but fails to launch the worker binary.
function missingWorker(
  f: ReturnType<typeof fixture>,
  name: string,
  before = "",
) {
  const path = join(f.root, name);
  writeFileSync(
    path,
    `#!/bin/sh
case "$1" in auth) ${before ? ":" : 'rm -f "$0"'}; exec "${f.mock}" "$@";; status|login|app-server|models|add|cancel|events) exec "${f.mock}" "$@";; esac
${before}
exec "${join(f.root, "absent", name)}" "$@"
`,
    { mode: 0o700 },
  );
  return path;
}
function withCommands(
  f: ReturnType<typeof fixture>,
  commands: Partial<Record<"claude" | "codex", string>>,
): Config {
  const config = structuredClone(f.config);
  for (const [agent, command] of Object.entries(commands))
    config.agents[agent as "claude" | "codex"].command = command;
  writeFileSync(join(f.state, "config.json"), JSON.stringify(config));
  return config;
}
async function run(
  f: ReturnType<typeof fixture>,
  config: Config,
  input = f.input,
) {
  const task = submit(f.store, config, input);
  f.store.update(task.id, { status: "running" });
  await runTask(f.store, config, task.id);
  return f.store.get(task.id);
}

test("missing worker executable recovers once on an alternate eligible provider", async () => {
  const f = fixture();
  try {
    const config = withCommands(f, { claude: missingWorker(f, "claude") });
    const done = await run(f, config);
    assert.equal(done.status, "completed");
    assert.equal(done.agent, "codex");
    assert.equal(done.attempts, 2);
    assert.deepEqual(
      done.attemptLog!.map((r) => [r.agent, r.outcome, r.routing]),
      [
        ["claude", "availability", "preference"],
        ["codex", "success", "fallback"],
      ],
    );
    assert.match(done.reason!, /claude executable could not be launched/);
  } finally {
    f.cleanup();
  }
});

test("each provider is tried at most once when every executable is missing", async () => {
  const f = fixture();
  try {
    const config = withCommands(f, {
      claude: missingWorker(f, "claude"),
      codex: missingWorker(f, "codex"),
    });
    const done = await run(f, config);
    assert.equal(done.status, "failed");
    assert.deepEqual(
      done.attemptLog!.map((r) => r.agent),
      ["claude", "codex"],
    );
  } finally {
    f.cleanup();
  }
});

test("explicit provider override is not rerouted after a missing executable", async () => {
  const f = fixture();
  try {
    const config = withCommands(f, { claude: missingWorker(f, "claude") });
    const done = await run(f, config, { ...f.input, prefer: "claude" });
    assert.equal(done.status, "failed");
    assert.equal(done.attempts, 1);
  } finally {
    f.cleanup();
  }
});

test("Codex reserve still applies to missing-executable recovery", async () => {
  const f = fixture();
  try {
    const config = withCommands(f, { claude: missingWorker(f, "claude") });
    // Measured usage leaves 75% of the window; a higher reserve makes Codex ineligible.
    config.reservePercent = 90;
    writeFileSync(join(f.state, "config.json"), JSON.stringify(config));
    const done = await run(f, config);
    assert.equal(done.status, "failed");
    assert.equal(done.attempts, 1);
  } finally {
    f.cleanup();
  }
});

test("a launch failure after any checkout change is never replayed", async () => {
  const f = fixture();
  try {
    const config = withCommands(f, {
      claude: missingWorker(f, "claude", "echo partial > partial.txt"),
    });
    const done = await run(f, config);
    assert.equal(done.status, "failed");
    assert.equal(done.attempts, 1);
  } finally {
    f.cleanup();
  }
});

test("worker timeouts are not replayed on another provider", async () => {
  const f = fixture("slow");
  try {
    const config = { ...f.config, timeoutSeconds: 1 };
    writeFileSync(join(f.state, "config.json"), JSON.stringify(config));
    const done = await run(f, config);
    assert.equal(done.status, "failed");
    assert.equal(done.attempts, 1);
    assert.match(done.error!, /not retried/);
  } finally {
    f.cleanup();
  }
});
