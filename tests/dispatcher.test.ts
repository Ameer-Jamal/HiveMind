import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fixture, eventually } from "./helpers.js";
import {
  submit,
  runTask,
  reconcileDelivery,
  cancel,
  tick,
  acknowledge,
  finish,
  permissionHandoff,
  ACK_GRACE_MS,
} from "../src/dispatcher.js";
import { view } from "../src/mcp.js";
import { applyPatch, taskContinuation } from "../src/worktree.js";
import { identity } from "../src/process.js";
import {
  workerCommand,
  parseOutcome,
  modelRecovery,
  modelRejectedError,
} from "../src/adapters.js";
import { subscriptionEnv } from "../src/process.js";
import { randomUUID } from "node:crypto";
test("preflight rejects required access before queueing a worker", () => {
  const f = fixture();
  try {
    assert.throws(
      () =>
        submit(f.store, f.config, {
          ...f.input,
          requiredAccess: [
            "connected_tools",
            "external_credentials",
            "interactive_approval",
          ],
        }),
      /before queueing.*connected tools.*authorized account access.*specific permission request/,
    );
    assert.equal(f.store.all().length, 0);
    assert.equal(submit(f.store, f.config, f.input).status, "queued");
  } finally {
    f.cleanup();
  }
});
test("declared prerequisites queue when present and keep omitted inputs compatible", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.repo, "fixture.json"), "{}\n");
    const input = {
      ...f.input,
      requiredFiles: ["tracked.txt", "fixture.json"],
      requiredCommands: ["git"],
    };
    const task = submit(f.store, f.config, input);
    assert.equal(task.status, "queued");
    assert.equal(submit(f.store, f.config, input).id, task.id);
    const plain = submit(f.store, f.config, {
      ...f.input,
      idempotencyKey: "plain",
    });
    assert.equal("requiredFiles" in plain.input, false);
    assert.equal("requiredCommands" in plain.input, false);
    const empty = submit(f.store, f.config, {
      ...f.input,
      idempotencyKey: "empty",
      requiredFiles: [],
      requiredCommands: [],
    });
    assert.equal(empty.status, "queued");
    assert.equal(existsSync(join(f.root, "calls.jsonl")), false);
  } finally {
    f.cleanup();
  }
});
test("missing, ignored or escaping prerequisites and coordinator-only access are rejected before any task", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.repo, ".gitignore"), "local.env\n");
    f.git("add", ".gitignore");
    f.git("commit", "-qm", "ignore");
    writeFileSync(join(f.repo, "local.env"), "TOKEN=secret\n");
    writeFileSync(join(f.root, "outside.txt"), "outside\n");
    symlinkSync(join(f.root, "outside.txt"), join(f.repo, "escape.txt"));
    symlinkSync(f.root, join(f.repo, "escape-dir"));
    symlinkSync("tracked.txt", join(f.repo, "alias.txt"));
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ requiredFiles: ["absent.txt"] }, /"absent.txt" does not exist/],
      [{ requiredFiles: ["local.env"] }, /"local.env" is ignored by Git/],
      [
        { requiredFiles: ["escape.txt"] },
        /outside the checkout through a symlink/,
      ],
      [
        { requiredFiles: ["escape-dir/outside.txt"] },
        /outside the checkout through a symlink/,
      ],
      [{ requiredFiles: ["../outside.txt"] }, /relative path inside cwd/],
      [{ requiredFiles: [join(f.root, "outside.txt")] }, /relative path/],
      [{ requiredFiles: [".git/config"] }, /outside \.git/],
      [
        { requiredFiles: ["alias.txt"] },
        /declare the actual checkout-relative file/,
      ],
      [
        { requiredCommands: ["agent-dispatcher-absent-tool"] },
        /not found on the dispatcher host PATH/,
      ],
      [{ requiredCommands: ["/bin/sh"] }, /bare executable basename/],
      [{ requiredCommands: ["sh -c id"] }, /bare executable basename/],
      [{ requiredAccess: ["live_device"] }, /live target/],
      [{ requiredAccess: ["signed_in_cli"] }, /signed-in CLI/],
      [
        { requiredAccess: ["network_fetch"] },
        /Fetch the required dependencies/,
      ],
      [{ requiredAccess: ["host_file"] }, /Review the required host file/],
      [
        { requiredAccess: ["host_process"] },
        /Run the host process or IPC check/,
      ],
    ];
    for (const [extra, message] of cases) {
      assert.throws(
        () => submit(f.store, f.config, { ...f.input, ...extra }),
        message,
        JSON.stringify(extra),
      );
      assert.equal(f.store.all().length, 0);
    }
    assert.throws(
      () =>
        submit(
          f.store,
          { ...f.config, allowedRoots: [f.root] },
          {
            ...f.input,
            cwd: f.root,
          },
        ),
      /root of a Git checkout with an existing commit/,
    );
    // Validation happens in the dispatcher; no task, runner or worker was involved.
    assert.equal(existsSync(join(f.root, "calls.jsonl")), false);
    assert.equal(existsSync(join(f.state, "tasks")), false);
  } finally {
    f.cleanup();
  }
});
test("a prerequisite that disappears after queueing stops the task before any worker starts", async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.repo, "input.json"), "{}\n");
    const input = { ...f.input, requiredFiles: ["input.json"] };
    const task = submit(f.store, f.config, input);
    rmSync(join(f.repo, "input.json"));
    // An accepted idempotency key still returns its task after drift.
    assert.equal(submit(f.store, f.config, input).id, task.id);
    f.store.update(task.id, { status: "running" });
    await runTask(f.store, f.config, task.id);
    const done = f.store.get(task.id);
    assert.equal(done.status, "failed");
    assert.equal(done.attempts, 0);
    assert.match(done.summary!, /no worker was started/);
    assert.match(done.error!, /"input.json" does not exist/);
    assert.equal(done.needsInput, undefined);
    assert.equal(existsSync(join(done.artifactDir!, "attempt-1.json")), false);
    assert.equal(
      existsSync(join(f.state, "tasks", task.id, "result.json")),
      true,
    );
  } finally {
    f.cleanup();
  }
});
test("native permission block returns a sanitized needsInput handoff and keeps artifacts", async () => {
  const f = fixture("permission");
  try {
    const origin = { client: "codex" as const, sessionId: randomUUID() };
    const task = submit(f.store, f.config, { ...f.input, origin });
    f.store.update(task.id, { status: "running" });
    await runTask(f.store, f.config, task.id);
    const done = f.store.get(task.id);
    assert.equal(done.status, "blocked");
    assert.equal(done.permissionDenialsObserved, true);
    assert.deepEqual(
      { ...done.needsInput, instruction: undefined },
      {
        kind: "permission",
        source: "native_denial",
        scopes: ["workspace"],
        action: "review_denied_operation",
        instruction: undefined,
        attempt: 1,
        attemptArtifact: "attempt-1.json",
      },
    );
    assert.match(done.needsInput!.instruction, /never approves or replays/);
    assert.deepEqual(view(done).needsInput, done.needsInput);
    assert.ok(existsSync(join(done.artifactDir!, "attempt-1.json")));
    assert.ok(existsSync(join(done.artifactDir!, "changes.patch")));
    const saved = JSON.parse(
      readFileSync(join(f.state, "tasks", task.id, "result.json"), "utf8"),
    );
    assert.deepEqual(saved.needsInput, done.needsInput);
    assert.ok(!JSON.stringify(done.needsInput).includes(f.root));
    pastGrace(f, task.id);
    await reconcileDelivery(f.store, f.config);
    const wake = JSON.parse(
      readFileSync(join(f.root, "schedule.json"), "utf8"),
    );
    assert.match(wake.instruction, /needsInput permission handoff/);
    assert.match(wake.instruction, /only if a specific user action remains/);
  } finally {
    f.cleanup();
  }
});
test("permission handoff classifies scope without carrying command bodies or paths", () => {
  const secret = "curl -H 'Authorization: Bearer sk-secret' /Users/someone/x";
  const outcome = parseOutcome("claude", {
    code: 0,
    stdout: JSON.stringify({
      result: "Blocked.\nDISPATCHER_STATUS: blocked_permission",
      permission_denials: [
        { tool_name: "Bash", tool_input: { command: secret } },
        {
          tool_name: "WebFetch",
          tool_input: { url: "https://x/?t=sk-secret" },
        },
      ],
    }),
    stderr: "",
  });
  assert.equal(outcome.kind, "permission");
  assert.deepEqual(outcome.permissionScopes, ["host", "network"]);
  const handoff = JSON.stringify(permissionHandoff(outcome, 2));
  assert.ok(!/sk-secret|curl|\/Users|https:/.test(handoff), handoff);
  assert.match(handoff, /"attemptArtifact":"attempt-2.json"/);
  const reported = parseOutcome("claude", {
    code: 0,
    stdout: JSON.stringify({
      result: "I couldn't run the check: sandbox denied it.",
    }),
    stderr: "",
  });
  assert.equal(reported.kind, "permission");
  assert.deepEqual(permissionHandoff(reported, 1), {
    kind: "permission",
    source: "worker_report",
    scopes: ["unknown"],
    action: "inspect_attempt",
    instruction: permissionHandoff(reported, 1).instruction,
    attempt: 1,
    attemptArtifact: "attempt-1.json",
  });
  assert.match(
    permissionHandoff(reported, 1).instruction,
    /ask the user only if a specific user action still remains/,
  );
});
test("idempotency survives restart and rejects a different payload", () => {
  const f = fixture();
  try {
    const task = submit(f.store, f.config, f.input);
    assert.equal(submit(f.store, f.config, f.input).id, task.id);
    assert.throws(
      () => submit(f.store, f.config, { ...f.input, goal: "different" }),
      /different task/,
    );
  } finally {
    f.cleanup();
  }
});
test("Claude worker completion returns patch, evidence and session without modifying source", async () => {
  const f = fixture();
  try {
    const task = submit(f.store, f.config, f.input);
    f.store.update(task.id, { status: "running" });
    await runTask(f.store, f.config, task.id);
    const done = f.store.get(task.id);
    assert.equal(done.status, "completed");
    assert.equal(done.agent, "claude");
    assert.equal(done.attempts, 1);
    assert.equal(done.workerSessionId, "00000000-0000-4000-8000-000000000002");
    assert.match(
      readFileSync(join(done.artifactDir!, "changes.patch"), "utf8"),
      /worker output/,
    );
    assert.equal(existsSync(join(f.repo, "worker.txt")), false);
    assert.equal(f.store.usage("claude")?.lastTaskTokens, 9);
  } finally {
    f.cleanup();
  }
});
test("quota failure permits one measured-budget fallback to Codex", async () => {
  const f = fixture("quota");
  try {
    const task = submit(f.store, f.config, f.input);
    f.store.update(task.id, { status: "running" });
    await runTask(f.store, f.config, task.id);
    const done = f.store.get(task.id);
    assert.equal(done.status, "completed");
    assert.equal(done.agent, "codex");
    assert.equal(done.attempts, 2);
    assert.ok(f.store.usage("claude")!.blockedUntil! > Date.now());
    // Compact per-attempt metadata: closed enums and models only, never task text.
    const log = done.attemptLog!;
    assert.deepEqual(
      log.map((r) => [r.attempt, r.agent, r.outcome, r.routing, r.provider]),
      [
        [1, "claude", "quota", "preference", "claude-primary"],
        [2, "codex", "success", "fallback", "chatgpt-primary"],
      ],
    );
    for (const r of log) {
      assert.equal(r.requestedModel, null);
      assert.equal(r.resolvedModel, null);
      assert.equal(r.observedModel, undefined);
      assert.ok(r.durationMs >= 0 && r.finishedAt >= r.startedAt);
    }
    assert.equal(log[1]!.usageAtStart.quality, "measured");
    assert.equal(log[1]!.usageAtStart.remainingPercent, 75);
    assert.doesNotMatch(JSON.stringify(log), /worker\.txt|Usage limit|repo/);
  } finally {
    f.cleanup();
  }
});
test("permission denials surface as blocked without fallback", async () => {
  const f = fixture("permission");
  try {
    const task = submit(f.store, f.config, f.input);
    f.store.update(task.id, { status: "running" });
    await runTask(f.store, f.config, task.id);
    assert.equal(f.store.get(task.id).status, "blocked");
    assert.equal(f.store.get(task.id).attempts, 1);
  } finally {
    f.cleanup();
  }
});
test("exit-zero worker requires explicit completion evidence", () => {
  const claude = (result: string) =>
    parseOutcome("claude", {
      code: 0,
      stdout: JSON.stringify({ result }),
      stderr: "",
    });
  const blocked = "I couldn't fix this: the sandbox denied GitHub and npm.";
  assert.equal(claude(blocked).kind, "permission");
  assert.equal(
    claude(`${blocked}\nDISPATCHER_STATUS: blocked_permission`).kind,
    "permission",
  );
  assert.equal(claude("Unable to finish the required checks.").kind, "failure");
  assert.equal(
    claude("Some checks ran.\nDISPATCHER_STATUS: incomplete").kind,
    "failure",
  );
  const completed = claude(
    "Reviewed permission handling.\nDISPATCHER_STATUS: completed",
  );
  assert.equal(completed.kind, "success");
  assert.equal(completed.summary, "Reviewed permission handling.");
});
test("a recovered native tool denial does not discard completion evidence", () => {
  const completed =
    "Retried the read at the correct path.\nDISPATCHER_STATUS: completed";
  const parse = (result: string, code = 0, is_error = false) =>
    parseOutcome("claude", {
      code,
      stdout: JSON.stringify({
        result,
        is_error,
        permission_denials: [{ tool_name: "Read" }],
      }),
      stderr: "",
    });
  assert.equal(parse(completed).kind, "success");
  assert.equal(parse(completed).nativePermission, true);
  assert.equal(parse(completed, 1).kind, "permission");
  assert.equal(parse(completed, 0, true).kind, "permission");
  assert.equal(
    parse("Required check unfinished.\nDISPATCHER_STATUS: incomplete").kind,
    "permission",
  );
  assert.equal(
    parse(
      "I couldn't finish the check: permission denied.\nDISPATCHER_STATUS: completed",
    ).kind,
    "permission",
  );
});
test("only an unchanged, unpinned review can retry a native tool denial once", async () => {
  for (const { mode, prefer, attempts, status } of [
    { mode: "review-permission", attempts: 2, status: "completed" },
    { mode: "review-permission-twice", attempts: 2, status: "blocked" },
    { mode: "review-permission-dirty", attempts: 1, status: "blocked" },
    {
      mode: "review-permission",
      prefer: "claude" as const,
      attempts: 1,
      status: "blocked",
    },
  ]) {
    const f = fixture(mode);
    try {
      const task = submit(f.store, f.config, {
        ...f.input,
        goal: "Review tracked.txt",
        taskType: "review",
        prefer,
      });
      f.store.update(task.id, { status: "running" });
      await runTask(f.store, f.config, task.id);
      const done = f.store.get(task.id);
      assert.equal(done.attempts, attempts, mode);
      assert.equal(done.status, status, mode);
      // A recovered denial keeps its success without a blocking handoff.
      assert.equal(
        done.needsInput?.attempt,
        status === "blocked" ? attempts : undefined,
        mode,
      );
      const first = JSON.parse(
        readFileSync(join(done.artifactDir!, "attempt-1.json"), "utf8"),
      );
      assert.equal(first.outcome.nativePermission, true);
      if (mode === "review-permission-dirty")
        assert.match(
          readFileSync(join(done.artifactDir!, "changes.patch"), "utf8"),
          /partial/,
        );
    } finally {
      f.cleanup();
    }
  }
});
test("Codex wake waits for the acknowledgement grace and is suppressed after acknowledgement", async () => {
  const f = fixture();
  try {
    const origin = { client: "codex" as const, sessionId: randomUUID() };
    const task = submit(f.store, f.config, { ...f.input, origin });
    f.store.update(task.id, { status: "running" });
    await runTask(f.store, f.config, task.id);
    const path = join(f.state, "tasks", task.id, "result.json");
    assert.equal(JSON.parse(readFileSync(path, "utf8")).status, "completed");
    await reconcileDelivery(f.store, f.config);
    assert.equal(scheduled(f.root), 0);
    assert.equal(f.store.get(task.id).delivery, "pending");
    assert.throws(
      () =>
        acknowledge(f.store, task.id, { ...origin, sessionId: randomUUID() }),
      /matching/,
    );
    assert.equal(
      acknowledge(f.store, task.id, origin).delivery,
      "acknowledged",
    );
    pastGrace(f, task.id);
    await reconcileDelivery(f.store, f.config);
    assert.equal(scheduled(f.root), 0);
    assert.equal(f.store.get(task.id).delivery, "acknowledged");
  } finally {
    f.cleanup();
  }
});
test("active originating Codex turn defers wake until idle and acknowledgement suppresses it", async () => {
  const f = fixture();
  const historyPath = join(f.root, "thread-history.sqlite");
  const history = new DatabaseSync(historyPath);
  try {
    history.exec(
      "CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, root_turn_id TEXT, rollout_ordinal INTEGER, status TEXT)",
    );
    const write = history.prepare(
      "INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?)",
    );
    const origin = { client: "codex" as const, sessionId: randomUUID() };
    const config = {
      ...f.config,
      snooze: { ...f.config.snooze!, codexHistory: historyPath },
    };
    write.run(origin.sessionId, "root", "root", 1, "inProgress");
    const task = submit(f.store, config, { ...f.input, origin });
    finish(f.store, task.id, { status: "completed" });
    pastGrace(f, task.id);
    await reconcileDelivery(f.store, config);
    assert.equal(scheduled(f.root), 0);
    assert.equal(f.store.get(task.id).delivery, "pending");
    acknowledge(f.store, task.id, origin);
    history.exec("UPDATE thread_turns SET status='completed'");
    await reconcileDelivery(f.store, config);
    assert.equal(scheduled(f.root), 0);

    const unacknowledged = submit(f.store, config, {
      ...f.input,
      idempotencyKey: "different-task",
      origin,
    });
    finish(f.store, unacknowledged.id, { status: "completed" });
    pastGrace(f, unacknowledged.id);
    await reconcileDelivery(f.store, config);
    await reconcileDelivery(f.store, config);
    assert.equal(scheduled(f.root), 1);
  } finally {
    history.close();
    f.cleanup();
  }
});
test("a Codex chat that stays busy past the wait limit falls back to the inbox", async () => {
  const f = fixture();
  const historyPath = join(f.root, "thread-history.sqlite");
  const history = new DatabaseSync(historyPath);
  try {
    history.exec(
      "CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, root_turn_id TEXT, rollout_ordinal INTEGER, status TEXT)",
    );
    const origin = { client: "codex" as const, sessionId: randomUUID() };
    history
      .prepare("INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?)")
      .run(origin.sessionId, "root", "root", 1, "inProgress");
    const config = {
      ...f.config,
      snooze: { ...f.config.snooze!, codexHistory: historyPath },
    };
    const task = submit(f.store, config, { ...f.input, origin });
    finish(f.store, task.id, { status: "completed" });
    f.store.update(task.id, { finishedAt: Date.now() - 31 * 60_000 });
    await reconcileDelivery(f.store, config);
    assert.equal(scheduled(f.root), 0);
    assert.equal(f.store.get(task.id).delivery, "inbox");
  } finally {
    history.close();
    f.cleanup();
  }
});
test("an unacknowledged terminal result gets exactly one wake after the grace", async () => {
  const f = fixture();
  try {
    const origin = { client: "codex" as const, sessionId: randomUUID() };
    const task = submit(f.store, f.config, { ...f.input, origin });
    finish(f.store, task.id, { status: "failed" });
    pastGrace(f, task.id);
    await reconcileDelivery(f.store, f.config);
    const spec = JSON.parse(
      readFileSync(join(f.root, "schedule.json"), "utf8"),
    );
    assert.equal(spec.thread_id, origin.sessionId);
    assert.equal(spec.delay_seconds, 0);
    assert.equal(spec.kind, "file");
    assert.equal(JSON.parse(readFileSync(spec.path, "utf8")).status, "failed");
    assert.equal(f.store.get(task.id).snoozeJobId, "snooze-fixture");
    await reconcileDelivery(f.store, f.config);
    await reconcileDelivery(f.store, f.config);
    assert.equal(f.store.get(task.id).delivery, "queued");
    assert.equal(scheduled(f.root), 1);
  } finally {
    f.cleanup();
  }
});
test("legacy job registered before the grace still reconciles without a second wake", async () => {
  const f = fixture();
  try {
    const origin = { client: "codex" as const, sessionId: randomUUID() };
    const task = submit(f.store, f.config, { ...f.input, origin });
    f.store.update(task.id, { snoozeJobId: "snooze-fixture" });
    f.store.update(task.id, { status: "completed" });
    await reconcileDelivery(f.store, f.config);
    assert.equal(f.store.get(task.id).delivery, "queued");
    assert.equal(scheduled(f.root), 0);
  } finally {
    f.cleanup();
  }
});
test("acknowledgement during async registration or reconciliation is never reopened", async () => {
  const f = fixture();
  try {
    const slow = join(f.root, "slow-snooze");
    const started = join(f.root, "started");
    writeFileSync(
      slow,
      `#!/bin/sh\necho "$@" >> "${started}"\nsleep 1\nexec "${f.mock}" "$@"\n`,
      { mode: 0o700 },
    );
    const config = { ...f.config, snooze: { command: slow, args: [] } };
    const origin = { client: "codex" as const, sessionId: randomUUID() };
    const a = submit(f.store, config, { ...f.input, origin });
    finish(f.store, a.id, { status: "completed" });
    pastGrace(f, a.id);
    const registering = reconcileDelivery(f.store, config);
    await eventually(() => f.store.get(a.id).delivery === "sending");
    acknowledge(f.store, a.id, origin);
    await registering;
    assert.equal(f.store.get(a.id).delivery, "acknowledged");
    assert.equal(f.store.get(a.id).snoozeJobId, "snooze-fixture");
    assert.match(readFileSync(started, "utf8"), /^cancel snooze-fixture$/m);
    await reconcileDelivery(f.store, config);
    assert.equal(f.store.get(a.id).delivery, "acknowledged");
    assert.equal(scheduled(f.root), 1);

    const b = submit(f.store, config, {
      ...f.input,
      idempotencyKey: "legacy",
      origin,
    });
    f.store.update(b.id, { snoozeJobId: "snooze-fixture" });
    finish(f.store, b.id, { status: "completed" });
    const reconciling = reconcileDelivery(f.store, config);
    await eventually(() => readFileSync(started, "utf8").includes("events"));
    acknowledge(f.store, b.id, origin);
    await reconciling;
    assert.equal(f.store.get(b.id).delivery, "acknowledged");
    assert.equal(scheduled(f.root), 1);
  } finally {
    f.cleanup();
  }
});
test("restart marks missing runner interrupted; cancelled queued work never launches", async () => {
  const f = fixture();
  try {
    const a = submit(f.store, f.config, f.input);
    f.store.update(a.id, {
      status: "running",
      runnerPid: 999999,
      runnerIdentity: "absent",
    });
    const b = submit(f.store, f.config, { ...f.input, idempotencyKey: "b" });
    cancel(f.store, b.id);
    await tick(f.store, { ...f.config, snooze: undefined });
    assert.equal(f.store.get(a.id).status, "interrupted");
    assert.equal(f.store.get(b.id).status, "cancelled");
    assert.equal(existsSync(join(f.state, "tasks", a.id, "result.json")), true);
  } finally {
    f.cleanup();
  }
});
test("worker arguments disable recursive MCP and preserve subscription authentication", () => {
  const f = fixture();
  try {
    const c = workerCommand("codex", f.input, f.config, randomUUID());
    assert.ok(c.args.includes("--ignore-user-config"));
    assert.ok(c.args.includes('forced_login_method="chatgpt"'));
    const a = workerCommand("claude", f.input, f.config, randomUUID());
    assert.ok(a.args.includes("--strict-mcp-config"));
    assert.ok(!a.args.includes("--bare"));
    assert.ok(!a.args.includes("--dangerously-skip-permissions"));
    assert.equal(subscriptionEnv().AGENT_DISPATCHER_WORKER, "1");
    assert.equal(subscriptionEnv().OPENAI_API_KEY, undefined);
  } finally {
    f.cleanup();
  }
});
test("malformed output cannot be mistaken for success; output limit is not retryable", () => {
  assert.equal(
    parseOutcome("claude", { code: 0, stdout: "not json", stderr: "" }).kind,
    "failure",
  );
  assert.equal(
    parseOutcome("codex", {
      code: 1,
      stdout: "",
      stderr: "rate limit",
      stopReason: "output_limit",
    }).kind,
    "failure",
  );
});
test("durable service can cancel a live isolated runner", async () => {
  const f = fixture("slow");
  let service: ReturnType<typeof spawn> | undefined;
  try {
    const task = submit(f.store, f.config, f.input);
    service = spawn(
      process.execPath,
      ["dist/src/cli.js", "--state", f.state, "worker"],
      { stdio: "ignore" },
    );
    await eventually(() => !!f.store.get(task.id).workerPid);
    cancel(f.store, task.id);
    await eventually(() => f.store.get(task.id).status === "cancelled");
    await eventually(() => {
      const t = f.store.get(task.id);
      try {
        if (!t.runnerPid) return true;
        process.kill(t.runnerPid, 0);
        return false;
      } catch {
        return true;
      }
    });
    assert.equal(
      existsSync(join(f.state, "tasks", task.id, "result.json")),
      true,
    );
  } finally {
    service?.kill("SIGTERM");
    if (service)
      await new Promise<void>((r) => {
        if (service!.exitCode !== null) r();
        else service!.once("exit", () => r());
      });
    f.cleanup();
  }
});

