import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fixture } from "./helpers.js";
import { guard, decide, efficiency } from "../src/delegation.js";
import { installClientPolicies } from "../src/client-policy.js";
test("all five coordinator checkpoints block repeated edits, isolate sessions and record exceptions", () => {
  const f = fixture();
  try {
    for (const [client, input] of Object.entries({
      codex: { session_id: randomUUID(), tool_name: "apply_patch" },
      claude: { session_id: randomUUID(), tool_name: "Edit" },
      cursor: { conversation_id: randomUUID(), tool_name: "Write" },
      antigravity: {
        conversationId: randomUUID(),
        toolCall: { name: "write_file", args: {} },
      },
      opencode: { sessionID: randomUUID(), tool: "edit" },
    })) {
      const check = () => guard(f.state, client, input);
      assert.deepEqual(check(), {});
      const denied = JSON.stringify(check());
      assert.match(denied, /deny/);
      const key = denied.match(/key ([a-f0-9-]+)/)![1]!;
      assert.throws(() => decide(f.state, f.store, { key }));
      decide(f.state, f.store, { key, reason: "host_access" });
      assert.deepEqual(check(), {});
    }
    assert.equal(
      efficiency(f.state, f.store).windows.filter(
        (w) => w.outcome === "host_access",
      ).length,
      5,
    );
  } finally {
    f.cleanup();
  }
});
test("shell checkpoint accepts only a matching origin task", () => {
  const f = fixture();
  try {
    const sessionId = randomUUID();
    const shell = () =>
      guard(f.state, "codex", { session_id: sessionId, tool_name: "Bash" });
    for (let i = 0; i < 5; i++) assert.deepEqual(shell(), {});
    const key = JSON.stringify(shell()).match(/key ([a-f0-9-]+)/)![1]!;
    const make = (id: string) =>
      f.store.create({
        ...f.input,
        idempotencyKey: randomUUID(),
        origin: { client: "codex", sessionId: id },
      }).id;
    assert.throws(
      () => decide(f.state, f.store, { key, taskId: make(randomUUID()) }),
      /Different/,
    );
    decide(f.state, f.store, { key, taskId: make(sessionId) });
    assert.deepEqual(shell(), {});
    assert.equal(efficiency(f.state, f.store).tasks.codex?.queued, 2);
  } finally {
    f.cleanup();
  }
});
test("registration installs and removes five guards without duplicates", () => {
  const f = fixture();
  try {
    const home = join(f.root, "home");
    const install = (remove = false) =>
      installClientPolicies(f.state, remove, home);
    install();
    install();
    const paths = [
      ".codex/hooks.json",
      ".claude/settings.json",
      ".cursor/hooks.json",
      ".gemini/config/hooks.json",
      ".config/opencode/plugins/agent-dispatcher.js",
    ].map((p) => join(home, p));
    for (const path of paths)
      assert.equal(
        readFileSync(path, "utf8").split("delegation-hook").length,
        2,
      );
    install(true);
    for (const path of paths)
      if (existsSync(path))
        assert.doesNotMatch(readFileSync(path, "utf8"), /delegation-hook/);
  } finally {
    f.cleanup();
  }
});
test("a submitted origin task clears the checkpoint automatically and offline recovery is scoped", () => {
  const f = fixture();
  try {
    const sessionId = randomUUID();
    const call = (session_id: string, command = "ls") =>
      guard(f.state, "codex", {
        session_id,
        tool_name: "Bash",
        tool_input: { command },
      });
    call(sessionId);
    f.store.create({ ...f.input, origin: { client: "codex", sessionId } });
    for (let i = 0; i < 7; i++) assert.deepEqual(call(sessionId), {});
    const other = randomUUID();
    for (let i = 0; i < 5; i++) call(other);
    const cmd = JSON.stringify(call(other)).match(
      /echo dispatcher-unavailable-[0-9a-f-]+/,
    )![0];
    assert.match(JSON.stringify(call(other, cmd + " && ls")), /deny/);
    assert.deepEqual(call(other, cmd), {});
    assert.equal(efficiency(f.state, f.store).coverage.codex?.percent, 50);
  } finally {
    f.cleanup();
  }
});