test("idle scheduler monitoring performs no model or account CLI calls", async () => {
  const f = fixture();
  try {
    await tick(f.store, f.config);
    await tick(f.store, f.config);
    assert.equal(existsSync(join(f.root, "calls.jsonl")), false);
  } finally {
    f.cleanup();
  }
});
test("explicit preference never falls back after a quota error", async () => {
  const f = fixture("quota");
  try {
    const task = submit(f.store, f.config, { ...f.input, prefer: "claude" });
    f.store.update(task.id, { status: "running" });
    await runTask(f.store, f.config, task.id);
    assert.equal(f.store.get(task.id).status, "failed");
    assert.equal(f.store.get(task.id).attempts, 1);
  } finally {
    f.cleanup();
  }
});

test("pre-taskType idempotency records survive a configuration upgrade", () => {
  const f = fixture();
  try {
    const task = submit(f.store, f.config, f.input);
    const old = JSON.parse(JSON.stringify(task));
    delete old.input.taskType;
    f.store.db
      .prepare("UPDATE tasks SET data=? WHERE id=?")
      .run(JSON.stringify(old), task.id);
    assert.equal(submit(f.store, f.config, f.input).id, task.id);
  } finally {
    f.cleanup();
  }
});

const workerCalls = (root: string) =>
  readFileSync(join(root, "calls.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[])
    .filter((args) => args[0] === "exec" || args[0] === "-p");
const withModels = (
  f: ReturnType<typeof fixture>,
  models: { claude?: string; codex?: string },
) => ({
  ...f.config,
  agents: {
    ...f.config.agents,
    claude: { ...f.config.agents.claude, model: models.claude },
    codex: { ...f.config.agents.codex, model: models.codex },
  },
});
test("a startup model rejection retries once on the same subscription with the model flag omitted", async () => {
  const saved = {
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  };
  // Paid API credentials in the parent environment must never reach either attempt.
  process.env.OPENAI_API_KEY = "sk-test-paid";
  process.env.ANTHROPIC_API_KEY = "sk-test-paid";
  try {
    for (const { agent, model, prefer, pool, routing } of [
      {
        agent: "claude" as const,
        model: "claude-old",
        prefer: undefined,
        pool: "claude-primary",
        routing: "preference",
      },
      {
        agent: "codex" as const,
        model: "gpt-old",
        prefer: "codex" as const,
        pool: "chatgpt-primary",
        routing: "explicit",
      },
    ]) {
      const f = fixture("model-retired");
      try {
        const config = withModels(f, { [agent]: model });
        const task = submit(f.store, config, { ...f.input, prefer });
        f.store.update(task.id, { status: "running" });
        await runTask(f.store, config, task.id);
        const done = f.store.get(task.id);
        assert.equal(done.status, "completed", agent);
        assert.equal(done.agent, agent);
        assert.equal(done.attempts, 2);
        assert.match(done.reason!, /subscription default model/);
        const calls = workerCalls(f.root);
        assert.equal(calls.length, 2, agent);
        assert.equal(calls[0]![calls[0]!.indexOf("--model") + 1], model);
        assert.ok(!calls[1]!.includes("--model"), agent);
        assert.ok(!calls[1]!.includes(model), agent);
        for (const args of calls) {
          assert.equal(args[0], agent === "codex" ? "exec" : "-p");
          if (agent === "codex")
            assert.ok(args.includes('forced_login_method="chatgpt"'));
        }
        const env = readFileSync(join(f.root, "env.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((l) => JSON.parse(l));
        assert.deepEqual(env, [[], []]);
        assert.deepEqual(
          done.attemptLog!.map((r) => [
            r.agent,
            r.provider,
            r.outcome,
            r.routing,
            r.requestedModel,
            r.resolvedModel,
            r.modelRejected,
            r.modelFallback,
          ]),
          [
            [
              agent,
              pool,
              "availability",
              routing,
              null,
              model,
              true,
              undefined,
            ],
            [
              agent,
              pool,
              "success",
              "model_retry",
              null,
              null,
              undefined,
              { from: model, reason: "model_rejected" },
            ],
          ],
        );
        const first = JSON.parse(
          readFileSync(join(done.artifactDir!, "attempt-1.json"), "utf8"),
        );
        assert.equal(first.outcome.modelRejected, true);
      } finally {
        f.cleanup();
      }
    }
  } finally {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
});
test("model rejection never repeats after possible work, ambiguity, a second rejection or an explicit model", async () => {
  for (const { mode, extra, attempts, status, agents, error, rejected } of [
    {
      mode: "model-always",
      extra: {},
      attempts: 2,
      status: "failed",
      agents: ["claude", "claude"],
      error: /retry was already used.*No paid or API route/,
      rejected: [true, true],
    },
    {
      // Tokens were spent, so this is not a pre-execution rejection.
      mode: "model-progress",
      extra: {},
      attempts: 1,
      status: "failed",
      agents: ["claude"],
      error: /Worker failure/,
      rejected: [undefined],
    },
    {
      // Detected as a rejection, but the checkout changed, so nothing is replayed anywhere.
      mode: "model-dirty",
      extra: {},
      attempts: 1,
      status: "failed",
      agents: ["claude"],
      error: /rejected model claude-old before execution/,
      rejected: [true],
    },
    {
      // Ambiguous availability uses ordinary routing, never model omission.
      mode: "model-ambiguous",
      extra: {},
      attempts: 2,
      status: "completed",
      agents: ["claude", "codex"],
      error: undefined,
      rejected: [undefined, undefined],
    },
    {
      // A caller-chosen model and provider are never replaced.
      mode: "model-retired",
      extra: { prefer: "claude" as const, model: "claude-old" },
      attempts: 1,
      status: "failed",
      agents: ["claude"],
      error: /rejected model claude-old before execution/,
      rejected: [true],
    },
  ]) {
    const f = fixture(mode);
    try {
      const config = withModels(f, { claude: "claude-old" });
      const task = submit(f.store, config, { ...f.input, ...extra });
      f.store.update(task.id, { status: "running" });
      await runTask(f.store, config, task.id);
      const done = f.store.get(task.id);
      assert.equal(done.attempts, attempts, mode);
      assert.equal(done.status, status, mode);
      if (error) assert.match(done.error!, error, mode);
      assert.deepEqual(
        done.attemptLog!.map((r) => r.agent),
        agents,
        mode,
      );
      assert.deepEqual(
        done.attemptLog!.map((r) => r.modelRejected),
        rejected,
        mode,
      );
      assert.ok(
        done.attemptLog!.every((r) => r.routing !== "model_retry") ||
          mode === "model-always",
        mode,
      );
      assert.equal(workerCalls(f.root).length, attempts, mode);
    } finally {
      f.cleanup();
    }
  }
});
test("startup model rejection is detected across adapters only before progress", () => {
  const fail = (
    agent: Parameters<typeof parseOutcome>[0],
    stdout: object[],
    stderr = "",
  ) =>
    parseOutcome(agent, {
      code: 1,
      stdout: stdout.map((e) => JSON.stringify(e)).join("\n"),
      stderr,
    });
  assert.equal(
    fail("opencode", [
      {
        type: "error",
        error: {
          name: "ProviderModelNotFoundError",
          data: { message: "Model not found: opencode-go/retired" },
        },
      },
    ]).modelRejected,
    true,
  );
  assert.equal(
    fail("cursor", [], "Error: model 'gpt-old' does not exist").modelRejected,
    true,
  );
  assert.equal(
    fail("antigravity", [
      { status: "ERROR", error: { message: "Unknown model: Gemini Old" } },
    ]).modelRejected,
    true,
  );
  const agyFailure = {
    status: "ERROR",
    response: "",
    error: "invalid model selection (--model retired): model is not recognized",
    num_turns: 0,
    usage: { total_tokens: 0 },
  };
  assert.equal(fail("antigravity", [agyFailure]).modelRejected, true);
  assert.equal(
    fail("antigravity", [{ ...agyFailure, num_turns: 1 }]).modelRejected,
    undefined,
  );
  // After the provider started the model, the same text is not definitive.
  assert.equal(
    fail("opencode", [
      {
        type: "step_start",
        part: { modelID: "retired", providerID: "opencode-go" },
      },
      { type: "error", error: { data: { message: "Model not found" } } },
    ]).modelRejected,
    undefined,
  );
  assert.equal(
    fail("opencode", [
      { type: "tool_use", error: { message: "Model not found" } },
    ]).modelRejected,
    undefined,
  );
  assert.equal(
    parseOutcome("cursor", {
      code: 1,
      stdout: "Unstructured output from the worker",
      stderr: "Error: unknown model",
    }).modelRejected,
    undefined,
  );
  // Task output, transient availability, auth and quota failures are not rejections.
  assert.equal(
    parseOutcome("claude", {
      code: 0,
      stdout: JSON.stringify({ result: "The model is not supported here." }),
      stderr: "",
    }).modelRejected,
    undefined,
  );
  for (const stderr of [
    "model unavailable: overloaded",
    "Usage limit reached for model x; model not found fallback",
    "Not logged in. Please run /login",
    "permission denied: model gpt-old not found",
  ])
    assert.equal(fail("cursor", [], stderr).modelRejected, undefined, stderr);
});
test("OpenCode model rejection keeps the opencode-go restriction and never omits its model", () => {
  const f = fixture();
  try {
    const config = {
      ...f.config,
      agents: {
        ...f.config.agents,
        opencode: { ...f.config.agents.opencode, enabled: true },
      },
    };
    // Auto-routed work uses ordinary eligible-worker fallback; a pinned provider stops.
    assert.equal(modelRecovery("opencode", f.input, config), "fallback");
    assert.equal(
      modelRecovery("opencode", { ...f.input, prefer: "opencode" }, config),
      "none",
    );
    assert.equal(
      modelRecovery(
        "opencode",
        { ...f.input, prefer: "opencode", model: "opencode-go/other" },
        config,
      ),
      "none",
    );
    assert.equal(
      modelRecovery("claude", f.input, withModels(f, { claude: "x" })),
      "omit_model",
    );
    // Nothing to omit for an unpinned provider; auto tasks reroute, pinned tasks stop.
    assert.equal(modelRecovery("claude", f.input, config), "fallback");
    assert.equal(
      modelRecovery("claude", { ...f.input, prefer: "claude" }, config),
      "none",
    );
    const omitted = {
      ...config,
      agents: {
        ...config.agents,
        opencode: { ...config.agents.opencode, model: undefined },
      },
    } as typeof config;
    assert.throws(
      () => workerCommand("opencode", f.input, omitted, randomUUID()),
      /opencode-go\/ model/,
    );
    assert.match(
      modelRejectedError("opencode", "opencode-go/minimax-m3", false),
      /only opencode-go\/ models.*CLI default is never used/,
    );
  } finally {
    f.cleanup();
  }
});

const pastGrace = (f: ReturnType<typeof fixture>, id: string) =>
  f.store.update(id, { finishedAt: Date.now() - ACK_GRACE_MS - 1000 });
const backdate = (f: ReturnType<typeof fixture>, id: string, seconds: number) =>
  f.store.update(id, { createdAt: Date.now() - seconds * 1000 });
const scheduled = (root: string) =>
  existsSync(join(root, "calls.jsonl"))
    ? readFileSync(join(root, "calls.jsonl"), "utf8")
        .trim()
        .split("\n")
        .filter((line) => JSON.parse(line)[0] === "add").length
    : 0;
test("queued task expires behind a live runner with single, idempotent result and delivery", async () => {
  const f = fixture();
  try {
    const live = submit(f.store, f.config, f.input);
    f.store.update(live.id, {
      status: "running",
      runnerPid: process.pid,
      runnerIdentity: identity(process.pid),
    });
    const origin = { client: "codex" as const, sessionId: randomUUID() };
    const late = submit(f.store, f.config, {
      ...f.input,
      idempotencyKey: "late",
      taskType: "investigation",
      deadlineSeconds: 60,
      origin,
    });
    backdate(f, late.id, 61);
    await tick(f.store, f.config);
    const done = f.store.get(late.id);
    assert.equal(done.status, "expired");
    assert.equal(done.attempts, 0);
    assert.equal(done.runnerPid, undefined);
    assert.match(done.error!, /No work was attempted/);
    assert.equal(done.snoozeJobId, undefined);
    assert.equal(f.store.get(live.id).status, "running");
    const path = join(f.state, "tasks", late.id, "result.json");
    assert.equal(JSON.parse(readFileSync(path, "utf8")).status, "expired");
    await tick(f.store, f.config);
    assert.equal(cancel(f.store, late.id).status, "expired");
    assert.equal(
      finish(f.store, late.id, { status: "completed" }).status,
      "expired",
    );
    pastGrace(f, late.id);
    await tick(f.store, f.config);
    await tick(f.store, f.config);
    assert.equal(scheduled(f.root), 1);
    const spec = JSON.parse(
      readFileSync(join(f.root, "schedule.json"), "utf8"),
    );
    assert.equal(spec.path, path);
    assert.match(spec.title, /result ready/);
    assert.match(spec.instruction, /not that the task succeeded/);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).status, "expired");
    assert.equal(
      submit(f.store, f.config, {
        ...f.input,
        idempotencyKey: "late",
        taskType: "investigation",
        deadlineSeconds: 60,
        origin,
      }).id,
      late.id,
    );
  } finally {
    f.cleanup();
  }
});
test("tasks without deadlineSeconds keep unbounded queue wait and old idempotency", async () => {
  const f = fixture();
  try {
    const live = submit(f.store, f.config, f.input);
    f.store.update(live.id, {
      status: "running",
      runnerPid: process.pid,
      runnerIdentity: identity(process.pid),
    });
    const waiting = submit(f.store, f.config, {
      ...f.input,
      idempotencyKey: "waiting",
    });
    assert.equal("deadlineSeconds" in waiting.input, false);
    backdate(f, waiting.id, 86400 * 2);
    await tick(f.store, { ...f.config, snooze: undefined });
    assert.equal(f.store.get(waiting.id).status, "queued");
    assert.equal(
      submit(f.store, f.config, { ...f.input, idempotencyKey: "waiting" }).id,
      waiting.id,
    );
  } finally {
    f.cleanup();
  }
});
test("running attempt is clamped to the remaining deadline and keeps artifacts", async () => {
  const f = fixture("slow");
  try {
    const task = submit(f.store, f.config, { ...f.input, deadlineSeconds: 60 });
    backdate(f, task.id, 55);
    f.store.update(task.id, { status: "running" });
    const started = Date.now();
    await runTask(f.store, f.config, task.id);
    assert.ok(Date.now() - started < 15000);
    const done = f.store.get(task.id);
    assert.equal(done.status, "expired");
    assert.equal(done.attempts, 1);
    assert.match(done.summary!, /during attempt 1/);
    const attempt = JSON.parse(
      readFileSync(join(done.artifactDir!, "attempt-1.json"), "utf8"),
    );
    assert.equal(attempt.stopReason, "timeout");
    assert.equal(existsSync(join(done.artifactDir!, "changes.patch")), true);
    assert.equal(
      JSON.parse(
        readFileSync(join(f.state, "tasks", task.id, "result.json"), "utf8"),
      ).status,
      "expired",
    );
  } finally {
    f.cleanup();
  }
});
test("service stops a runner that overruns its deadline through the cancellation path", async () => {
  const f = fixture();
  const runner = spawn("sleep", ["30"], { stdio: "ignore" });
  try {
    const task = submit(f.store, f.config, { ...f.input, deadlineSeconds: 60 });
    backdate(f, task.id, 121);
    f.store.update(task.id, {
      status: "running",
      runnerPid: runner.pid,
      runnerIdentity: identity(runner.pid!),
    });
    const exited = new Promise((r) => runner.once("exit", r));
    await tick(f.store, { ...f.config, snooze: undefined });
    assert.equal(f.store.get(task.id).status, "expired");
    await exited;
  } finally {
    runner.kill("SIGKILL");
    f.cleanup();
  }
});

test("maintenance timeout saves partial work without retry and requires explicit partial apply", async () => {
  const f = fixture("partial-slow");
  try {
    const config = { ...f.config, maintenanceTimeoutSeconds: 1 };
    const job = submit(f.store, config, {
      ...f.input,
      taskType: "maintenance",
    });
    f.store.update(job.id, { status: "running" });
    await runTask(f.store, config, job.id);
    const result = f.store.get(job.id);
    assert.equal(result.status, "failed");
    assert.equal(result.attempts, 1);
    assert.equal(result.attemptLog?.[0]?.stopReason, "timeout");
    assert.equal(taskContinuation(result)?.status, "review_partial_patch");
    assert.equal(existsSync(join(f.repo, "worker.txt")), false);
    await assert.rejects(applyPatch(result), /Only completed/);
    await applyPatch(result, true);
    assert.equal(f.read("worker.txt"), "partial work\n");
    const updated = f.store.recordDisposition(result.id, "partial_applied");
    assert.equal(updated.status, "failed");
    assert.equal(updated.disposition?.kind, "partial_applied");
  } finally {
    f.cleanup();
  }
});
